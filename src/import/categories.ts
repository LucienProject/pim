// Import de l'arborescence interne : création ou mise à jour des nœuds par code.
// Le fichier est lu en entier puis trié pour traiter chaque parent avant ses enfants, quel que soit l'ordre des lignes.
import type pg from 'pg'
import { InvalidError } from '../errors.ts'
import { NO_LOCALE, type Attribute, type Model } from '../model.ts'
import { VALUES, writeValues, type Change } from '../products.ts'
import { isEmpty, loadOptionLabels, parseCell, parseLinks, type Mapping, type OptionLabels, type Options } from './mapping.ts'
import { LINKS, writeLinks, type LinksInput } from '../links.ts'
import type { Outcome, RowError } from './products.ts'
import type { Row } from './read.ts'

/** Au-delà, ce n'est plus une arborescence de rangement mais une erreur de fichier. */
export const MAX_CATEGORY_ROWS = 50_000

type Column = { index: number; name: string }
type Node = {
  line: number; code: string
  /** undefined = colonne absente ou vide ignorée ; null = racine. */
  parent?: string | null; position?: number; active?: boolean; type?: string | null
  labels: Record<string, string | null>; changes: Change[]
  /** Liens par type de lien ; une liste vide (cellule vide, option « effacer ») retire les liens du type. */
  links: LinksInput
}
type Existing = { id: number; code: string; parent_id: number | null; position: number; active: boolean; labels: Record<string, string>; document_type_id: number | null }

export async function importCategories(
  c: pg.ClientBase, model: Model, header: string[], mapping: Mapping, options: Options, rows: AsyncIterable<Row>
): Promise<{ outcomes: Outcome[]; errors: RowError[]; rows: number }> {
  const columns = compile(model, header, mapping)
  columns.optionLabels = await loadOptionLabels(c, columns.values.map((v) => v.attribute))
  const errors: RowError[] = []
  const nodes: Node[] = []
  let count = 0
  for await (const row of rows) {
    if (++count > MAX_CATEGORY_ROWS) throw new InvalidError(`plus de ${MAX_CATEGORY_ROWS} lignes : fichier refusé`)
    const r = parse(columns, options, row)
    if ('errors' in r) errors.push(...r.errors)
    else nodes.push(r.node)
  }

  const ordered = order(nodes, errors)
  const { rows: stored } = await c.query<Existing>('SELECT id, code, parent_id, position, active, labels, document_type_id FROM category')
  const existing = new Map(stored.map((x) => [x.code, x]))
  const ids = new Map(stored.map((x) => [x.code, x.id]))
  const outcomes: Outcome[] = []
  // Un point de sauvegarde par ligne : une ligne refusée par la base n'annule pas les autres.
  for (const n of ordered) {
    await c.query('SAVEPOINT node')
    try {
      outcomes.push(await save(c, model, n, existing.get(n.code), ids, options))
      await c.query('RELEASE SAVEPOINT node')
    } catch (e) {
      await c.query('ROLLBACK TO SAVEPOINT node')
      errors.push({ line: n.line, code: n.code, message: (e as Error).message })
    }
  }
  return { outcomes, errors, rows: count }
}

type Columns = {
  code: Column; parent?: Column; position?: Column; active?: Column; type?: Column
  labels: (Column & { locale: string })[]; values: (Column & { attribute: Attribute; localeId: number })[]
  /** Colonnes de liens : « link[visuels] ». */
  links: (Column & { link: string })[]
  /** Libellés des valeurs de liste, pour lire « Rouge » comme red. */
  optionLabels?: OptionLabels
}

