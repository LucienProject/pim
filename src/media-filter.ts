// Filtre de la recherche des médias, sur leurs valeurs d'attributs : même syntaxe que celle des produits
// (src/filter.ts : attr eq / in / between / exists, all / any / not), traduite ici en SQL sur asset_values.
// Les filtres d'arborescence, de type de produit et de complétude n'ont pas de sens pour un média.
import { InvalidError } from './errors.ts'
import { NO_LOCALE, type Model, type Value } from './model.ts'
import type { Filter } from './filter.ts'

/**
 * Condition SQL sur le média « a ». Les valeurs passent en paramètres, à partir de $start : rend la condition et
 * les paramètres à ajouter.
 */
export function mediaFilterSql(model: Model, f: Filter, start: number): { sql: string; params: unknown[] } {
  const params: unknown[] = []
  const p = (v: unknown) => { params.push(v); return `$${start + params.length - 1}` }
  const walk = (f: Filter): string => {
    if ('all' in f) return f.all.length ? `(${f.all.map(walk).join(' AND ')})` : 'TRUE'
    if ('any' in f) return f.any.length ? `(${f.any.map(walk).join(' OR ')})` : 'FALSE'
    if ('not' in f) return `NOT ${walk(f.not)}`
    if (!('attr' in f)) throw new InvalidError('filtre de média : attributs seulement (attr, all, any, not)')
    const a = model.attributes.get(f.attr)!
    const key = p(String(a.id))
    // Langue : celle donnée ; sinon, pour un attribut traduit, n'importe laquelle.
    const locale = f.locale !== undefined ? `v.locale_id = ${p(f.locale)}` : a.localizable ? 'v.locale_id <> 0' : `v.locale_id = ${NO_LOCALE}`
    const has = (cond: string) => `EXISTS (SELECT 1 FROM asset_values v WHERE v.asset_id = a.id AND ${locale} AND ${cond})`
    const one = (value: Value) => {
      // Choix multiple : la liste contient le code ; sinon, valeur égale. L'inclusion profite de l'index.
      const wanted = a.data_type === 'options' ? [value] : value
      return `v.values @> jsonb_build_object(${key}::text, ${p(JSON.stringify(wanted))}::jsonb)`
    }
    switch (f.op) {
      case 'eq': return has(one(f.value))
      case 'in': return f.value.length ? has(`(${f.value.map(one).join(' OR ')})`) : 'FALSE'
      case 'exists': return has(`v.values ? ${key}::text`)
      case 'between': {
        if (a.data_type !== 'number' && a.data_type !== 'date') throw new InvalidError(`« ${a.code} » : between pour un nombre ou une date seulement`)
        const cast = a.data_type === 'number' ? 'numeric' : 'date'
        const bound = (v: Value | undefined, op: string) => v === undefined ? 'TRUE' : `(v.values ->> ${key}::text)::${cast} ${op} ${p(v)}::${cast}`
        return has(`jsonb_typeof(v.values -> ${key}::text) IS NOT NULL AND ${bound(f.min, '>=')} AND ${bound(f.max, '<=')}`)
      }
    }
  }
  return { sql: walk(f), params }
}
