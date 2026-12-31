import type pg from 'pg'
import { assertCanEdit, canEdit, type Access } from './access.ts'
import { withTenant, type Tenant } from './db.ts'
import { ConflictError, InvalidError, NotFoundError } from './errors.ts'
import { unlinkTargets } from './media.ts'
import { assertValue, categoryPath, completenessOf, loadModel, NO_LOCALE, type Model, type Value } from './model.ts'

export type Change = { attributeId: number; localeId?: number; value: Value | null }

/** Valeurs écrites avec des codes, comme dans l'API. `null` efface une valeur. */
export type ValuesInput = {
  values?: Record<string, Value | null>
  translations?: Record<string, Record<string, Value | null>>
}
/** Liens par type de lien : codes des produits ou des médias liés, dans l'ordre. Une liste remplace celle du type. */
export type LinksInput = Record<string, string[]>
export type ProductInput = ValuesInput & { code: string; type: string; category?: string | null; links?: LinksInput }
export type ProductPatch = ValuesInput & { category?: string | null; links?: LinksInput; /** Version lue : refus si quelqu'un a écrit depuis. */ version?: number }
export type ProductView = {
  code: string; type: string; category: string | null; categoryPath: string | null; version: number; updatedAt: string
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
    const { rows: [p] } = await c.query<Row>('SELECT id, document_type_id, category_id, version, updated_at FROM product WHERE code = $1', [code])
    if (!p || (access && !canEdit(model, access, p.category_id))) throw new NotFoundError(`produit « ${code} » introuvable`)
    return view(c, model, code, p)
  })
}

export async function createProduct(t: Tenant, input: ProductInput, author: string, access?: Access): Promise<ProductView> {
  return withTenant(t, async (c) => {
    const model = await loadModel(c)
    const type = model.byCode.types.get(input.type)
    if (!type || type.kind !== 'product') throw new InvalidError(`type de produit « ${input.type} » inconnu`)
    const category = categoryId(model, input.category ?? null)
    assertCanEdit(model, access, category)
    const { rows: [p] } = await c.query<Row>(
      `INSERT INTO product (document_type_id, code, category_id) VALUES ($1, $2, $3)
       ON CONFLICT (code) DO NOTHING RETURNING id, document_type_id, category_id, version, updated_at`, [type.id, input.code, category])
    if (!p) throw new ConflictError(`le produit « ${input.code} » existe déjà`)
    const history = await writeValues(c, model, VALUES.product, p.id, type.id, toChanges(model, input))
    if (input.links) history.push(...await writeLinks(c, model, p, input.links, access))
    await c.query('INSERT INTO change_log (product_id, version, author, changes) VALUES ($1, $2, $3, $4)',
      [p.id, p.version, author, JSON.stringify([{ created: { type: type.code, category: categoryPath(model, category) } }, ...history])])
    await c.query('INSERT INTO outbox (product_id) VALUES ($1)', [p.id])
    return view(c, model, input.code, p)
  })
}

export async function patchProduct(t: Tenant, code: string, patch: ProductPatch, author: string, access?: Access): Promise<ProductView> {
  return withTenant(t, async (c) => {
    const model = await loadModel(c)
    const p = await lock(c, model, 'code', code, access)
    if (patch.version !== undefined && patch.version !== p.version) {
      throw new ConflictError(`produit « ${code} » modifié entre-temps : version ${p.version}, ${patch.version} attendue`)
    }
    await save(c, model, p, { changes: toChanges(model, patch), category: patch.category, links: patch.links }, author, access)
    const { rows: [fresh] } = await c.query<Row>('SELECT id, document_type_id, category_id, version, updated_at FROM product WHERE id = $1', [p.id])
    return view(c, model, code, fresh!)
  })
}

export async function deleteProductByCode(t: Tenant, code: string, access?: Access, author = 'système'): Promise<void> {
  await withTenant(t, async (c) => {
    const model = await loadModel(c)
    await remove(c, await lock(c, model, 'code', code, access), author)
  })
}

// ---- Interne ----

type Row = { id: number; document_type_id: number; category_id: number | null; version: number; updated_at: Date }

