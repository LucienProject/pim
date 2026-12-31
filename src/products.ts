import type pg from 'pg'
import { assertCanEdit, canEdit, type Access } from './access.ts'
import { withTenant, type Tenant } from './db.ts'
import { ConflictError, InvalidError, NotFoundError } from './errors.ts'
import { groupLinks, LINKS, writeLinks, type LinksInput } from './links.ts'
import { unlinkTargets } from './media.ts'
import { assertValue, categoryPath, completenessOf, loadModel, NO_LOCALE, type Model, type Value } from './model.ts'

export type Change = { attributeId: number; localeId?: number; value: Value | null }

/** Valeurs écrites avec des codes, comme dans l'API. `null` efface une valeur. */
export type ValuesInput = {
  values?: Record<string, Value | null>
  translations?: Record<string, Record<string, Value | null>>
}
/**
 * Un produit, ou une variante si `parent` est donné : son type est alors le type de variante du parent
 * (déduit si absent), et elle n'est pas rangée dans l'arborescence.
 */
export type ProductInput = ValuesInput & {
  code: string; type?: string; category?: string | null; links?: LinksInput
  parent?: string; active?: boolean
}
export type ProductPatch = ValuesInput & {
  category?: string | null; links?: LinksInput
  /** Variantes seulement : rattachement à un autre produit (en dernière position), état actif. */
  parent?: string; active?: boolean
  /** Version lue : refus si quelqu'un a écrit depuis. */ version?: number
}
export type ProductView = {
  code: string; type: string; category: string | null; categoryPath: string | null; version: number; updatedAt: string
  /** Produit parent d'une variante, sinon null. */
  parent: string | null
  /** Variante : position parmi celles du parent (à partir de 1) ; null pour un produit. */
  position: number | null
  active: boolean
  /** Nombre de variantes d'un produit (0 pour une variante). */
  variants: number
  values: Record<string, Value>; translations: Record<string, Record<string, Value>>
  /** Codes liés, par type de lien. */
  links: Record<string, string[]>
  /** Par complétude puis par langue : pourcentage rempli, attributs manquants et liens insuffisants. */
  completeness: Record<string, Record<string, { percent: number; missing: string[]; missingLinks: { type: string; have: number; need: number }[] }>>
}

/** Seul chemin d'écriture d'un produit : valeurs, historique et outbox dans une même transaction. */
export async function updateProduct(t: Tenant, productId: number, author: string, changes: Change[], access?: Access): Promise<number> {
  return withTenant(t, async (c) => {
    const model = await loadModel(c)
    const p = await lock(c, model, 'id', productId, access)
    return save(c, model, p, { changes }, author, access)
  })
}

/**
 * Range un produit dans un nœud interne (une feuille), ou le retire de l'arborescence avec `null`.
 * Le profil doit avoir accès au nœud de départ comme au nœud d'arrivée.
 */
export async function classifyProduct(t: Tenant, productId: number, categoryCode: string | null, author: string, access?: Access): Promise<number> {
  return withTenant(t, async (c) => {
    const model = await loadModel(c)
    const p = await lock(c, model, 'id', productId, access)
    return save(c, model, p, { changes: [], category: categoryCode }, author, access)
  })
}

export async function deleteProduct(t: Tenant, productId: number, access?: Access, author = 'système'): Promise<void> {
  await withTenant(t, async (c) => {
    const model = await loadModel(c)
    await remove(c, await lock(c, model, 'id', productId, access), author)
  })
}

// ---- Par code, pour l'API ----

/** Un produit hors des branches du profil est introuvable pour lui : son existence ne fuit pas. */
export async function getProduct(t: Tenant, code: string, access?: Access): Promise<ProductView> {
  return withTenant(t, async (c) => {
    const model = await loadModel(c)
    const { rows: [p] } = await c.query<Row>(`${SELECT} WHERE p.code = $1`, [code])
    if (!p || (access && !canEdit(model, access, p.access_category))) throw new NotFoundError(`produit « ${code} » introuvable`)
    return (await views(c, model, [p]))[0]!
  })
}

