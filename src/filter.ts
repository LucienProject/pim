import type { Attribute, Model, Value } from './model.ts'

/** Filtre enregistré sur un nœud. Les attributs y sont référencés par identifiant. */
export type Filter =
  | { all: Filter[] }
  | { any: Filter[] }
  | { not: Filter }
  | { type: number }
  /** Branche de l'arborescence interne, sous-nœuds compris. */
  | { category: number }
  | { attr: number; locale?: number; op: 'eq'; value: Value }
  | { attr: number; locale?: number; op: 'in'; value: Value[] }
  | { attr: number; locale?: number; op: 'between'; min?: Value; max?: Value }
  | { attr: number; locale?: number; op: 'exists' }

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
  if (a.data_type === 'number') return sortableNumber(Number(v))
  return String(v).slice(0, MAX_KEYWORD)
}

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
    if (!model.types.has(f.type)) throw new Error(`type de document ${f.type} supprimé`)
    return { term: { type_id: f.type } }
  }
  if ('category' in f) {
    if (!model.categories.has(f.category)) throw new Error(`nœud ${f.category} supprimé`)
    return { term: { category: f.category } }
  }
  if (!('attr' in f)) throw new Error(`filtre inconnu : ${JSON.stringify(f)}`)

  const a = model.attributes.get(f.attr)
  if (!a) throw new Error(`attribut ${f.attr} supprimé`)
  if (!a.filterable) throw new Error(`attribut « ${a.code} » non filtrable`)
  if (a.localizable !== (f.locale !== undefined)) {
    throw new Error(`attribut « ${a.code} » : langue ${a.localizable ? 'obligatoire' : 'interdite'}`)
  }
  if (f.locale !== undefined && !model.locales.has(f.locale)) throw new Error(`langue ${f.locale} supprimée`)

  const field = `f.${fieldKey(f.attr, f.locale)}`
  switch (f.op) {
    case 'eq': return { term: { [field]: encode(a, f.value) } }
    case 'in': return { terms: { [field]: f.value.map((v) => encode(a, v)) } }
    case 'exists': return { exists: { field } }
    case 'between': {
      if (a.data_type !== 'number' && a.data_type !== 'date') {
        throw new Error(`attribut « ${a.code} » : intervalle réservé aux nombres et aux dates`)
      }
      // Un champ "flattened" exige deux bornes, sinon la plage déborderait sur l'attribut voisin.
      return { range: { [field]: {
        gte: f.min === undefined ? '' : encode(a, f.min),
        lte: f.max === undefined ? '~' : encode(a, f.max)
      } } }
    }
    default: throw new Error(`opérateur inconnu : ${JSON.stringify(f)}`)
  }
}
