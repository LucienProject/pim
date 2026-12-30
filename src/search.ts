// Recherche de produits pour un profil : filtre enregistré, puis restriction aux branches autorisées.
import { accessQuery, type Access } from './access.ts'
import type { Tenant } from './db.ts'
import { es } from './es.ts'
import { compile, type Filter } from './filter.ts'
import type { Model } from './model.ts'

/** Résultats triés par identifiant ; `after` reprend après le dernier identifiant de la page précédente. */
export async function searchProducts(
  t: Tenant, model: Model, o: { filter?: Filter; access?: Access; size?: number; after?: number } = {}
): Promise<{ total: number; ids: number[] }> {
  const clauses = [o.filter && compile(model, o.filter), o.access && accessQuery(o.access)].filter((x): x is object => !!x)
  const r = await es('POST', `/${t.index}/_search`, {
    size: o.size ?? 50, track_total_hits: true, _source: false, sort: [{ product_id: 'asc' }],
    ...(o.after === undefined ? {} : { search_after: [o.after] }),
    query: { bool: { filter: clauses } }
  })
  return { total: r.hits.total.value, ids: r.hits.hits.map((h: any) => h.sort[0]) }
}
