import type pg from 'pg'
import { InvalidError } from './errors.ts'

export type DataType = 'text' | 'option' | 'options' | 'number' | 'boolean' | 'date'
/** Une valeur ; un attribut à choix multiple (options) porte une liste de codes. */
export type Value = string | number | boolean | string[]
/** Règles de validation d'un attribut, selon son type de données. */
export type Rules = { maxLength?: number; decimals?: number; min?: number | string; max?: number | string }
export type Attribute = {
  id: number; code: string; data_type: DataType; localizable: boolean; filterable: boolean; rules: Rules
  /** Codes autorisés, pour option et options. */
  options?: Set<string>
  /** Type de valeur (option, options) : ses types de lien s'appliquent à chaque valeur de la liste. */
  value_type_id: number | null
}
/** Complétude d'un type : les attributs à remplir, et un nombre minimal de liens par type de lien. */
export type Completeness = { id: number; code: string; typeId: number; attributes: number[]; links: { linkTypeId: number; minimum: number }[] }
/** Type de lien d'un type de document : vers des produits (d'un type, ou de tous) ou vers des médias. */
export type LinkType = { id: number; code: string; typeId: number; target: 'product' | 'asset'; targetTypeId: number | null; maxItems: number | null }
export type Locale = { id: number; code: string; fallback_id: number | null }
export type Category = { id: number; parent_id: number | null; code: string }
/** Nature d'un type de document : produits, nœuds de l'arborescence, variantes de produits, valeurs de liste, ou médias. */
export type TypeKind = 'product' | 'category' | 'variant' | 'value' | 'asset'
/** Un type de produit peut accepter des variantes d'un type de variante. */
export type DocumentType = { id: number; code: string; kind: TypeKind; variantTypeId: number | null }
export type Model = {
  attributes: Map<number, Attribute>
  locales: Map<number, Locale>
  types: Map<number, DocumentType>
  categories: Map<number, Category>
  /** Attributs de chaque type de document. */
  typeAttributes: Map<number, Set<number>>
  /** Complétudes de chaque type, dans l'ordre. */
  completeness: Map<number, Completeness[]>
  linkTypes: Map<number, LinkType>
  /** Types de lien de chaque type de document, dans l'ordre. */
  typeLinks: Map<number, LinkType[]>
  /** Les mêmes, par code : l'API ne parle qu'en codes. */
  byCode: {
    attributes: Map<string, Attribute>
    locales: Map<string, Locale>
    types: Map<string, DocumentType>
    categories: Map<string, Category>
  }
}

/** Langue des valeurs non traduites. */
export const NO_LOCALE = 0

/** Dernier modèle lu, par base. Partagé : à ne jamais modifier. */
const cache = new Map<string, { key: string; model: Model }>()

/**
 * Modèle de données du client, relu seulement s'il a changé. La clé combine le compteur model_version
 * (avancé par déclencheur à chaque écriture du modèle) et la transaction qui l'a écrit en dernier (xmin) :
 * un modèle lu dans une transaction ensuite annulée ne peut pas être resservi, son xmin n'étant jamais visible.
 */
export async function loadModel(c: pg.ClientBase): Promise<Model> {
  const database = (c as pg.ClientBase & { database: string }).database
  const { rows: [v] } = await c.query<{ key: string }>(`SELECT n || ':' || xmin AS key FROM model_version`)
  const hit = cache.get(database)
  if (v && hit?.key === v.key) return hit.model
  const model = await readModel(c)
  if (v) cache.set(database, { key: v.key, model })
  return model
}