export async function createProduct(t: Tenant, input: ProductInput, author: string, access?: Access): Promise<ProductView> {
  return withTenant(t, async (c) => {
    const model = await loadModel(c)
    let typeId: number, category: number | null = null, parent: Row | null = null, position = 0
    if (input.parent !== undefined) {
      if (input.category != null) throw new InvalidError('une variante n\'est pas rangée dans l\'arborescence : elle suit son produit')
      parent = await lockParent(c, model, input.parent, access)
      typeId = variantTypeFor(model, parent, input.type)
      position = await nextPosition(c, parent.id)
    } else {
      if (input.active !== undefined) throw new InvalidError('« active » est réservé aux variantes')
      const type = input.type === undefined ? undefined : model.byCode.types.get(input.type)
      if (!type || type.kind !== 'product') throw new InvalidError(`type de produit « ${input.type ?? ''} » inconnu`)
      typeId = type.id
      category = categoryId(model, input.category ?? null)
      assertCanEdit(model, access, category)
    }
    const { rows: [created] } = await c.query<{ id: number }>(
      `INSERT INTO product (document_type_id, code, category_id, parent_id, position, active) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (code) DO NOTHING RETURNING id`, [typeId, input.code, category, parent?.id ?? null, position, input.active ?? true])
    if (!created) throw new ConflictError(`le produit « ${input.code} » existe déjà`)
    const history = await writeValues(c, model, VALUES.product, created.id, typeId, toChanges(model, input))
    if (input.links) history.push(...await writeLinks(c, model, LINKS.product, { id: created.id, typeId, productCode: input.code }, input.links, access))
    const origin = parent ? { type: model.types.get(typeId)!.code, parent: input.parent } : { type: model.types.get(typeId)!.code, category: categoryPath(model, category) }
    await c.query('INSERT INTO change_log (product_id, version, author, changes) VALUES ($1, 1, $2, $3)',
      [created.id, author, JSON.stringify([{ created: origin }, ...history])])
    await c.query('INSERT INTO outbox (product_id) VALUES ($1)', [created.id])
    const { rows: [p] } = await c.query<Row>(`${SELECT} WHERE p.id = $1`, [created.id])
    return (await views(c, model, [p!]))[0]!
  })
}

export async function patchProduct(t: Tenant, code: string, patch: ProductPatch, author: string, access?: Access): Promise<ProductView> {
  return withTenant(t, async (c) => {
    const model = await loadModel(c)
    const p = await lock(c, model, 'code', code, access)
    if (patch.version !== undefined && patch.version !== p.version) {
      throw new ConflictError(`produit « ${code} » modifié entre-temps : version ${p.version}, ${patch.version} attendue`)
    }
    await save(c, model, p, { changes: toChanges(model, patch), category: patch.category, links: patch.links, parent: patch.parent, active: patch.active }, author, access)
    const { rows: [fresh] } = await c.query<Row>(`${SELECT} WHERE p.id = $1`, [p.id])
    return (await views(c, model, [fresh!]))[0]!
  })
}

export async function deleteProductByCode(t: Tenant, code: string, access?: Access, author = 'système'): Promise<void> {
  await withTenant(t, async (c) => {
    const model = await loadModel(c)
    await remove(c, await lock(c, model, 'code', code, access), author)
  })
}

// ---- Variantes ----

export const MAX_VARIANT_PAGE = 500

