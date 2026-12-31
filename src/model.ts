import type pg from 'pg'
import { InvalidError } from './errors.ts'

export type DataType = 'text' | 'option' | 'number' | 'boolean' | 'date'
export type Value = string | number | boolean
export type Attribute = { id: number; code: string; data_type: DataType; localizable: boolean; filterable: boolean }
export type Locale = { id: number; code: string; fallback_id: number | null }
export type Category = { id: number; parent_id: number | null; code: string }
export type Model = {
  attributes: Map<number, Attribute>
  locales: Map<number, Locale>
  types: Map<number, { id: number; code: string; kind: 'product' | 'category' }>
  categories: Map<number, Category>
  /** Attributs de chaque type de document. */
  typeAttributes: Map<number, Set<number>>
  /** Les mêmes, par code : l'API ne parle qu'en codes. */
  byCode: {
    attributes: Map<string, Attribute>
    locales: Map<string, Locale>
    types: Map<string, { id: number; code: string; kind: 'product' | 'category' }>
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
  const attributes = await c.query<Attribute>('SELECT id, code, data_type, localizable, filterable FROM attribute')
  const locales = await c.query<Locale>('SELECT id, code, fallback_id FROM locale ORDER BY id')
  const types = await c.query<{ id: number; code: string; kind: 'product' | 'category' }>('SELECT id, code, kind FROM document_type ORDER BY id')
  const categories = await c.query<Category>('SELECT id, parent_id, code FROM category')
  const links = await c.query<{ document_type_id: number; attribute_id: number }>('SELECT document_type_id, attribute_id FROM document_type_attribute')
  const typeAttributes = new Map(types.rows.map((t) => [t.id, new Set<number>()]))
  for (const l of links.rows) typeAttributes.get(l.document_type_id)?.add(l.attribute_id)
  const byId = <T extends { id: number }>(rows: T[]) => new Map(rows.map((x) => [x.id, x]))
  const byCode = <T extends { code: string }>(rows: T[]) => new Map(rows.map((x) => [x.code, x]))
  return {
    attributes: byId(attributes.rows), locales: byId(locales.rows), types: byId(types.rows), categories: byId(categories.rows), typeAttributes,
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
    : typeof value === 'string'
  if (!ok) throw new InvalidError(`valeur invalide pour « ${a.code} » (${a.data_type}) : ${JSON.stringify(value)}`)
}
