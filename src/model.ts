import type pg from 'pg'

export type DataType = 'text' | 'option' | 'number' | 'boolean' | 'date'
export type Value = string | number | boolean
export type Attribute = { id: number; code: string; data_type: DataType; localizable: boolean; filterable: boolean }
export type Locale = { id: number; code: string; fallback_id: number | null }
export type Model = {
  attributes: Map<number, Attribute>
  locales: Map<number, Locale>
  types: Map<number, { id: number; code: string }>
}

/** Langue des valeurs non traduites. */
export const NO_LOCALE = 0

export async function loadModel(c: pg.ClientBase): Promise<Model> {
  const attributes = await c.query<Attribute>('SELECT id, code, data_type, localizable, filterable FROM attribute')
  const locales = await c.query<Locale>('SELECT id, code, fallback_id FROM locale ORDER BY id')
  const types = await c.query<{ id: number; code: string }>('SELECT id, code FROM document_type ORDER BY id')
  return {
    attributes: new Map(attributes.rows.map((a) => [a.id, a])),
    locales: new Map(locales.rows.map((l) => [l.id, l])),
    types: new Map(types.rows.map((t) => [t.id, t]))
  }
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