/** Variantes d'un produit, dans l'ordre, par pages. */
export async function listVariants(t: Tenant, code: string, o: { offset?: number; limit?: number } = {}, access?: Access): Promise<{ total: number; items: ProductView[] }> {
  return withTenant(t, async (c) => {
    const model = await loadModel(c)
    const { rows: [p] } = await c.query<Row>(`${SELECT} WHERE p.code = $1`, [code])
    if (!p || (access && !canEdit(model, access, p.access_category))) throw new NotFoundError(`produit « ${code} » introuvable`)
    if (p.parent_id !== null) throw new InvalidError(`« ${code} » est une variante : une variante n'a pas de variantes`)
    const limit = Math.min(o.limit ?? 100, MAX_VARIANT_PAGE)
    const { rows } = await c.query<Row>(`${SELECT} WHERE p.parent_id = $1 ORDER BY p.position, p.id OFFSET $2 LIMIT $3`, [p.id, o.offset ?? 0, limit])
    const { rows: [n] } = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM product WHERE parent_id = $1', [p.id])
    return { total: n!.n, items: await views(c, model, rows) }
  })
}

/**
 * Réordonne les variantes d'un produit : celles données passent en tête, dans cet ordre, les autres suivent
 * dans leur ordre actuel. Une variante qui change de position prend une nouvelle version.
 */
export async function orderVariants(t: Tenant, code: string, codes: string[], author: string, access?: Access): Promise<string[]> {
  return withTenant(t, async (c) => {
    const model = await loadModel(c)
    const parent = await lockParent(c, model, code, access)
    if (new Set(codes).size !== codes.length) throw new InvalidError('une variante apparaît deux fois')
    const { rows } = await c.query<{ id: number; code: string; position: number }>(
      'SELECT id, code, position FROM product WHERE parent_id = $1 ORDER BY position, id FOR UPDATE', [parent.id])
    const byCode = new Map(rows.map((r) => [r.code, r]))
    const unknown = codes.filter((x) => !byCode.has(x))
    if (unknown.length) throw new InvalidError(`variante(s) absente(s) de « ${code} » : ${unknown.join(', ')}`)
    const listed = new Set(codes)
    const order = [...codes.map((x) => byCode.get(x)!), ...rows.filter((r) => !listed.has(r.code))]
    const moved = order.map((r, i) => ({ ...r, next: i + 1 })).filter((r) => r.position !== r.next)
    if (moved.length) {
      const { rows: versions } = await c.query<{ id: number; version: number }>(
        `UPDATE product p SET position = m.next, version = p.version + 1, updated_at = now()
         FROM unnest($1::bigint[], $2::int[]) m(id, next) WHERE p.id = m.id RETURNING p.id, p.version`,
        [moved.map((r) => r.id), moved.map((r) => r.next)])
      const before = new Map(moved.map((r) => [Number(r.id), r]))
      await c.query(`INSERT INTO change_log (product_id, version, author, changes) SELECT * FROM unnest($1::bigint[], $2::int[], $3::text[], $4::jsonb[])`,
        [versions.map((v) => v.id), versions.map((v) => v.version), versions.map(() => author),
          versions.map((v) => { const m = before.get(Number(v.id))!; return JSON.stringify([{ position: { before: m.position, after: m.next } }]) })])
      await c.query('INSERT INTO outbox (product_id) SELECT unnest($1::bigint[])', [moved.map((r) => r.id)])
    }
    return order.map((r) => r.code)
  })
}

// ---- Interne ----

type Row = {
  id: number; code: string; document_type_id: number; category_id: number | null; version: number; updated_at: Date
  parent_id: number | null; parent_code: string | null; position: number; active: boolean
  /** Nœud qui décide des droits : celui du produit, ou celui du parent pour une variante. */
  access_category: number | null
}
const SELECT = `SELECT p.id, p.code, p.document_type_id, p.category_id, p.version, p.updated_at, p.parent_id, pp.code AS parent_code,
  p.position, p.active, coalesce(p.category_id, pp.category_id) AS access_category
  FROM product p LEFT JOIN product pp ON pp.id = p.parent_id`

/** Verrouille le produit et vérifie que le profil peut le modifier. */
async function lock(c: pg.ClientBase, model: Model, by: 'id' | 'code', key: number | string, access?: Access): Promise<Row> {
  const { rows: [p] } = await c.query<Row>(`${SELECT} WHERE p.${by} = $1 FOR UPDATE OF p`, [key])
  const label = by === 'id' ? `${key}` : `« ${key} »`
  // Invisible pour le profil : même réponse qu'un produit absent.
  if (!p || (access && !access.all && !canEdit(model, access, p.access_category))) throw new NotFoundError(`produit ${label} introuvable`)
  return p
}