function compile(model: Model, header: string[], mapping: Mapping): Columns {
  const cols: Columns = { code: undefined!, labels: [], values: [], links: [] }
  for (const [name, target] of Object.entries(mapping)) {
    const index = header.indexOf(name)
    if ('link' in target) cols.links.push({ index, name, link: target.link })
    else if ('attribute' in target) {
      cols.values.push({ index, name, attribute: model.byCode.attributes.get(target.attribute)!, localeId: target.locale ? model.byCode.locales.get(target.locale)!.id : NO_LOCALE })
    } else if (target.field === 'label') cols.labels.push({ index, name, locale: target.locale })
    else if (target.field === 'code' || target.field === 'parent' || target.field === 'position' || target.field === 'active' || target.field === 'type') {
      cols[target.field] = { index, name }
    }
  }
  return cols
}

const CODE = /^[A-Za-z0-9_-]{1,150}$/

function parse(cols: Columns, o: Options, row: Row): { node: Node } | { errors: RowError[] } {
  const errors: RowError[] = []
  const text = (col?: Column) => (col ? String(row.cells[col.index] ?? '').trim() : '')
  const empty = (col?: Column) => !col || isEmpty(row.cells[col.index] ?? null)
  const erase = o.emptyValues === 'erase'
  const code = text(cols.code)
  const fail = (column: string | undefined, message: string) => errors.push({ line: row.line, column, code: code || undefined, message })
  if (!CODE.test(code)) fail(cols.code.name, code ? `code « ${code} » invalide (lettres, chiffres, _ et -)` : 'code manquant')
  const node: Node = { line: row.line, code, labels: {}, changes: [], links: {} }

  // Colonne « parent » vide = racine : c'est la seule façon d'en désigner une.
  if (cols.parent) node.parent = empty(cols.parent) ? null : text(cols.parent)
  if (!empty(cols.position)) {
    const n = Number(text(cols.position))
    if (Number.isInteger(n)) node.position = n
    else fail(cols.position!.name, `position entière attendue : « ${text(cols.position)} »`)
  }
  if (!empty(cols.active)) {
    const v = row.cells[cols.active!.index]
    const s = String(v).trim().toLowerCase()
    if (typeof v === 'boolean') node.active = v
    else if (['true', '1', 'oui', 'yes', 'vrai'].includes(s)) node.active = true
    else if (['false', '0', 'non', 'no', 'faux'].includes(s)) node.active = false
    else fail(cols.active!.name, `oui/non attendu : « ${v} »`)
  }
  if (cols.type) node.type = empty(cols.type) ? (erase ? null : undefined) : text(cols.type)
  for (const l of cols.labels) {
    if (!empty(l)) node.labels[l.locale] = text(l)
    else if (erase) node.labels[l.locale] = null
  }
  for (const v of cols.values) {
    const cell = row.cells[v.index] ?? null
    if (isEmpty(cell)) {
      if (erase) node.changes.push({ attributeId: v.attribute.id, localeId: v.localeId, value: null })
      continue
    }
    try {
      node.changes.push({ attributeId: v.attribute.id, localeId: v.localeId, value: parseCell(v.attribute, cell, o, cols.optionLabels) })
    } catch (e) {
      fail(v.name, (e as Error).message)
    }
  }
  for (const l of cols.links) {
    const cell = row.cells[l.index] ?? null
    if (isEmpty(cell)) { if (erase) node.links[l.link] = []; continue }
    try { node.links[l.link] = parseLinks(cell) } catch (e) { fail(l.name, (e as Error).message) }
  }
  return errors.length ? { errors } : { node }
}