/** Verrouille le produit et vérifie que le profil peut le modifier. */
async function lock(c: pg.ClientBase, model: Model, by: 'id' | 'code', key: number | string, access?: Access): Promise<Row> {
  const { rows: [p] } = await c.query<Row>(
    `SELECT id, document_type_id, category_id, version, updated_at FROM product WHERE ${by} = $1 FOR UPDATE`, [key])
  const label = by === 'id' ? `${key}` : `« ${key} »`
  // Invisible pour le profil : même réponse qu'un produit absent.
  if (!p || (access && !access.all && !canEdit(model, access, p.category_id))) throw new NotFoundError(`produit ${label} introuvable`)
  return p
}

async function save(c: pg.ClientBase, model: Model, p: Row, o: { changes: Change[]; category?: string | null; links?: LinksInput }, author: string, access?: Access) {
  const target = o.category === undefined ? p.category_id : categoryId(model, o.category)
  assertCanEdit(model, access, p.category_id)
  assertCanEdit(model, access, target)
  // Feuille uniquement et 1 000 produits au plus : vérifié par la base.
  const { rows: [r] } = await c.query<{ version: number }>(
    'UPDATE product SET category_id = $2, version = version + 1, updated_at = now() WHERE id = $1 RETURNING version', [p.id, target])
  const history: object[] = await writeValues(c, model, VALUES.product, p.id, p.document_type_id, o.changes)
  if (target !== p.category_id) history.push({ category: { before: categoryPath(model, p.category_id), after: categoryPath(model, target) } })
  if (o.links) history.push(...await writeLinks(c, model, p, o.links, access))
  await c.query('INSERT INTO change_log (product_id, version, author, changes) VALUES ($1, $2, $3, $4)',
    [p.id, r!.version, author, JSON.stringify(history)])
  await c.query('INSERT INTO outbox (product_id) VALUES ($1)', [p.id])
  return r!.version
}

