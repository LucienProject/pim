import type { Attribute, Model, Value } from './model.ts'
import { InvalidError } from './errors.ts'

/** Filtre enregistré sur un nœud. Les attributs y sont référencés par identifiant. */
export type Filter =
  | { all: Filter[] }
  | { any: Filter[] }
  | { not: Filter }
  | { type: number }
  /** Branche de l'arborescence interne, sous-nœuds compris. */
  | { category: number }
  /** Taux d'une complétude dans une langue, en pourcentage (bornes incluses). */
  | { completeness: number; locale: number; min?: number; max?: number }
  | { attr: number; locale?: number; op: 'eq'; value: Value }
  | { attr: number; locale?: number; op: 'in'; value: Value[] }
  | { attr: number; locale?: number; op: 'between'; min?: Value; max?: Value }
  | { attr: number; locale?: number; op: 'exists' }

/** Le même filtre, écrit avec des codes : c'est la forme exposée par l'API. */
export type CodeFilter =
  | { all: CodeFilter[] }
  | { any: CodeFilter[] }
  | { not: CodeFilter }
  | { type: string }
  | { category: string }
  | { completeness: string; type: string; locale: string; min?: number; max?: number }
  | { attr: string; locale?: string; op: 'eq'; value: Value }
  | { attr: string; locale?: string; op: 'in'; value: Value[] }
  | { attr: string; locale?: string; op: 'between'; min?: Value; max?: Value }
  | { attr: string; locale?: string; op: 'exists' }

/** Codes -> identifiants. Un code inconnu est une erreur de l'appelant. */
export function resolveFilter(model: Model, f: CodeFilter): Filter {
  const find = <T>(map: Map<string, T>, code: string, what: string): T => {
    const x = map.get(code)
    if (!x) throw new InvalidError(`${what} « ${code} » inconnu(e)`)
    return x
  }
  if ('all' in f) return { all: f.all.map((x) => resolveFilter(model, x)) }
  if ('any' in f) return { any: f.any.map((x) => resolveFilter(model, x)) }
  if ('not' in f) return { not: resolveFilter(model, f.not) }
  // Avant « type » : un filtre de complétude porte aussi une clé type.
  if ('completeness' in f) {
    const type = find(model.byCode.types, f.type, 'type de document')
    const c = model.completeness.get(type.id)?.find((x) => x.code === f.completeness)
    if (!c) throw new InvalidError(`complétude « ${f.completeness} » inconnue pour « ${f.type} »`)
    return { completeness: c.id, locale: find(model.byCode.locales, f.locale, 'langue').id, min: f.min, max: f.max }
  }
  if ('type' in f) return { type: find(model.byCode.types, f.type, 'type de document').id }
  if ('category' in f) return { category: find(model.byCode.categories, f.category, 'nœud').id }
  const attr = find(model.byCode.attributes, f.attr, 'attribut').id
  const locale = f.locale === undefined ? undefined : find(model.byCode.locales, f.locale, 'langue').id
  return { ...f, attr, ...(locale === undefined ? {} : { locale }) } as Filter
}

export const MAX_KEYWORD = 256

/**
 * Nombre -> chaîne dont l'ordre alphabétique suit l'ordre numérique.
 * Permet de garder un seul champ Elasticsearch pour tous les attributs.
 */
export function sortableNumber(n: number): string {
  const b = Buffer.alloc(8)
  b.writeDoubleBE(n === 0 ? 0 : n) // -0 et 0 doivent être égaux
  if (b[0]! & 0x80) for (let i = 0; i < 8; i++) b[i] = ~b[i]! & 0xff
  else b[0] = b[0]! | 0x80
  return b.toString('hex')
}

export function encode(a: Attribute, v: Value): string {
  if (Array.isArray(v)) throw new InvalidError(`attribut « ${a.code} » : une seule valeur attendue dans un filtre (« in » pour plusieurs)`)
  if (a.data_type === 'number') return sortableNumber(Number(v))
  return String(v).slice(0, MAX_KEYWORD)
}

/** Valeur indexée : une liste (choix multiple) l'est élément par élément, et « eq » trouve l'un d'eux. */
export function encodeIndexed(a: Attribute, v: Value): string | string[] {
  return Array.isArray(v) ? v.map((x) => encode(a, x)) : encode(a, v)
}

/** Champ du taux d'une complétude dans une langue, en pourcentage trié comme un nombre. */
export const completenessKey = (completenessId: number, localeId: number) => `c${completenessId}_l${localeId}`

export function fieldKey(attributeId: number, localeId?: number): string {
  return localeId ? `a${attributeId}_l${localeId}` : `a${attributeId}`
}

/** Traduit un filtre en requête Elasticsearch, ou échoue avec un message destiné au rapport. */
export function compile(model: Model, f: Filter): object {
  if ('all' in f) return { bool: { filter: f.all.map((x) => compile(model, x)) } }
  if ('any' in f) {
    if (f.any.length === 0) return { match_none: {} }
    return { bool: { should: f.any.map((x) => compile(model, x)), minimum_should_match: 1 } }
  }
  if ('not' in f) return { bool: { must_not: [compile(model, f.not)] } }
  if ('type' in f) {
    if (!model.types.has(f.type)) throw new InvalidError(`type de document ${f.type} supprimé`)
    return { term: { type_id: f.type } }
  }
  if ('category' in f) {
    if (!model.categories.has(f.category)) throw new InvalidError(`nœud ${f.category} supprimé`)
    return { term: { category: f.category } }
  }
  if ('completeness' in f) {
    const field = `f.${completenessKey(f.completeness, f.locale)}`
    return { range: { [field]: {
      gte: sortableNumber(f.min ?? 0), lte: sortableNumber(f.max ?? 100)
    } } }
  }
  if (!('attr' in f)) throw new InvalidError(`filtre inconnu : ${JSON.stringify(f)}`)

  const a = model.attributes.get(f.attr)
  if (!a) throw new InvalidError(`attribut ${f.attr} supprimé`)
  if (!a.filterable) throw new InvalidError(`attribut « ${a.code} » non filtrable`)
  if (a.localizable !== (f.locale !== undefined)) {
    throw new InvalidError(`attribut « ${a.code} » : langue ${a.localizable ? 'obligatoire' : 'interdite'}`)
  }
  if (f.locale !== undefined && !model.locales.has(f.locale)) throw new InvalidError(`langue ${f.locale} supprimée`)

  const field = `f.${fieldKey(f.attr, f.locale)}`
  switch (f.op) {
    case 'eq': return { term: { [field]: encode(a, f.value) } }
    case 'in': return { terms: { [field]: f.value.map((v) => encode(a, v)) } }
    case 'exists': return { exists: { field } }
    case 'between': {
      if (a.data_type !== 'number' && a.data_type !== 'date') {
        throw new InvalidError(`attribut « ${a.code} » : intervalle réservé aux nombres et aux dates`)
      }
      // Un champ "flattened" exige deux bornes, sinon la plage déborderait sur l'attribut voisin.
      return { range: { [field]: {
        gte: f.min === undefined ? '' : encode(a, f.min),
        lte: f.max === undefined ? '~' : encode(a, f.max)
      } } }
    }
    default: throw new InvalidError(`opérateur inconnu : ${JSON.stringify(f)}`)
  }
}