/** Verrouille le produit qui reçoit une variante : un produit (pas une variante) dont le type en accepte. */
async function lockParent(c: pg.ClientBase, model: Model, code: string, access?: Access): Promise<Row> {
  const parent = await lock(c, model, 'code', code, access)
  if (parent.parent_id !== null) throw new InvalidError(`« ${code} » est une variante : une variante n'a pas de variantes`)
  assertCanEdit(model, access, parent.access_category)
  return parent
}

/** Type de variante accepté par le type du parent ; un type donné doit être celui-là. */
function variantTypeFor(model: Model, parent: Row, given?: string): number {
  const parentType = model.types.get(parent.document_type_id)!
  if (parentType.variantTypeId === null) throw new InvalidError(`le type « ${parentType.code} » n'accepte pas de variantes`)
  const expected = model.types.get(parentType.variantTypeId)!
  if (given !== undefined && given !== expected.code) {
    throw new InvalidError(`le type « ${parentType.code} » accepte des variantes « ${expected.code} », pas « ${given} »`)
  }
  return expected.id
}

async function nextPosition(c: pg.ClientBase, parentId: number): Promise<number> {
  return (await c.query<{ n: number }>('SELECT coalesce(max(position), 0) + 1 AS n FROM product WHERE parent_id = $1', [parentId])).rows[0]!.n
}

type SaveOptions = { changes: Change[]; category?: string | null; links?: LinksInput; parent?: string; active?: boolean }

async function save(c: pg.ClientBase, model: Model, p: Row, o: SaveOptions, author: string, access?: Access) {
  const variant = p.parent_id !== null
  if (variant && o.category != null) throw new InvalidError('une variante n\'est pas rangée dans l\'arborescence : elle suit son produit')
  if (!variant && (o.parent !== undefined || o.active !== undefined)) throw new InvalidError('« parent » et « active » sont réservés aux variantes')
  const target = variant || o.category === undefined ? p.category_id : categoryId(model, o.category)
  assertCanEdit(model, access, p.access_category)
  // Une variante n'a pas de nœud : ses droits sont ceux de son produit, vérifiés ci-dessus.
  if (!variant) assertCanEdit(model, access, target)
  // Rattachement à un autre produit : même type de variante exigé, dernière position.
  let parent = { id: p.parent_id, position: p.position }
  if (variant && o.parent !== undefined && o.parent !== p.parent_code) {
    const next = await lockParent(c, model, o.parent, access)
    if (variantTypeFor(model, next) !== p.document_type_id) throw new InvalidError(`« ${o.parent} » n'accepte pas les variantes « ${model.types.get(p.document_type_id)!.code} »`)
    parent = { id: next.id, position: await nextPosition(c, next.id) }
  }
  const active = o.active ?? p.active
  // Feuille uniquement et 1 000 produits au plus : vérifié par la base.
  const { rows: [r] } = await c.query<{ version: number }>(
    `UPDATE product SET category_id = $2, parent_id = $3, position = $4, active = $5, version = version + 1, updated_at = now()
     WHERE id = $1 RETURNING version`, [p.id, target, parent.id, parent.position, active])
  const history: object[] = await writeValues(c, model, VALUES.product, p.id, p.document_type_id, o.changes)
  if (target !== p.category_id) {
    history.push({ category: { before: categoryPath(model, p.category_id), after: categoryPath(model, target) } })
    // Les variantes suivent les droits de leur produit : l'index porte son nœud, elles sont réindexées.
    await c.query('INSERT INTO outbox (product_id) SELECT id FROM product WHERE parent_id = $1', [p.id])
  }
  if (parent.id !== p.parent_id) history.push({ parent: { before: p.parent_code, after: o.parent } })
  if (active !== p.active) history.push({ active: { before: p.active, after: active } })
  if (o.links) history.push(...await writeLinks(c, model, LINKS.product, { id: p.id, typeId: p.document_type_id, productCode: p.code }, o.links, access))
  await c.query('INSERT INTO change_log (product_id, version, author, changes) VALUES ($1, $2, $3, $4)',
    [p.id, r!.version, author, JSON.stringify(history)])
  await c.query('INSERT INTO outbox (product_id) VALUES ($1)', [p.id])
  return r!.version
}

