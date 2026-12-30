import type pg from 'pg'
import { withTenant } from './db.ts'
import { assertValue, loadModel, NO_LOCALE, type Value } from './model.ts'

export type Change = { attributeId: number; localeId?: number; value: Value | null }

/** Seul chemin d'écriture d'un produit : valeurs, historique et outbox dans une même transaction. */
export async function updateProduct(tenantId: number, productId: number, author: string, changes: Change[]): Promise<number> {
  return withTenant(tenantId, async (c) => {
    const model = await loadModel(c)
    const { rows: [p] } = await c.query<{ version: number; document_type_id: number }>(
      'UPDATE product SET version = version + 1, updated_at = now() WHERE id = $1 RETURNING version, document_type_id', [productId])
    if (!p) throw new Error(`produit ${productId} introuvable`)
    const allowed = new Set((await c.query<{ attribute_id: number }>(
      'SELECT attribute_id FROM document_type_attribute WHERE document_type_id = $1 AND attribute_id = ANY($2)',
      [p.document_type_id, changes.map((x) => x.attributeId)])).rows.map((r) => r.attribute_id))

    const history: object[] = []
    for (const { attributeId, localeId = NO_LOCALE, value } of changes) {
      const a = model.attributes.get(attributeId)
      if (!a || !allowed.has(attributeId)) throw new Error(`attribut ${attributeId} absent de ce type de document`)
      if (a.localizable !== (localeId !== NO_LOCALE)) throw new Error(`attribut « ${a.code} » : langue incorrecte`)
      if (localeId !== NO_LOCALE && !model.locales.has(localeId)) throw new Error(`langue ${localeId} inconnue`)
      if (value !== null) assertValue(a, value)
      history.push({ attributeId, localeId, before: await write(c, tenantId, productId, localeId, attributeId, value), after: value })
    }
    await c.query('INSERT INTO change_log (tenant_id, product_id, version, author, changes) VALUES ($1, $2, $3, $4, $5)',
      [tenantId, productId, p.version, author, JSON.stringify(history)])
    await c.query('INSERT INTO outbox (tenant_id, product_id) VALUES ($1, $2)', [tenantId, productId])
    return p.version
  })
}

async function write(c: pg.ClientBase, tenantId: number, productId: number, localeId: number, attributeId: number, value: Value | null) {
  const key = String(attributeId)
  const { rows } = await c.query<{ v: Value | null }>(
    'SELECT values -> $3::text AS v FROM product_values WHERE product_id = $1 AND locale_id = $2', [productId, localeId, key])
  if (value === null) {
    await c.query('UPDATE product_values SET values = values - $3::text WHERE product_id = $1 AND locale_id = $2', [productId, localeId, key])
  } else {
    await c.query(
      `INSERT INTO product_values (tenant_id, product_id, locale_id, values) VALUES ($1, $2, $3, jsonb_build_object($4::text, $5::jsonb))
       ON CONFLICT (product_id, locale_id) DO UPDATE SET values = product_values.values || excluded.values`,
      [tenantId, productId, localeId, key, JSON.stringify(value)])
  }
  return rows[0]?.v ?? null
}

export async function deleteProduct(tenantId: number, productId: number): Promise<void> {
  await withTenant(tenantId, async (c) => {
    const r = await c.query('DELETE FROM product WHERE id = $1', [productId])
    if (!r.rowCount) throw new Error(`produit ${productId} introuvable`)
    await c.query('INSERT INTO outbox (tenant_id, product_id) VALUES ($1, $2)', [tenantId, productId])
  })
}