async function remove(c: pg.ClientBase, p: Row, author: string) {
  // Les fiches qui liaient ce produit perdent le lien : nouvelle version, historique, réindexation.
  const { rows: [me] } = await c.query<{ code: string }>('SELECT code FROM product WHERE id = $1', [p.id])
  await unlinkTargets(c, 'target_product_id', [p.id], author, `produit « ${me!.code} » supprimé`)
  await c.query('DELETE FROM product WHERE id = $1', [p.id])
  await c.query('INSERT INTO outbox (product_id) VALUES ($1)', [p.id])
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

async function view(c: pg.ClientBase, model: Model, code: string, p: Row): Promise<ProductView> {
  const { rows } = await c.query<{ locale_id: number; values: Record<string, Value> }>(
    'SELECT locale_id, values FROM product_values WHERE product_id = $1', [p.id])
  const { values, translations } = toCodes(model, rows, model.typeAttributes.get(p.document_type_id))
  const linked = await readLinks(c, p.id)
  const links: Record<string, string[]> = {}
  const counts = new Map<number, number>()
  for (const l of linked) {
    const type = model.linkTypes.get(l.link_type_id)
    if (!type) continue
    ;(links[type.code] ??= []).push(l.code)
    counts.set(l.link_type_id, (counts.get(l.link_type_id) ?? 0) + 1)
  }
  const completeness = Object.fromEntries(Object.entries(completenessOf(model, p.document_type_id, new Map(rows.map((r) => [r.locale_id, r.values])), counts))
    .map(([code, perLocale]) => [code, Object.fromEntries(Object.entries(perLocale).map(([locale, { ratio, missing, missingLinks }]) =>
      [locale, {
        percent: Math.floor(ratio * 100), missing: missing.map((id) => model.attributes.get(id)!.code),
        missingLinks: missingLinks.map((x) => ({ type: model.linkTypes.get(x.linkTypeId)!.code, have: x.have, need: x.need }))
      }]))]))
  return {
    code, type: model.types.get(p.document_type_id)!.code,
    category: p.category_id === null ? null : model.categories.get(p.category_id)!.code,
    categoryPath: categoryPath(model, p.category_id), version: p.version, updatedAt: p.updated_at.toISOString(), values, translations, links, completeness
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

// ---- Liens ----

type LinkRow = { link_type_id: number; code: string }

async function readLinks(c: pg.ClientBase, productId: number): Promise<LinkRow[]> {
  return (await c.query<LinkRow>(
    `SELECT pl.link_type_id, coalesce(p.code, a.code) AS code FROM product_link pl
     LEFT JOIN product p ON p.id = pl.target_product_id LEFT JOIN asset a ON a.id = pl.target_asset_id
     WHERE pl.product_id = $1 ORDER BY pl.link_type_id, pl.position`, [productId])).rows
}

/**
 * Remplace les liens des types donnés (les autres types ne changent pas). Les cibles doivent exister :
 * un produit hors des branches du profil est introuvable pour lui, comme ailleurs.
 */
async function writeLinks(c: pg.ClientBase, model: Model, p: Row, input: LinksInput, access?: Access): Promise<object[]> {
  const history: object[] = []
  const before = await readLinks(c, p.id)
  for (const [code, targets] of Object.entries(input)) {
    const type = model.typeLinks.get(p.document_type_id)?.find((l) => l.code === code)
    if (!type) throw new InvalidError(`type de lien « ${code} » absent de ce type de document`)
    if (new Set(targets).size !== targets.length) throw new InvalidError(`liens « ${code} » : une cible apparaît deux fois`)
    if (type.maxItems !== null && targets.length > type.maxItems) throw new InvalidError(`liens « ${code} » : ${type.maxItems} au plus`)
    let ids: number[]
    if (type.target === 'asset') {
      const { rows } = await c.query<{ id: number; code: string }>('SELECT id, code FROM asset WHERE code = ANY($1)', [targets])
      const byCode = new Map(rows.map((r) => [r.code, r.id]))
      const unknown = targets.filter((x) => !byCode.has(x))
      if (unknown.length) throw new InvalidError(`liens « ${code} » : média(s) introuvable(s) ${unknown.join(', ')}`)
      ids = targets.map((x) => byCode.get(x)!)
    } else {
      const { rows } = await c.query<{ id: number; code: string; document_type_id: number; category_id: number | null }>(
        'SELECT id, code, document_type_id, category_id FROM product WHERE code = ANY($1)', [targets])
      const byCode = new Map(rows.filter((r) => !access || access.all || canEdit(model, access, r.category_id)).map((r) => [r.code, r]))
      const unknown = targets.filter((x) => !byCode.has(x))
      if (unknown.length) throw new InvalidError(`liens « ${code} » : produit(s) introuvable(s) ${unknown.join(', ')}`)
      if (targets.includes(String((await c.query<{ code: string }>('SELECT code FROM product WHERE id = $1', [p.id])).rows[0]!.code))) {
        throw new InvalidError(`liens « ${code} » : un produit ne se lie pas à lui-même`)
      }
      if (type.targetTypeId !== null) {
        const wrong = targets.filter((x) => byCode.get(x)!.document_type_id !== type.targetTypeId)
        if (wrong.length) throw new InvalidError(`liens « ${code} » : ${wrong.join(', ')} n'est pas un produit « ${model.types.get(type.targetTypeId)!.code} »`)
      }
      ids = targets.map((x) => byCode.get(x)!.id)
    }
    const previous = before.filter((l) => l.link_type_id === type.id).map((l) => l.code)
    if (previous.join('\u0000') === targets.join('\u0000')) continue
    const column = type.target === 'asset' ? 'target_asset_id' : 'target_product_id'
    await c.query('DELETE FROM product_link WHERE product_id = $1 AND link_type_id = $2', [p.id, type.id])
    await c.query(`INSERT INTO product_link (product_id, link_type_id, ${column}, position) SELECT $1, $2, t, o FROM unnest($3::bigint[]) WITH ORDINALITY u(t, o)`,
      [p.id, type.id, ids])
    history.push({ links: { type: code, before: previous, after: targets } })
  }
  return history
}

// Les produits et les nœuds rangent leurs valeurs de la même façon : une ligne par langue, clés = identifiants d'attribut.
export const VALUES = {
  product: { table: 'product_values', owner: 'product_id' },
  category: { table: 'category_values', owner: 'category_id' }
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