/** Supprime un produit et ses variantes, ou une variante seule. */
async function remove(c: pg.ClientBase, p: Row, author: string) {
  const { rows } = await c.query<{ id: number }>('SELECT id FROM product WHERE parent_id = $1 ORDER BY id FOR UPDATE', [p.id])
  const ids = [p.id, ...rows.map((r) => Number(r.id))]
  // Les fiches qui liaient ce produit ou ses variantes perdent le lien : nouvelle version, historique, réindexation.
  const what = p.parent_id === null ? `produit « ${p.code} » supprimé` : `variante « ${p.code} » supprimée`
  await unlinkTargets(c, 'target_product_id', ids, author, rows.length ? `${what} avec ses ${rows.length} variante(s)` : what)
  // Les variantes partent avec leur produit (clé étrangère en cascade).
  await c.query('DELETE FROM product WHERE id = $1', [p.id])
  await c.query('INSERT INTO outbox (product_id) SELECT unnest($1::bigint[])', [ids])
}

function categoryId(model: Model, code: string | null): number | null {
  if (code === null) return null
  const x = model.byCode.categories.get(code)
  if (!x) throw new InvalidError(`nœud « ${code} » introuvable`)
  return x.id
}

/** Codes -> modifications par identifiant. */
export function toChanges(model: Model, input: ValuesInput): Change[] {
  const attribute = (code: string) => {
    const a = model.byCode.attributes.get(code)
    if (!a) throw new InvalidError(`attribut « ${code} » inconnu`)
    return a
  }
  const changes: Change[] = Object.entries(input.values ?? {}).map(([code, value]) => ({ attributeId: attribute(code).id, value }))
  for (const [locale, values] of Object.entries(input.translations ?? {})) {
    const l = model.byCode.locales.get(locale)
    if (!l) throw new InvalidError(`langue « ${locale} » inconnue`)
    for (const [code, value] of Object.entries(values)) changes.push({ attributeId: attribute(code).id, localeId: l.id, value })
  }
  return changes
}

/** Fiches de plusieurs produits ou variantes, lues en quelques requêtes. */
async function views(c: pg.ClientBase, model: Model, list: Row[]): Promise<ProductView[]> {
  const ids = list.map((p) => p.id)
  const { rows: all } = await c.query<{ product_id: number; locale_id: number; values: Record<string, Value> }>(
    'SELECT product_id, locale_id, values FROM product_values WHERE product_id = ANY($1::bigint[])', [ids])
  const { rows: links } = await c.query<{ product_id: number; link_type_id: number; code: string }>(
    `SELECT l.product_id, l.link_type_id, coalesce(t.code, a.code) AS code FROM product_link l
     LEFT JOIN product t ON t.id = l.target_product_id LEFT JOIN asset a ON a.id = l.target_asset_id
     WHERE l.product_id = ANY($1::bigint[]) ORDER BY l.product_id, l.link_type_id, l.position`, [ids])
  const { rows: counts } = await c.query<{ parent_id: number; n: number }>(
    'SELECT parent_id, count(*)::int AS n FROM product WHERE parent_id = ANY($1::bigint[]) GROUP BY 1', [ids])
  const variants = new Map(counts.map((x) => [Number(x.parent_id), x.n]))
  return list.map((p) => view(model, p, all.filter((r) => Number(r.product_id) === Number(p.id)),
    links.filter((l) => Number(l.product_id) === Number(p.id)), variants.get(Number(p.id)) ?? 0))
}