async function readModel(c: pg.ClientBase): Promise<Model> {
  const attributes = await c.query<Attribute>('SELECT id, code, data_type, localizable, filterable, rules, value_type_id FROM attribute')
  const options = await c.query<{ attribute_id: number; code: string }>('SELECT attribute_id, code FROM attribute_option')
  const byAttribute = new Map(attributes.rows.map((a) => [a.id, a]))
  for (const a of attributes.rows) if (a.data_type === 'option' || a.data_type === 'options') a.options = new Set()
  for (const o of options.rows) byAttribute.get(o.attribute_id)?.options?.add(o.code)
  const settings = await c.query<Completeness>(
    `SELECT c.id, c.code, c.document_type_id AS "typeId",
            array(SELECT a.attribute_id FROM completeness_attribute a WHERE a.completeness_id = c.id ORDER BY a.attribute_id) AS attributes,
            coalesce((SELECT jsonb_agg(jsonb_build_object('linkTypeId', l.link_type_id, 'minimum', l.minimum) ORDER BY l.link_type_id)
                      FROM completeness_link l WHERE l.completeness_id = c.id), '[]') AS links
     FROM completeness c ORDER BY c.position, c.id`)
  const linkTypes = await c.query<LinkType>(
    `SELECT id, code, document_type_id AS "typeId", target, target_type_id AS "targetTypeId", max_items AS "maxItems"
     FROM link_type ORDER BY position, id`)
  const locales = await c.query<Locale>('SELECT id, code, fallback_id FROM locale ORDER BY id')
  const types = await c.query<DocumentType>('SELECT id, code, kind, variant_type_id AS "variantTypeId" FROM document_type ORDER BY id')
  const categories = await c.query<Category>('SELECT id, parent_id, code FROM category')
  const links = await c.query<{ document_type_id: number; attribute_id: number }>('SELECT document_type_id, attribute_id FROM document_type_attribute')
  const typeAttributes = new Map(types.rows.map((t) => [t.id, new Set<number>()]))
  for (const l of links.rows) typeAttributes.get(l.document_type_id)?.add(l.attribute_id)
  const completeness = new Map(types.rows.map((t) => [t.id, [] as Completeness[]]))
  for (const x of settings.rows) completeness.get(x.typeId)?.push(x)
  const typeLinks = new Map(types.rows.map((t) => [t.id, [] as LinkType[]]))
  for (const l of linkTypes.rows) typeLinks.get(l.typeId)?.push(l)
  const byId = <T extends { id: number }>(rows: T[]) => new Map(rows.map((x) => [x.id, x]))
  const byCode = <T extends { code: string }>(rows: T[]) => new Map(rows.map((x) => [x.code, x]))
  return {
    attributes: byId(attributes.rows), locales: byId(locales.rows), types: byId(types.rows), categories: byId(categories.rows), typeAttributes, completeness, linkTypes: byId(linkTypes.rows), typeLinks,
    byCode: {
      attributes: byCode(attributes.rows), locales: byCode(locales.rows), types: byCode(types.rows), categories: byCode(categories.rows)
    }
  }
}

/** Le nœud puis ses ancêtres jusqu'à la racine. La base interdit les boucles ; la borne protège d'un modèle incohérent. */
export function ancestors(model: Model, categoryId: number): number[] {
  const chain: number[] = []
  for (let id: number | null = categoryId; id !== null && chain.length < 1000; id = model.categories.get(id)?.parent_id ?? null) {
    if (!model.categories.has(id)) break
    chain.push(id)
  }
  return chain
}

/** Chemin de codes de la racine au nœud : « pim/shoes/shoes_1 ». */
export function categoryPath(model: Model, categoryId: number | null): string | null {
  if (categoryId === null) return null
  return ancestors(model, categoryId).map((id) => model.categories.get(id)!.code).reverse().join('/')
}

/** Valeur d'un attribut traduit, avec un seul niveau de langue de repli. */
export function localized(
  model: Model,
  values: Map<number, Record<string, Value>>,
  attributeId: number,
  localeId: number
): Value | undefined {
  const own = values.get(localeId)?.[attributeId]
  if (own !== undefined) return own
  const fallback = model.locales.get(localeId)?.fallback_id
  return fallback == null ? undefined : values.get(fallback)?.[attributeId]
}

