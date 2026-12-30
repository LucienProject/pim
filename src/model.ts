import type pg from 'pg'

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
}

/** Langue des valeurs non traduites. */
export const NO_LOCALE = 0

export async function loadModel(c: pg.ClientBase): Promise<Model> {
  const attributes = await c.query<Attribute>('SELECT id, code, data_type, localizable, filterable FROM attribute')
  const locales = await c.query<Locale>('SELECT id, code, fallback_id FROM locale ORDER BY id')
  const types = await c.query<{ id: number; code: string; kind: 'product' | 'category' }>('SELECT id, code, kind FROM document_type ORDER BY id')
  const categories = await c.query<Category>('SELECT id, parent_id, code FROM category')
  return {
    attributes: new Map(attributes.rows.map((a) => [a.id, a])),
    locales: new Map(locales.rows.map((l) => [l.id, l])),
    types: new Map(types.rows.map((t) => [t.id, t])),
    categories: new Map(categories.rows.map((x) => [x.id, x]))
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
  if (!ok) throw new Error(`valeur invalide pour « ${a.code} » (${a.data_type}) : ${JSON.stringify(value)}`)
}
