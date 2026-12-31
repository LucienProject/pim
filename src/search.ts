// Recherche de produits pour un profil : filtre enregistré, puis restriction aux branches autorisées.
import { accessQuery, type Access } from './access.ts'
import type { Tenant } from './db.ts'
import { es } from './es.ts'
import { compile, type Filter } from './filter.ts'
import type { Model } from './model.ts'

/** Ce que cherche une recherche : les produits (par défaut), les variantes, ou les deux. */
export type SearchKind = 'product' | 'variant' | 'all'

/** Clause qui garde les produits ou les variantes : une variante porte son parent dans l'index. */
export function kindQuery(kind: SearchKind): object | null {
  if (kind === 'all') return null
  const variant = { exists: { field: 'parent_id' } }
  return kind === 'variant' ? variant : { bool: { must_not: [variant] } }
}

/** Résultats triés par identifiant ; `after` reprend après le dernier identifiant de la page précédente. */
export async function searchProducts(
  t: Tenant, model: Model, o: { filter?: Filter; access?: Access; size?: number; after?: number; kind?: SearchKind } = {}
): Promise<{ total: number; ids: number[] }> {
  const clauses = [o.filter && compile(model, o.filter), o.access && accessQuery(o.access), kindQuery(o.kind ?? 'product')].filter((x): x is object => !!x)
  const r = await es('POST', `/${t.index}/_search`, {
    size: o.size ?? 50, track_total_hits: true, _source: false, sort: [{ product_id: 'asc' }],
    ...(o.after === undefined ? {} : { search_after: [o.after] }),
    query: { bool: { filter: clauses } }
  })
  return { total: r.hits.total.value, ids: r.hits.hits.map((h: any) => h.sort[0]) }
}
