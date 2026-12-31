// Arborescence interne : lecture et écriture des nœuds. Les règles (feuilles, plafond, boucles) sont en base.
import type pg from 'pg'
import { withTenant, type Tenant } from './db.ts'
import { InvalidError, NotFoundError } from './errors.ts'
import { categoryPath, loadModel, type Model, type Value } from './model.ts'
import { groupLinks, LINKS, readLinks, writeLinks, type LinksInput } from './links.ts'
import { toChanges, toCodes, VALUES, writeValues, type Change, type ValuesInput } from './products.ts'

export type CategoryInput = {
  code: string; parent?: string | null; position?: number; active?: boolean
  labels?: Record<string, string>; type?: string | null
}
export type CategoryPatch = Omit<Partial<CategoryInput>, 'code'> & ValuesInput & { links?: LinksInput }
export type CategoryView = {
  code: string; parent: string | null; path: string; position: number; active: boolean
  labels: Record<string, string>; type: string | null
  values?: Record<string, Value>; translations?: Record<string, Record<string, Value>>
  /** Codes liés, par type de lien du type du nœud. */
  links?: Record<string, string[]>
}

type Row = { id: number; parent_id: number | null; code: string; position: number; active: boolean; labels: Record<string, string>; document_type_id: number | null }
const COLUMNS = 'id, parent_id, code, position, active, labels, document_type_id'

function summary(model: Model, r: Row): CategoryView {
  return {
    code: r.code, parent: r.parent_id === null ? null : model.categories.get(r.parent_id)!.code, path: categoryPath(model, r.id)!,
    position: r.position, active: r.active, labels: r.labels,
    type: r.document_type_id === null ? null : model.types.get(r.document_type_id)!.code
  }
}

/** Tous les nœuds, dans l'ordre de l'arbre (chemin), parents avant enfants. */
export async function listCategories(t: Tenant): Promise<CategoryView[]> {
  return withTenant(t, async (c) => {
    const model = await loadModel(c)
    const { rows } = await c.query<Row>(`SELECT ${COLUMNS} FROM category`)
    return rows.map((r) => summary(model, r)).sort((a, b) => a.path.localeCompare(b.path))
  })
}

export async function getCategory(t: Tenant, code: string): Promise<CategoryView> {
  return withTenant(t, async (c) => {
    const model = await loadModel(c)
    const r = await find(c, code)
    const { rows } = await c.query<{ locale_id: number; values: Record<string, Value> }>(
      'SELECT locale_id, values FROM category_values WHERE category_id = $1', [r.id])
    const { links } = groupLinks(model, await readLinks(c, LINKS.category, r.id))
    return { ...summary(model, r), ...toCodes(model, rows, model.typeAttributes.get(r.document_type_id ?? -1)), links }
  })
}

export async function createCategory(t: Tenant, input: CategoryInput): Promise<CategoryView> {
  return withTenant(t, async (c) => {
    const model = await loadModel(c)
    const { rows: [r] } = await c.query<Row>(
      `INSERT INTO category (parent_id, code, position, active, labels, document_type_id) VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${COLUMNS}`,
      [parentId(model, input.parent ?? null), input.code, input.position ?? 0, input.active ?? true, input.labels ?? {}, typeId(model, input.type ?? null)])
    // Le modèle est partagé (cache) : on le relit, il inclut maintenant le nouveau nœud.
    return summary(await loadModel(c), r!)
  })
}

/** Déplacer un nœud (parent) remet les produits de sa branche à l'indexation : c'est fait en base. */
export async function patchCategory(t: Tenant, code: string, patch: CategoryPatch): Promise<CategoryView> {
  await withTenant(t, async (c) => {
    const model = await loadModel(c)
    const r = await find(c, code, true)
    const next = {
      parent_id: patch.parent === undefined ? r.parent_id : parentId(model, patch.parent),
      position: patch.position ?? r.position, active: patch.active ?? r.active, labels: patch.labels ?? r.labels,
      document_type_id: patch.type === undefined ? r.document_type_id : typeId(model, patch.type)
    }
    await c.query('UPDATE category SET parent_id = $2, position = $3, active = $4, labels = $5, document_type_id = $6 WHERE id = $1',
      [r.id, next.parent_id, next.position, next.active, next.labels, next.document_type_id])
    // Un nœud qui change de type perd les liens des types de lien de l'ancien type.
    if (next.document_type_id !== r.document_type_id) {
      await c.query('DELETE FROM category_link l USING link_type t WHERE l.link_type_id = t.id AND l.category_id = $1 AND t.document_type_id IS DISTINCT FROM $2',
        [r.id, next.document_type_id])
    }
    const changes = toChanges(model, patch)
    if (changes.length) await writeCategoryValues(c, model, r.id, next.document_type_id, changes)
    if (patch.links) await writeLinks(c, model, LINKS.category, { id: r.id, typeId: next.document_type_id }, patch.links)
  })
  return getCategory(t, code)
}

/** Refusé par la base (clés étrangères) si le nœud a des enfants ou des produits. */
export async function deleteCategory(t: Tenant, code: string): Promise<void> {
  await withTenant(t, async (c) => {
    const r = await find(c, code)
    await c.query('DELETE FROM category WHERE id = $1', [r.id])
  })
}

/** Valeurs des attributs propres à un nœud, selon le type de catégorie qui lui est attribué. */
export async function updateCategory(t: Tenant, categoryId: number, changes: Change[]): Promise<void> {
  await withTenant(t, async (c) => {
    const model = await loadModel(c)
    const { rows: [x] } = await c.query<{ document_type_id: number | null }>(
      'SELECT document_type_id FROM category WHERE id = $1 FOR UPDATE', [categoryId])
    if (!x) throw new NotFoundError(`nœud ${categoryId} introuvable`)
    await writeCategoryValues(c, model, categoryId, x.document_type_id, changes)
  })
}

async function writeCategoryValues(c: pg.ClientBase, model: Model, id: number, typeId: number | null, changes: Change[]) {
  if (typeId === null) throw new InvalidError('nœud sans type : aucun attribut possible')
  await writeValues(c, model, VALUES.category, id, typeId, changes)
}

async function find(c: pg.ClientBase, code: string, lock = false): Promise<Row> {
  const { rows: [r] } = await c.query<Row>(`SELECT ${COLUMNS} FROM category WHERE code = $1${lock ? ' FOR UPDATE' : ''}`, [code])
  if (!r) throw new NotFoundError(`nœud « ${code} » introuvable`)
  return r
}

function parentId(model: Model, code: string | null): number | null {
  if (code === null) return null
  const x = model.byCode.categories.get(code)
  if (!x) throw new InvalidError(`nœud parent « ${code} » introuvable`)
  return x.id
}

function typeId(model: Model, code: string | null): number | null {
  if (code === null) return null
  const x = model.byCode.types.get(code)
  if (!x || x.kind !== 'category') throw new InvalidError(`type de nœud « ${code} » inconnu`)
  return x.id
}