function view(model: Model, p: Row, rows: { locale_id: number; values: Record<string, Value> }[], linkRows: { link_type_id: number; code: string }[], variants: number): ProductView {
  const { values, translations } = toCodes(model, rows, model.typeAttributes.get(p.document_type_id))
  const { links, counts } = groupLinks(model, linkRows)
  const completeness = Object.fromEntries(Object.entries(completenessOf(model, p.document_type_id, new Map(rows.map((r) => [r.locale_id, r.values])), counts))
    .map(([code, perLocale]) => [code, Object.fromEntries(Object.entries(perLocale).map(([locale, { ratio, missing, missingLinks }]) =>
      [locale, {
        percent: Math.floor(ratio * 100), missing: missing.map((id) => model.attributes.get(id)!.code),
        missingLinks: missingLinks.map((x) => ({ type: model.linkTypes.get(x.linkTypeId)!.code, have: x.have, need: x.need }))
      }]))]))
  return {
    code: p.code, type: model.types.get(p.document_type_id)!.code,
    category: p.category_id === null ? null : model.categories.get(p.category_id)!.code,
    categoryPath: categoryPath(model, p.category_id), version: p.version, updatedAt: p.updated_at.toISOString(),
    parent: p.parent_code, position: p.parent_id === null ? null : p.position, active: p.active, variants,
    values, translations, links, completeness
  }
}

/**
 * Lignes de valeurs par langue -> valeurs et traductions par code. `allowed` écarte les valeurs d'un attribut
 * retiré du type, encore en base le temps de leur effacement (src/purge.ts).
 */
export function toCodes(model: Model, rows: { locale_id: number; values: Record<string, Value> }[], allowed?: Set<number>) {
  const named = (record: Record<string, Value>) =>
    Object.fromEntries(Object.entries(record).flatMap(([id, v]) => {
      const a = model.attributes.get(Number(id))
      return a && (!allowed || allowed.has(a.id)) ? [[a.code, v]] : []
    }))
  const values: Record<string, Value> = {}
  const translations: Record<string, Record<string, Value>> = {}
  for (const r of rows) {
    if (r.locale_id === NO_LOCALE) Object.assign(values, named(r.values))
    else {
      const l = model.locales.get(r.locale_id)
      const v = named(r.values)
      if (l && Object.keys(v).length) translations[l.code] = v
    }
  }
  return { values, translations }
}

// Les produits et les nœuds rangent leurs valeurs de la même façon : une ligne par langue, clés = identifiants d'attribut.
export const VALUES = {
  product: { table: 'product_values', owner: 'product_id' },
  category: { table: 'category_values', owner: 'category_id' },
  asset: { table: 'asset_values', owner: 'asset_id' }
} as const
type Store = (typeof VALUES)[keyof typeof VALUES]

export async function writeValues(c: pg.ClientBase, model: Model, store: Store, ownerId: number, typeId: number, changes: Change[]) {
  if (!changes.length) return []
  const allowed = model.typeAttributes.get(typeId) ?? new Set<number>()
  const history: object[] = []
  for (const { attributeId, localeId = NO_LOCALE, value: given } of changes) {
    // Une liste vide (choix multiple) efface la valeur, comme null.
    const value = Array.isArray(given) && given.length === 0 ? null : given
    const a = model.attributes.get(attributeId)
    if (!a || !allowed.has(attributeId)) throw new InvalidError(`attribut ${a ? `« ${a.code} »` : attributeId} absent de ce type de document`)
    if (a.localizable !== (localeId !== NO_LOCALE)) {
      throw new InvalidError(`attribut « ${a.code} » : ${a.localizable ? 'à écrire dans translations' : 'non traduisible, à écrire dans values'}`)
    }
    if (localeId !== NO_LOCALE && !model.locales.has(localeId)) throw new InvalidError(`langue ${localeId} inconnue`)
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