/** Parents avant enfants. Les doublons, les boucles et les enfants d'une ligne en erreur sont signalés. */
function order(nodes: Node[], errors: RowError[]): Node[] {
  const byCode = new Map<string, Node>()
  for (const n of nodes) {
    const previous = byCode.get(n.code)
    if (previous) errors.push({ line: n.line, code: n.code, message: `code en double (déjà ligne ${previous.line})` })
    else byCode.set(n.code, n)
  }
  const failed = new Set(errors.map((e) => e.code).filter(Boolean))
  const state = new Map<string, 'visiting' | 'done' | 'failed'>()
  const out: Node[] = []
  const visit = (n: Node): boolean => {
    const s = state.get(n.code)
    if (s === 'done') return true
    if (s === 'failed') return false
    if (s === 'visiting') {
      errors.push({ line: n.line, code: n.code, message: 'boucle entre les parents du fichier' })
      state.set(n.code, 'failed')
      return false
    }
    state.set(n.code, 'visiting')
    const parent = n.parent ? byCode.get(n.parent) : undefined
    const parentOk = !parent || visit(parent)
    if (!parentOk || (n.parent && failed.has(n.parent) && !parent)) {
      if (state.get(n.code) !== 'failed') errors.push({ line: n.line, code: n.code, message: `parent « ${n.parent} » en erreur dans le fichier` })
      state.set(n.code, 'failed')
      return false
    }
    state.set(n.code, 'done')
    out.push(n)
    return true
  }
  for (const n of byCode.values()) visit(n)
  return out
}

async function save(c: pg.ClientBase, model: Model, n: Node, ex: Existing | undefined, ids: Map<string, number>, o: Options): Promise<Outcome> {
  let parentId = ex ? ex.parent_id : null
  if (n.parent !== undefined) {
    parentId = n.parent === null ? null : ids.get(n.parent) ?? null
    if (n.parent !== null && parentId === null) throw new InvalidError(`parent « ${n.parent} » introuvable`)
  }
  let typeId = ex ? ex.document_type_id : null
  if (n.type !== undefined) {
    const t = n.type === null ? null : model.byCode.types.get(n.type)
    if (t !== null && t?.kind !== 'category') throw new InvalidError(`type de nœud « ${n.type} » inconnu`)
    typeId = t?.id ?? null
  }
  const labels: Record<string, string> = { ...ex?.labels }
  for (const [locale, label] of Object.entries(n.labels)) {
    if (label === null) delete labels[locale]
    else labels[locale] = label
  }
  const next = { parent_id: parentId, position: n.position ?? ex?.position ?? 0, active: n.active ?? ex?.active ?? true, labels, document_type_id: typeId }

  let id: number
  let outcome: Outcome
  if (!ex) {
    const { rows: [r] } = await c.query<{ id: number }>(
      'INSERT INTO category (parent_id, code, position, active, labels, document_type_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
      [next.parent_id, n.code, next.position, next.active, next.labels, next.document_type_id])
    id = r!.id
    ids.set(n.code, id)
    outcome = 'created'
  } else {
    id = ex.id
    const same = ex.parent_id === next.parent_id && ex.position === next.position && ex.active === next.active
      && ex.document_type_id === next.document_type_id && JSON.stringify(sorted(ex.labels)) === JSON.stringify(sorted(next.labels))
    if (!same) {
      await c.query('UPDATE category SET parent_id = $2, position = $3, active = $4, labels = $5, document_type_id = $6 WHERE id = $1',
        [id, next.parent_id, next.position, next.active, next.labels, next.document_type_id])
    }
    outcome = same ? 'unchanged' : 'updated'
  }
  if (n.changes.length) {
    if (typeId === null) throw new InvalidError('nœud sans type : ses attributs ne peuvent pas être importés')
    const history = await writeValues(c, model, VALUES.category, id, typeId, n.changes) as { before: unknown; after: unknown }[]
    if (outcome === 'unchanged' && history.some((h) => h.before !== h.after)) outcome = 'updated'
  }
  if (ex && ex.document_type_id !== typeId) {
    await c.query('DELETE FROM category_link l USING link_type t WHERE l.link_type_id = t.id AND l.category_id = $1 AND t.document_type_id IS DISTINCT FROM $2', [id, typeId])
  }
  if (Object.keys(n.links).length) {
    if (typeId === null) throw new InvalidError('nœud sans type : ses liens ne peuvent pas être importés')
    const history = await writeLinks(c, model, LINKS.category, { id, typeId }, n.links)
    if (outcome === 'unchanged' && history.length) outcome = 'updated'
  }
  return outcome
}

const sorted = (o: Record<string, string>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)))
