// Mesures interactives sur la base courante : filtre d'un nœud, lecture et modification d'une fiche.
import { withAdmin, withTenant } from './db.ts'
import { es, INDEX } from './es.ts'
import { compile, type Filter } from './filter.ts'
import { closePool, drainOutbox } from './indexer.ts'
import { loadModel, NO_LOCALE } from './model.ts'
import { updateProduct } from './products.ts'
import { A } from './seed.ts'

const tenantId = await withAdmin(async (c) => (await c.query<{ id: number }>(`SELECT id FROM tenant WHERE code = 'demo'`)).rows[0]!.id)

async function measure(name: string, times: number, f: (i: number) => Promise<unknown>) {
  const ms: number[] = []
  for (let i = 0; i < times; i++) { const t = performance.now(); await f(i); ms.push(performance.now() - t) }
  ms.sort((a, b) => a - b)
  console.log(`${name} : médiane ${ms[Math.floor(times / 2)]!.toFixed(1)} ms, p95 ${ms[Math.floor(times * 0.95)]!.toFixed(1)} ms`)
}

const { model, nodes, max } = await withTenant(tenantId, async (c) => ({
  model: await loadModel(c),
  nodes: (await c.query<{ filter: Filter }>(`SELECT filter FROM channel_node WHERE mode = 'dynamic' ORDER BY id`)).rows,
  max: (await c.query<{ max: number }>('SELECT max(id) FROM product')).rows[0]!.max
}))
// Pas premier : les produits visités sont dispersés dans toute la table.
const id = (i: number) => 1 + ((i * 7919 + 13) % (max - 10))

await measure('nœud dynamique (50 produits + total exact)', 200, (i) => es('POST', `/${INDEX}/_search?request_cache=false`, {
  size: 50, track_total_hits: true, sort: [{ product_id: 'asc' }],
  query: { bool: { filter: [{ term: { tenant_id: tenantId } }, compile(model, nodes[i % nodes.length]!.filter)] } }
}))
await measure('lecture fiche, 2 langues', 500, (i) => withTenant(tenantId, (c) =>
  c.query('SELECT locale_id, values FROM product_values WHERE product_id = $1 AND locale_id = ANY($2::smallint[])', [id(i), [NO_LOCALE, 1, 2]])))
await measure('modification fiche (valeur + historique + outbox)', 1000, (i) =>
  updateProduct(tenantId, id(i), 'bench', [{ attributeId: A.price, value: 1000 + i }]))
const t = performance.now()
console.log(`${await drainOutbox(tenantId)} modifications indexées en ${((performance.now() - t) / 1000).toFixed(1)} s`)
await closePool()