export function assertValue(a: Attribute, value: unknown): asserts value is Value {
  const ok =
    a.data_type === 'number' ? typeof value === 'number' && Number.isFinite(value)
    : a.data_type === 'boolean' ? typeof value === 'boolean'
    : a.data_type === 'date' ? typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
      && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value)
    : a.data_type === 'options' ? Array.isArray(value) && value.length > 0 && value.every((x) => typeof x === 'string')
    : typeof value === 'string'
  const invalid = (why: string) => new InvalidError(`valeur invalide pour « ${a.code} » : ${why}`)
  if (!ok) throw invalid(`${JSON.stringify(value)} (${a.data_type}${a.data_type === 'options' ? ', liste non vide de codes' : ''})`)
  const r = a.rules
  switch (a.data_type) {
    case 'option':
    case 'options': {
      const codes = Array.isArray(value) ? value : [value as string]
      if (new Set(codes).size !== codes.length) throw invalid('une valeur apparaît deux fois')
      const unknown = codes.filter((x) => !a.options?.has(x))
      if (unknown.length) throw invalid(`${unknown.map((x) => `« ${x} »`).join(', ')} absent(e) de la liste`)
      break
    }
    case 'text':
      if (r.maxLength !== undefined && (value as string).length > r.maxLength) throw invalid(`${(value as string).length} caractères pour ${r.maxLength} au plus`)
      break
    case 'number': {
      const n = value as number
      if (r.min !== undefined && n < Number(r.min)) throw invalid(`${n} inférieur au minimum ${r.min}`)
      if (r.max !== undefined && n > Number(r.max)) throw invalid(`${n} supérieur au maximum ${r.max}`)
      if (r.decimals !== undefined && decimalsOf(n) > r.decimals) throw invalid(`${n} a plus de ${r.decimals} décimale(s)`)
      break
    }
    case 'date': {
      const d = value as string
      if (r.min !== undefined && d < String(r.min)) throw invalid(`${d} antérieure au ${r.min}`)
      if (r.max !== undefined && d > String(r.max)) throw invalid(`${d} postérieure au ${r.max}`)
      break
    }
  }
}

function decimalsOf(n: number): number {
  const s = String(n)
  if (s.includes('e-')) return Number(s.split('e-')[1]) + (s.split('e-')[0]!.split('.')[1]?.length ?? 0)
  return s.split('.')[1]?.length ?? 0
}

/** Taux par complétude puis par langue (0 à 1), avec les attributs manquants. Une complétude vide est remplie. */
export type CompletenessResult = { ratio: number; missing: number[]; missingLinks: { linkTypeId: number; have: number; need: number }[] }

/**
 * Taux par complétude puis par langue (0 à 1), avec ce qui manque. Chaque attribut et chaque exigence de liens
 * compte pour un élément ; les liens ne dépendent pas de la langue. Une complétude vide est remplie.
 */
export function completenessOf(model: Model, typeId: number, values: Map<number, Record<string, Value>>, links: Map<number, number> = new Map()) {
  const out: Record<string, Record<string, CompletenessResult>> = {}
  for (const c of model.completeness.get(typeId) ?? []) {
    const missingLinks = c.links.filter((x) => (links.get(x.linkTypeId) ?? 0) < x.minimum)
      .map((x) => ({ linkTypeId: x.linkTypeId, have: links.get(x.linkTypeId) ?? 0, need: x.minimum }))
    const total = c.attributes.length + c.links.length
    const perLocale: Record<string, CompletenessResult> = {}
    for (const l of model.locales.values()) {
      const missing = c.attributes.filter((id) => {
        const a = model.attributes.get(id)
        if (!a) return false
        const v = a.localizable ? localized(model, values, id, l.id) : values.get(NO_LOCALE)?.[id]
        return v === undefined || v === '' || (Array.isArray(v) && v.length === 0)
      })
      perLocale[l.code] = { ratio: total ? (total - missing.length - missingLinks.length) / total : 1, missing, missingLinks }
    }
    out[c.code] = perLocale
  }
  return out
}
