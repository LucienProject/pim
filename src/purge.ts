// Effacement des valeurs d'un attribut retiré d'un type, ou d'une langue supprimée (table value_purge).
// Le modèle change tout de suite ; les valeurs partent ici, par lots de produits, chaque lot dans sa
// transaction. Une purge interrompue (redémarrage) reprend à son curseur au prochain lancement.
import type pg from 'pg'
import { withTenant, type Tenant } from './db.ts'
import { drainOutbox } from './indexer.ts'
import type { Value } from './model.ts'

const BATCH = 1000
const AUTHOR = 'modèle'

type Purge = {
  id: number; attribute_id: number | null; document_type_id: number | null; locale_id: number | null
  description: string; cursor: number; kind: 'product' | 'category' | null
}

export type PurgeView = { id: number; description: string; status: 'pending' | 'done' | 'failed'; touched: number; error: string | null; createdAt: string; finishedAt: string | null }

/** Purges en attente, puis les dernières terminées. */
export async function listPurges(t: Tenant, limit = 20): Promise<PurgeView[]> {
  return withTenant(t, async (c) => (await c.query<PurgeView>(
    `SELECT id::int, description, status, touched, error, created_at AS "createdAt", finished_at AS "finishedAt"
     FROM value_purge ORDER BY status <> 'pending', id DESC LIMIT $1`, [limit])).rows)
}

const runners = new Map<string, { again: boolean; done: Promise<number> }>()

/**
 * Traite les purges en attente du client, puis met l'index à jour. Un appel pendant qu'une passe tourne
 * la relance à la fin au lieu d'en démarrer une seconde. Rend le nombre de produits modifiés.
 */
export function runPurges(t: Tenant): Promise<number> {
  const running = runners.get(t.database)
  if (running) {
    running.again = true
    return running.done
  }
  const state = { again: false, done: Promise.resolve(0) }
  state.done = (async () => {
    let touched = 0
    try {
      do {
        state.again = false
        for (let purge = await next(t); purge; purge = await next(t)) touched += await process(t, purge)
      } while (state.again)
      await drainOutbox(t, Number.MAX_SAFE_INTEGER, 10 * 60_000)
    } finally {
      runners.delete(t.database)
    }
    return touched
  })()
  runners.set(t.database, state)
  return state.done
}

async function next(t: Tenant): Promise<Purge | undefined> {
  return withTenant(t, async (c) => (await c.query<Purge>(
    `SELECT p.id::int, p.attribute_id, p.document_type_id, p.locale_id, p.description, p.cursor::int, d.kind
     FROM value_purge p LEFT JOIN document_type d ON d.id = p.document_type_id
     WHERE p.status = 'pending' ORDER BY p.id LIMIT 1`)).rows[0])
}

async function process(t: Tenant, purge: Purge): Promise<number> {
  let touched = 0
  try {
    for (;;) {
      const step = await retrying(() => withTenant(t, (c) => batch(c, purge)))
      if (step === null) break
      touched += step
    }
  } catch (e) {
    await withTenant(t, (c) => c.query(
      `UPDATE value_purge SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`, [purge.id, (e as Error).message]))
    throw e
  }
  return touched
}

