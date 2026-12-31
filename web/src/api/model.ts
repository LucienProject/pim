// Données de référence du client (langues, types, attributs, arborescence, canaux), mises en cache par TanStack Query.
import { useQuery } from '@tanstack/react-query'
import { api, unwrap, type Attribute, type Category } from './client'

const forever = { staleTime: 5 * 60_000 }

export const useLocales = () => useQuery({ queryKey: ['locales'], queryFn: () => unwrap(api.GET('/locales')), ...forever })
export const useDocumentTypes = () => useQuery({ queryKey: ['document-types'], queryFn: () => unwrap(api.GET('/document-types')), ...forever })
export const useChannels = () => useQuery({ queryKey: ['channels'], queryFn: () => unwrap(api.GET('/channels')), ...forever })

export const useDocumentType = (code: string | null | undefined) => useQuery({
  queryKey: ['document-type', code], enabled: !!code, ...forever,
  queryFn: () => unwrap(api.GET('/document-types/{code}', { params: { path: { code: code! } } }))
})

/** Tous les attributs du client (10 000 au plus), lus par pages de 2 000. */
export const useAttributes = () => useQuery({
  queryKey: ['attributes'], ...forever,
  queryFn: async () => {
    const all: Attribute[] = []
    for (let after: string | undefined; ;) {
      const page = await unwrap(api.GET('/attributes', { params: { query: { limit: 2000, ...(after ? { after } : {}) } } }))
      all.push(...page.items)
      if (!page.next) return all
      after = page.next
    }
  }
})

/** Effacements de valeurs : relus toutes les 2 s tant que l'un d'eux est en cours. */
export const usePurges = (enabled = true) => useQuery({
  queryKey: ['purges'], enabled, queryFn: () => unwrap(api.GET('/purges')),
  refetchInterval: (q) => (q.state.data?.some((p) => p.status === 'pending') ? 2000 : false)
})

/** Libellé d'un attribut ou d'un type dans la langue demandée, sinon dans une autre, sinon son code. */
export const labelOf = (x: { code: string; labels: Record<string, string> }, locale = 'fr_FR') =>
  x.labels[locale] ?? Object.values(x.labels)[0] ?? x.code

/** Valeurs d'une liste (option, options), chargées à la demande. */
export const useOptions = (code: string | null | undefined) => useQuery({
  queryKey: ['options', code], enabled: !!code, ...forever,
  queryFn: () => unwrap(api.GET('/attributes/{code}/options', { params: { path: { code: code! } } }))
})

/** Groupes dans l'ordre de l'arbre (parent puis enfants, frères dans l'ordre de la liste), avec profondeur et chemin. */
export function groupTree<T extends { code: string; parent: string | null }>(groups: T[]): (T & { depth: number; path: string[] })[] {
  const out: (T & { depth: number; path: string[] })[] = []
  const known = new Set(groups.map((g) => g.code))
  const visit = (parent: string | null, path: string[]) => {
    for (const g of groups.filter((x) => (x.parent && known.has(x.parent) ? x.parent : null) === parent)) {
      if (path.includes(g.code)) continue
      out.push({ ...g, depth: path.length, path: [...path, g.code] })
      visit(g.code, [...path, g.code])
    }
  }
  visit(null, [])
  return out
}

export const isList = (a: { dataType: string }) => a.dataType === 'option' || a.dataType === 'options'

export const useCategories = () => useQuery({ queryKey: ['categories'], queryFn: () => unwrap(api.GET('/categories')) })

/** Libellé d'un nœud dans la langue de l'interface, à défaut son code. */
export const categoryLabel = (c: Category, locale = 'fr_FR') => c.labels[locale] ?? c.code

/** Les nœuds sans enfant : seuls ceux-là reçoivent des produits. */
export function leaves(categories: Category[]): Set<string> {
  const parents = new Set(categories.map((c) => c.parent).filter(Boolean))
  return new Set(categories.filter((c) => !parents.has(c.code)).map((c) => c.code))
}
