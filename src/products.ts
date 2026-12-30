import type pg from 'pg'
import { assertCanEdit, type Access } from './access.ts'
import { withTenant, type Tenant } from './db.ts'
import { assertValue, categoryPath, loadModel, NO_LOCALE, type Model, type Value } from './model.ts'

export type Change = { attributeId: number; localeId?: number; value: Value | null }

/** Seul chemin d'écriture d'un produit : valeurs, historique et outbox dans une même transaction. */
export async function updateProduct(t: Tenant, productId: number, author: string, changes: Change[], access?: Access): Promise<number> {
  return withTenant(t, async (c) => {
    const model = await loadModel(c)
    const { rows: [p] } = await c.query<{ version: number; document_type_id: number; category_id: number | null }>(
      'UPDATE product SET version = version + 1, updated_at = now() WHERE id = $1 RETURNING version, document_type_id, category_id', [productId])
    if (!p) throw new Error(`produit ${productId} introuvable`)
    assertCanEdit(model, access, p.category_id)
    const history = await writeValues(c, model, VALUES.product, productId, p.document_type_id, changes)
    await c.query('INSERT INTO change_log (product_id, version, author, changes) VALUES ($1, $2, $3, $4)',
      [productId, p.version, author, JSON.stringify(history)])
    await c.query('INSERT INTO outbox (product_id) VALUES ($1)', [productId])
    return p.version
  })
}

/**
 * Range un produit dans un nœud interne (une feuille), ou le retire de l'arborescence avec `null`.
 * Le profil doit avoir accès au nœud de départ comme au nœud d'arrivée.
 */
export async function classifyProduct(t: Tenant, productId: number, categoryCode: string | null, author: string, access?: Access): Promise<number> {
  return withTenant(t, async (c) => {
    const model = await loadModel(c)
    const target = categoryCode === null ? null : [...model.categories.values()].find((x) => x.code === categoryCode)?.id
    if (target === undefined) throw new Error(`nœud « ${categoryCode} » introuvable`)
    const { rows: [before] } = await c.query<{ category_id: number | null }>('SELECT category_id FROM product WHERE id = $1 FOR UPDATE', [productId])
    if (!before) throw new Error(`produit ${productId} introuvable`)
    assertCanEdit(model, access, before.category_id)
    assertCanEdit(model, access, target)
    // Feuille uniquement et 1 000 produits au plus : vérifié par la base.
    const { rows: [p] } = await c.query<{ version: number }>(
      'UPDATE product SET category_id = $2, version = version + 1, updated_at = now() WHERE id = $1 RETURNING version', [productId, target])
    await c.query('INSERT INTO change_log (product_id, version, author, changes) VALUES ($1, $2, $3, $4)', [productId, p!.version, author,
      JSON.stringify([{ category: { before: categoryPath(model, before.category_id), after: categoryPath(model, target) } }])])
    await c.query('INSERT INTO outbox (product_id) VALUES ($1)', [productId])
    return p!.version
  })
}

/** Valeurs des attributs propres à un nœud, selon le type de catégorie qui lui est attribué. */
export async function updateCategory(t: Tenant, categoryId: number, changes: Change[]): Promise<void> {
  await withTenant(t, async (c) => {
    const model = await loadModel(c)
    const { rows: [x] } = await c.query<{ document_type_id: number | null }>(
      'SELECT document_type_id FROM category WHERE id = $1 FOR UPDATE', [categoryId])
    if (!x) throw new Error(`nœud ${categoryId} introuvable`)
    if (x.document_type_id === null) throw new Error(`nœud ${categoryId} sans type : aucun attribut possible`)
    await writeValues(c, model, VALUES.category, categoryId, x.document_type_id, changes)
  })
}

export async function deleteProduct(t: Tenant, productId: number, access?: Access): Promise<void> {
  await withTenant(t, async (c) => {
    const model = await loadModel(c)
    const { rows: [p] } = await c.query<{ category_id: number | null }>('DELETE FROM product WHERE id = $1 RETURNING category_id', [productId])
    if (!p) throw new Error(`produit ${productId} introuvable`)
    assertCanEdit(model, access, p.category_id)
    await c.query('INSERT INTO outbox (product_id) VALUES ($1)', [productId])
  })
}

// Les produits et les nœuds rangent leurs valeurs de la même façon : une ligne par langue, clés = identifiants d'attribut.
const VALUES = {
  product: { table: 'product_values', owner: 'product_id' },
  category: { table: 'category_values', owner: 'category_id' }
} as const
type Store = (typeof VALUES)[keyof typeof VALUES]

async function writeValues(c: pg.ClientBase, model: Model, store: Store, ownerId: number, typeId: number, changes: Change[]) {
  const allowed = new Set((await c.query<{ attribute_id: number }>(
    'SELECT attribute_id FROM document_type_attribute WHERE document_type_id = $1 AND attribute_id = ANY($2)',
    [typeId, changes.map((x) => x.attributeId)])).rows.map((r) => r.attribute_id))
  const history: object[] = []
  for (const { attributeId, localeId = NO_LOCALE, value } of changes) {
    const a = model.attributes.get(attributeId)
    if (!a || !allowed.has(attributeId)) throw new Error(`attribut ${attributeId} absent de ce type de document`)
    if (a.localizable !== (localeId !== NO_LOCALE)) throw new Error(`attribut « ${a.code} » : langue incorrecte`)
    if (localeId !== NO_LOCALE && !model.locales.has(localeId)) throw new Error(`langue ${localeId} inconnue`)
    if (value !== null) assertValue(a, value)
    history.push({ attributeId, localeId, before: await write(c, store, ownerId, localeId, attributeId, value), after: value })
  }
  return history
}

async function write(c: pg.ClientBase, { table, owner }: Store, ownerId: number, localeId: number, attributeId: number, value: Value | null) {
  const key = String(attributeId)
  const { rows } = await c.query<{ v: Value | null }>(
    `SELECT values -> $3::text AS v FROM ${table} WHERE ${owner} = $1 AND locale_id = $2`, [ownerId, localeId, key])
  if (value === null) {
    await c.query(`UPDATE ${table} SET values = values - $3::text WHERE ${owner} = $1 AND locale_id = $2`, [ownerId, localeId, key])
  } else {
    await c.query(
      `INSERT INTO ${table} (${owner}, locale_id, values) VALUES ($1, $2, jsonb_build_object($3::text, $4::jsonb))
       ON CONFLICT (${owner}, locale_id) DO UPDATE SET values = ${table}.values || excluded.values`,
      [ownerId, localeId, key, JSON.stringify(value)])
  }
  return rows[0]?.v ?? null
}