/** Un lot : rend le nombre de produits modifiés, ou null quand la purge est finie. */
async function batch(c: pg.ClientBase, purge: Purge): Promise<number | null> {
  // Le verrou sur la purge sérialise deux processus qui la traiteraient en même temps.
  const { rows: [state] } = await c.query<{ cursor: number; status: string }>(
    'SELECT cursor::int, status FROM value_purge WHERE id = $1 FOR UPDATE', [purge.id])
  if (!state || state.status !== 'pending') return null

  // Les nœuds sont peu nombreux et sans version : une seule requête.
  if (purge.kind === 'category' || (purge.locale_id !== null && state.cursor === 0)) {
    if (purge.kind === 'category') {
      await c.query(`UPDATE category_values SET values = values - $2::text
                     WHERE category_id IN (SELECT id FROM category WHERE document_type_id = $1) AND values ? $2::text`,
        [purge.document_type_id, String(purge.attribute_id)])
      await finish(c, purge.id)
      return null
    }
    await c.query('DELETE FROM category_values WHERE locale_id = $1', [purge.locale_id])
  }

  // Produits verrouillés dans l'ordre des identifiants, avant leurs valeurs : le même ordre qu'une écriture.
  const { rows: products } = purge.attribute_id !== null
    ? await c.query<{ id: number }>(
      'SELECT id FROM product WHERE document_type_id = $1 AND id > $2 ORDER BY id LIMIT $3 FOR UPDATE', [purge.document_type_id, state.cursor, BATCH])
    : await c.query<{ id: number }>('SELECT id FROM product WHERE id > $1 ORDER BY id LIMIT $2 FOR UPDATE', [state.cursor, BATCH])
  if (!products.length) {
    await finish(c, purge.id)
    return null
  }
  const ids = products.map((p) => p.id)

  // Valeurs retirées, pour l'historique : [{ attributeId, localeId, before, after: null }], comme une écriture.
  const history = new Map<number, object[]>()
  const note = (productId: number, entry: object) => {
    const list = history.get(productId) ?? []
    list.push(entry)
    history.set(productId, list)
  }
  if (purge.attribute_id !== null) {
    const key = String(purge.attribute_id)
    const { rows } = await c.query<{ product_id: number; locale_id: number; before: Value }>(
      `SELECT product_id, locale_id, values -> $2::text AS before FROM product_values WHERE product_id = ANY($1::bigint[]) AND values ? $2::text`, [ids, key])
    await c.query('UPDATE product_values SET values = values - $2::text WHERE product_id = ANY($1::bigint[]) AND values ? $2::text', [ids, key])
    for (const r of rows) note(Number(r.product_id), { attributeId: purge.attribute_id, localeId: r.locale_id, before: r.before, after: null })
  } else {
    const { rows } = await c.query<{ product_id: number; values: Record<string, Value> }>(
      'DELETE FROM product_values WHERE product_id = ANY($1::bigint[]) AND locale_id = $2 RETURNING product_id, values', [ids, purge.locale_id])
    for (const r of rows) {
      for (const [attributeId, before] of Object.entries(r.values)) {
        note(Number(r.product_id), { attributeId: Number(attributeId), localeId: purge.locale_id, before, after: null })
      }
    }
  }

  // Les produits modifiés changent de version : l'export différentiel les reprend, et l'index les relit.
  const touched = [...history.keys()]
  if (touched.length) {
    const { rows: versions } = await c.query<{ id: number; version: number }>(
      'UPDATE product SET version = version + 1, updated_at = now() WHERE id = ANY($1::bigint[]) RETURNING id, version', [touched])
    await c.query(
      `INSERT INTO change_log (product_id, version, author, changes)
       SELECT * FROM unnest($1::bigint[], $2::int[], $3::text[], $4::jsonb[])`,
      [versions.map((v) => v.id), versions.map((v) => v.version), versions.map(() => AUTHOR),
        versions.map((v) => JSON.stringify([{ purge: purge.description }, ...history.get(Number(v.id))!]))])
    await c.query('INSERT INTO outbox (product_id) SELECT unnest($1::bigint[])', [touched])
  }
  await c.query('UPDATE value_purge SET cursor = $2, touched = touched + $3 WHERE id = $1', [purge.id, ids.at(-1), touched.length])
  return touched.length
}

async function finish(c: pg.ClientBase, id: number) {
  await c.query(`UPDATE value_purge SET status = 'done', finished_at = now() WHERE id = $1`, [id])
}

/** Un lot en interblocage avec une écriture concurrente est rejoué. */
async function retrying<T>(work: () => Promise<T>, attempts = 5): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await work()
    } catch (e) {
      const code = (e as { code?: string }).code
      if (i >= attempts || (code !== '40P01' && code !== '40001')) throw e
      await new Promise((r) => setTimeout(r, 50 * i))
    }
  }
}
