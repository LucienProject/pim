import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type pg from 'pg'
import yazl from 'yazl'
import { optionCsv, optionSheet } from './options-export.ts'
import { withTenant, type Tenant } from './db.ts'
import { es, searchAll } from './es.ts'
import { compile, type Filter } from './filter.ts'
import { drainOutbox } from './indexer.ts'
import { kindQuery } from './search.ts'
import { categoryPath, loadModel, localized, NO_LOCALE, type Attribute, type Locale, type Model, type Value } from './model.ts'
import { ConflictError, InvalidError, NotFoundError } from './errors.ts'

/** Dossier des archives, partagé par l'API (téléchargement) et le worker (écriture). */
const EXPORTS_DIR = resolve(process.env.PIM_EXPORTS ?? 'exports')
export const exportFile = (t: Tenant, runId: number) => resolve(EXPORTS_DIR, t.code, `${runId}.zip`)

export type ExportOptions = {
  channel: string
  /** Chemin du fichier, ou fonction qui le déduit du numéro d'export. */
  out: string | ((runId: number) => string)
  /** Appelé dès que l'export est enregistré, avant le long travail : permet de rendre la main. */
  onRun?: (runId: number) => void
  format?: 'jsonl' | 'csv'
  /** Codes ; par défaut toutes les langues et tous les attributs du type. */
  locales?: string[]
  attributes?: string[]
  /** Nombre de photos conservées par canal, pour le différentiel. */
  keep?: number
  log?: (message: string) => void
}

export type Report = {
  runId: number
  nodes: number
  memberships: number
  products: number
  /** Variantes des produits exportés, qui les suivent. */
  variants: number
  /** Produits trouvés par un filtre mais modifiés entre la photo PostgreSQL et la vue Elasticsearch. */
  changedDuringExport: number
  delta: { added: number; removed: number; modified: number } | null
  seconds: Record<string, number>
  bytes: number
}

type Node = { node_id: number; code: string; path: string; mode: 'manual' | 'dynamic'; filter: Filter | null }

const BATCH = 1000
/** Affectations directes, comme dans la base pour les nœuds manuels. */
export const MAX_NODE_PRODUCTS = 1000
const NODES_PER_SEARCH = 25

/** Séparateur des valeurs d'un choix multiple dans une cellule (export comme import). */
export const MULTI_SEPARATOR = '|'

export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return ''
  const s = Array.isArray(v) ? v.join(MULTI_SEPARATOR) : String(v)
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
}
const csvLine = (cells: unknown[]) => cells.map(csvCell).join(',') + '\r\n'
const BOM = '\uFEFF'

/** Exporte un canal tout de suite (ligne de commande) : enregistrement puis exécution. */
export async function exportChannel(t: Tenant, o: ExportOptions): Promise<Report> {
  const runId = await createExportRun(t, o.channel)
  o.onRun?.(runId)
  return (await runExport(t, runId, o))!
}

/** Enregistre un export « en attente » ; le worker l'exécutera (runExport). */
export async function createExportRun(t: Tenant, channel: string): Promise<number> {
  return withTenant(t, async (c) => {
    const { rows: [ch] } = await c.query<{ id: number }>('SELECT id FROM channel WHERE code = $1', [channel])
    if (!ch) throw new NotFoundError(`canal « ${channel} » introuvable`)
    const { rows: [run] } = await c.query<{ id: number }>(`INSERT INTO export_run (channel_id, status) VALUES ($1, 'queued') RETURNING id`, [ch.id])
    return run!.id
  })
}

/**
 * Exécute un export enregistré. Rejouable : un export interrompu (worker arrêté) repart de zéro sous le même
 * numéro, la photo étant prise dans une seule transaction. Un export déjà terminé n'est pas refait (null).
 */
export async function runExport(t: Tenant, runId: number, o: Omit<ExportOptions, 'channel' | 'onRun'>): Promise<Report | null> {
  const log = o.log ?? (() => {})
  const started = await withTenant(t, async (c) => (await c.query<{ channel_id: number }>(
    `UPDATE export_run SET status = 'running', started_at = now() WHERE id = $1 AND status IN ('queued', 'running') RETURNING channel_id`,
    [runId])).rows[0])
  if (!started) return null
  const channelId = started.channel_id
  const out = typeof o.out === 'function' ? o.out(runId) : o.out
  const partial = `${out}.partial`
  try {
    await mkdir(dirname(out), { recursive: true })
    // Une seule transaction figée : arbre, affectations et valeurs viennent du même instant.
    const report = await withTenant(t, async (c) => {
      const seconds: Record<string, number> = {}
      const timed = async <T>(name: string, f: () => Promise<T>): Promise<T> => {
        const t = performance.now()
        const r = await f()
        seconds[name] = Math.round((performance.now() - t) / 100) / 10
        log(`${name} : ${seconds[name]} s`)
        return r
      }
      const model = await loadModel(c)
      const selection = select(model, o)
      const nodes = await freezeTree(c, runId, channelId)
      const queries = compileAll(model, nodes)
      const snapshot = await timed('photo', () => freezeProducts(c, t, runId, nodes, queries))
      const previous = (await c.query<{ id: number }>(
        `SELECT id FROM export_run WHERE channel_id = $1 AND status = 'done' ORDER BY id DESC LIMIT 1`, [channelId])).rows[0]?.id
      const delta = previous === undefined ? null : await countDelta(c, runId, previous)
      await timed('fichier', () => writeZip(c, partial, runId, previous, model, selection, o.format ?? 'jsonl'))
      return { runId, nodes: nodes.length, ...snapshot, delta, seconds, bytes: (await stat(partial)).size }
    }, 'REPEATABLE READ')
    await rename(partial, out)
    await withTenant(t, async (c) => {
      await c.query(`UPDATE export_run SET status = 'done', finished_at = now(), report = $2 WHERE id = $1`, [runId, report])
      await c.query(
        `DELETE FROM export_run WHERE channel_id = $1 AND status = 'done' AND id NOT IN
           (SELECT id FROM export_run WHERE channel_id = $1 AND status = 'done' ORDER BY id DESC LIMIT $2)`,
        [channelId, o.keep ?? 3])
    })
    return report
  } catch (e) {
    await rm(partial, { force: true })
    await withTenant(t, (c) => c.query(
      `UPDATE export_run SET status = 'failed', finished_at = now(), report = $2 WHERE id = $1`,
      [runId, { error: (e as Error).message }]))
    throw e
  }
}

type Selection = { locales: Locale[]; attributes: Set<number> | null }

function select(model: Model, o: Pick<ExportOptions, 'locales' | 'attributes'>): Selection {
  const pick = <T extends { code: string }>(all: Iterable<T>, codes: string[], what: string): T[] => {
    const byCode = new Map([...all].map((x) => [x.code, x]))
    return codes.map((code) => {
      const x = byCode.get(code)
      if (!x) throw new InvalidError(`${what} « ${code} » inconnu(e)`)
      return x
    })
  }
  return {
    locales: o.locales ? pick(model.locales.values(), o.locales, 'langue') : [...model.locales.values()],
    attributes: o.attributes ? new Set(pick(model.attributes.values(), o.attributes, 'attribut').map((a) => a.id)) : null
  }
}

async function freezeTree(c: pg.ClientBase, runId: number, channelId: number): Promise<Node[]> {
  await c.query(
    `WITH RECURSIVE tree AS (
       SELECT n.*, n.code AS path, 0 AS depth, ARRAY[n.position, n.id] AS ord
       FROM channel_node n WHERE channel_id = $2 AND parent_id IS NULL
       UNION ALL
       SELECT n.*, t.path || '/' || n.code, t.depth + 1, t.ord || ARRAY[n.position, n.id]
       FROM channel_node n JOIN tree t ON n.parent_id = t.id
     )
     INSERT INTO export_node (run_id, node_id, parent_id, code, path, depth, sort, position, labels, mode, filter)
     SELECT $1, id, parent_id, code, path, depth, row_number() OVER (ORDER BY ord), position, labels, mode, filter FROM tree`,
    [runId, channelId])
  return (await c.query<Node>(
    'SELECT node_id, code, path, mode, filter FROM export_node WHERE run_id = $1 ORDER BY sort', [runId])).rows
}

/** Refuse l'export si un filtre est cassé : un nœud vidé par erreur retirerait des produits du canal. */
function compileAll(model: Model, nodes: Node[]): Map<number, object> {
  const queries = new Map<number, object>()
  const errors: string[] = []
  for (const n of nodes) {
    if (n.mode !== 'dynamic') continue
    try {
      // Les classifications ne reçoivent que des produits ; leurs variantes les suivent dans l'export.
      queries.set(n.node_id, { bool: { filter: [compile(model, n.filter!), kindQuery('product')] } })
    } catch (e) {
      errors.push(`${n.path} : ${(e as Error).message}`)
    }
  }
  if (errors.length) throw new ConflictError(`filtres invalides\n- ${errors.join('\n- ')}`)
  return queries
}

async function freezeProducts(c: pg.ClientBase, t: Tenant, runId: number, nodes: Node[], queries: Map<number, object>) {
  // Repère lu dans la transaction figée : tout ce qu'elle voit doit être indexé avant de chercher.
  const watermark = (await c.query<{ id: number }>('SELECT coalesce(max(id), 0) AS id FROM outbox')).rows[0]!.id
  await drainOutbox(t, watermark)

  let memberships = (await c.query(
    `INSERT INTO export_membership (run_id, node_id, position, product_id)
     SELECT $1, n.node_id, row_number() OVER (PARTITION BY n.node_id ORDER BY p.position, p.product_id), p.product_id
     FROM export_node n JOIN node_product p ON p.node_id = n.node_id WHERE n.run_id = $1 AND n.mode = 'manual'`,
    [runId])).rowCount!

  const changed = new Set<number>()
  const tooLarge: string[] = []
  const dynamic = nodes.filter((n) => n.mode === 'dynamic')
  const pit = (await es('POST', `/${t.index}/_pit?keep_alive=10m`)).id as string
  try {
    for (let i = 0; i < dynamic.length; i += NODES_PER_SEARCH) {
      const group = dynamic.slice(i, i + NODES_PER_SEARCH)
      const results = await searchAll(pit, group.map((n) => queries.get(n.node_id)!), MAX_NODE_PRODUCTS)
      const { rows } = await c.query<{ id: number; version: number }>('SELECT id, version FROM product WHERE id = ANY($1::bigint[])',
        [[...new Set(results.flatMap((r) => r.items.map((h) => h.id)))]])
      const frozen = new Map(rows.map((r) => [r.id, r.version]))
      const nodeIds: number[] = []
      const positions: number[] = []
      const productIds: number[] = []
      for (const [k, { total, items }] of results.entries()) {
        if (total > MAX_NODE_PRODUCTS) tooLarge.push(`${group[k]!.path} : ${total} produits`)
        let position = 0
        for (const h of items) {
          if (frozen.get(h.id) !== h.version) changed.add(h.id)
          if (!frozen.has(h.id)) continue
          nodeIds.push(group[k]!.node_id)
          positions.push(++position)
          productIds.push(h.id)
        }
      }
      if (tooLarge.length) continue // l'export échouera : on finit seulement de recenser les nœuds en cause
      memberships += (await c.query(
        `INSERT INTO export_membership (run_id, node_id, position, product_id)
         SELECT $1, * FROM unnest($2::int[], $3::int[], $4::bigint[])`, [runId, nodeIds, positions, productIds])).rowCount!
    }
  } finally {
    await es('DELETE', '/_pit', { id: pit }).catch(() => {}) // expire de toute façon
  }
  // Jamais de troncature silencieuse : des produits disparaîtraient du canal sans que personne ne le voie.
  if (tooLarge.length) throw new ConflictError(`plus de ${MAX_NODE_PRODUCTS} produits dans une classification\n- ${tooLarge.join('\n- ')}`)

  const products = (await c.query(
    `INSERT INTO export_product (run_id, document_type_id, product_id, code, version, category_id)
     SELECT $1, document_type_id, id, code, version, category_id FROM product
     WHERE id IN (SELECT product_id FROM export_membership WHERE run_id = $1)`, [runId])).rowCount!
  const variants = (await c.query(
    `INSERT INTO export_product (run_id, document_type_id, product_id, code, version, parent_id)
     SELECT $1, document_type_id, id, code, version, parent_id FROM product
     WHERE parent_id IN (SELECT product_id FROM export_product WHERE run_id = $1)`, [runId])).rowCount!
  return { memberships, products, variants, changedDuringExport: changed.size }
}

const DELTA = `
  SELECT coalesce(n.code, o.code) AS code,
         CASE WHEN o.product_id IS NULL THEN 'added' WHEN n.product_id IS NULL THEN 'removed' ELSE 'modified' END AS status
  FROM (SELECT * FROM export_product WHERE run_id = $1) n
  FULL JOIN (SELECT * FROM export_product WHERE run_id = $2) o USING (product_id)
  WHERE n.version IS DISTINCT FROM o.version`

async function countDelta(c: pg.ClientBase, runId: number, previous: number) {
  const { rows } = await c.query<{ status: 'added' | 'removed' | 'modified'; n: number }>(
    `SELECT status, count(*) AS n FROM (${DELTA}) d GROUP BY status`, [runId, previous])
  return { added: 0, removed: 0, modified: 0, ...Object.fromEntries(rows.map((r) => [r.status, r.n])) }
}

async function* cursor<T extends pg.QueryResultRow>(c: pg.ClientBase, sql: string, params: unknown[]): AsyncGenerator<T[]> {
  await c.query(`DECLARE export_cursor NO SCROLL CURSOR FOR ${sql}`, params)
  for (;;) {
    const { rows } = await c.query<T>('FETCH 5000 FROM export_cursor')
    if (!rows.length) break
    yield rows
  }
  await c.query('CLOSE export_cursor')
}

async function writeZip(
  c: pg.ClientBase, path: string, runId: number, previous: number | undefined,
  model: Model, selection: Selection, format: 'jsonl' | 'csv'
): Promise<void> {
  const zip = new yazl.ZipFile()
  const output = zip.outputStream as Readable
  // yazl ouvre les entrées l'une après l'autre : la connexion n'exécute qu'une lecture à la fois.
  const add = (name: string, source: () => AsyncGenerator<string>) =>
    zip.addReadStreamLazy(name, { compressionLevel: 1 }, (cb) => cb(null, Readable.from(source(), { objectMode: false })))
  zip.on('error', (e) => output.destroy(e as Error))

  add('arborescence.csv', () => treeFile(c, runId, model))
  add('affectations.csv', () => membershipFile(c, runId))
  const types = await c.query<{ id: number }>(
    'SELECT DISTINCT document_type_id AS id FROM export_product WHERE run_id = $1 ORDER BY 1', [runId])
  const lists = new Set<number>()
  for (const { id } of types.rows) {
    const { rows } = await c.query<{ attribute_id: number }>(
      'SELECT attribute_id FROM document_type_attribute WHERE document_type_id = $1 ORDER BY position, attribute_id', [id])
    const attributes = rows.map((r) => model.attributes.get(r.attribute_id)!)
      .filter((a) => !selection.attributes || selection.attributes.has(a.id))
    for (const a of attributes) if (a.options) lists.add(a.id)
    const type = model.types.get(id)!
    add(`${type.kind === 'variant' ? 'variantes' : 'produits'}_${type.code}.${format}`, () => productFile(c, runId, id, model, attributes, selection.locales, format))
  }
  add('medias.csv', () => mediaFile(c, runId, model))
  // Libellés, descriptions et liens des valeurs des listes exportées : les fichiers produits n'en portent que les codes.
  if (lists.size) {
    const query = async <T,>(sql: string, params: unknown[]) => (await c.query(sql, params)).rows as T[]
    add('valeurs.csv', () => optionCsv(optionSheet(query, model, [...lists], selection.locales.map((l) => l.code))))
  }
  if (previous !== undefined) add('differentiel.csv', () => deltaFile(c, runId, previous))
  zip.end()
  await pipeline(output, createWriteStream(path))
}

/** Médias liés aux produits exportés : leur description (les fichiers se téléchargent par l'API). */
async function* mediaFile(c: pg.ClientBase, runId: number, model: Model): AsyncGenerator<string> {
  // Liens portés par les médias : une colonne par type de lien des types de média.
  const linkTypes = [...new Set([...model.linkTypes.values()].filter((l) => model.types.get(l.typeId)?.kind === 'asset').map((l) => l.code))]
  yield BOM + csvLine(['code', 'name', 'file_name', 'mime_type', 'size', 'checksum', 'width', 'height', 'folder', 'type', 'tags', ...linkTypes.map((t) => `link[${t}]`)])
  const { rows } = await c.query(
    `SELECT a.code, a.name, a.file_name, a.mime_type, a.size, a.checksum, a.width, a.height,
            (SELECT f.code FROM asset_folder f WHERE f.id = a.folder_id) AS folder, (SELECT d.code FROM document_type d WHERE d.id = a.document_type_id) AS type,
            array(SELECT g.tag FROM asset_tag g WHERE g.asset_id = a.id ORDER BY g.tag) AS tags,
            coalesce((SELECT jsonb_object_agg(x.code, x.codes) FROM (
              SELECT lt.code, array_agg(coalesce(p.code, t.code) ORDER BY l.position) AS codes FROM asset_link l JOIN link_type lt ON lt.id = l.link_type_id
              LEFT JOIN product p ON p.id = l.target_product_id LEFT JOIN asset t ON t.id = l.target_asset_id
              WHERE l.asset_id = a.id GROUP BY lt.code) x), '{}') AS links
     FROM asset a WHERE a.id IN (SELECT pl.target_asset_id FROM export_product ep JOIN product_link pl ON pl.product_id = ep.product_id WHERE ep.run_id = $1)
     ORDER BY a.code`, [runId])
  for (const a of rows) {
    yield csvLine([a.code, a.name, a.file_name, a.mime_type, a.size, a.checksum, a.width, a.height, a.folder, a.type, a.tags, ...linkTypes.map((t) => a.links[t])])
  }
}

async function* treeFile(c: pg.ClientBase, runId: number, model: Model): AsyncGenerator<string> {
  const { rows } = await c.query(
    `SELECT n.*, p.code AS parent_code,
            (SELECT count(*) FROM export_membership m WHERE m.run_id = n.run_id AND m.node_id = n.node_id) AS products
     FROM export_node n LEFT JOIN export_node p ON p.run_id = n.run_id AND p.node_id = n.parent_id
     WHERE n.run_id = $1 ORDER BY n.sort`, [runId])
  const locales = [...model.locales.values()].filter((l) => rows.some((r) => r.labels[l.code] !== undefined))
  yield BOM + csvLine(['node', 'parent', 'path', 'depth', 'position', 'mode', 'products', ...locales.map((l) => `label[${l.code}]`)])
  for (const r of rows) {
    yield csvLine([r.code, r.parent_code, r.path, r.depth, r.position, r.mode, r.products, ...locales.map((l) => r.labels[l.code])])
  }
}

async function* membershipFile(c: pg.ClientBase, runId: number): AsyncGenerator<string> {
  yield BOM + csvLine(['node', 'product', 'position', 'origin'])
  const { rows: nodes } = await c.query<Node>('SELECT node_id, code, mode FROM export_node WHERE run_id = $1 ORDER BY sort', [runId])
  for (const n of nodes) {
    const sql = `SELECT p.code, m.position FROM export_membership m JOIN product p ON p.id = m.product_id
                 WHERE m.run_id = $1 AND m.node_id = $2 ORDER BY m.position`
    for await (const rows of cursor<{ code: string; position: number }>(c, sql, [runId, n.node_id])) {
      yield rows.map((r) => csvLine([n.code, r.code, r.position, n.mode])).join('')
    }
  }
}

async function* deltaFile(c: pg.ClientBase, runId: number, previous: number): AsyncGenerator<string> {
  yield BOM + csvLine(['product', 'status'])
  for await (const rows of cursor<{ code: string; status: string }>(c, DELTA, [runId, previous])) {
    yield rows.map((r) => csvLine([r.code, r.status])).join('')
  }
}

async function* productFile(
  c: pg.ClientBase, runId: number, typeId: number, model: Model, attributes: Attribute[], locales: Locale[], format: 'jsonl' | 'csv'
): AsyncGenerator<string> {
  const plain = attributes.filter((a) => !a.localizable)
  const translated = attributes.filter((a) => a.localizable)
  const byId = new Map(attributes.map((a) => [String(a.id), a]))
  const needed = [...new Set([NO_LOCALE, ...locales.flatMap((l) => [l.id, l.fallback_id ?? l.id])])]
  const linkTypes = model.typeLinks.get(typeId) ?? []
  // Une variante porte son produit, sa position et son état à la place du nœud.
  const variant = model.types.get(typeId)!.kind === 'variant'
  const head = (r: ProductRow) => variant ? [r.code, r.parent, r.position, r.active] : [r.code, categoryPath(model, r.category_id)]

  if (format === 'csv') {
    yield BOM + csvLine([...(variant ? ['code', 'parent', 'position', 'active'] : ['code', 'category']), ...plain.map((a) => a.code), ...translated.flatMap((a) => locales.map((l) => `${a.code}[${l.code}]`)),
      ...linkTypes.map((l) => `link[${l.code}]`)])
  }
  let pending = readBatch(c, runId, typeId, 0, needed)
  for (;;) {
    const rows = await pending
    if (!rows.length) return
    // Le lot suivant est lu pendant la mise en forme de celui-ci.
    pending = readBatch(c, runId, typeId, rows.at(-1)!.product_id, needed)
    pending.catch(() => {}) // l'erreur est relancée par le await suivant
    let chunk = ''
    for (const r of rows) {
      const { values } = r
      const own = values.get(NO_LOCALE) ?? {}
      if (format === 'csv') {
        chunk += csvLine([...head(r), ...plain.map((a) => own[a.id]),
          ...translated.flatMap((a) => locales.map((l) => localized(model, values, a.id, l.id))),
          ...linkTypes.map((l) => r.links[l.code])])
      } else {
        const out: Record<string, Value> = {}
        for (const key in own) { const a = byId.get(key); if (a) out[a.code] = own[key]! }
        const translations: Record<string, Record<string, Value>> = {}
        for (const l of locales) {
          const merged = { ...(l.fallback_id === null ? {} : values.get(l.fallback_id)), ...values.get(l.id) }
          const t: Record<string, Value> = {}
          for (const key in merged) { const a = byId.get(key); if (a) t[a.code] = merged[key]! }
          if (Object.keys(t).length) translations[l.code] = t
        }
        const where = variant ? { parent: r.parent, position: r.position, active: r.active } : { category: categoryPath(model, r.category_id) }
        chunk += JSON.stringify({ code: r.code, ...where, values: out, translations, links: r.links }) + '\n'
      }
      if (chunk.length > 1 << 20) { yield chunk; chunk = '' }
    }
    if (chunk) yield chunk
  }
}

type ProductRow = {
  product_id: number; code: string; category_id: number | null; parent: string | null; position: number; active: boolean
  values: Map<number, Record<string, Value>>; links: Record<string, string[]>
}

async function readBatch(c: pg.ClientBase, runId: number, typeId: number, after: number, locales: number[]): Promise<ProductRow[]> {
  // Même transaction figée que la photo : position et état sont ceux du moment de l'export.
  const products = (await c.query<{ product_id: number; code: string; category_id: number | null; parent: string | null; position: number; active: boolean }>(
    `SELECT e.product_id, e.code, e.category_id, pp.code AS parent, p.position, p.active FROM export_product e
     JOIN product p ON p.id = e.product_id LEFT JOIN product pp ON pp.id = e.parent_id
     WHERE e.run_id = $1 AND e.document_type_id = $2 AND e.product_id > $3 ORDER BY e.product_id LIMIT ${BATCH}`,
    [runId, typeId, after])).rows.map((r): ProductRow => ({ ...r, values: new Map(), links: {} }))
  if (!products.length) return products
  // Liens de la photo : codes des produits ou des médias liés, par type de lien, dans l'ordre.
  const byProduct = new Map(products.map((p) => [Number(p.product_id), p]))
  const { rows: links } = await c.query<{ product_id: number; type: string; code: string }>(
    `SELECT pl.product_id, lt.code AS type, coalesce(p.code, a.code) AS code FROM product_link pl
     JOIN link_type lt ON lt.id = pl.link_type_id LEFT JOIN product p ON p.id = pl.target_product_id LEFT JOIN asset a ON a.id = pl.target_asset_id
     WHERE pl.product_id = ANY($1::bigint[]) ORDER BY pl.product_id, lt.position, pl.position`, [products.map((p) => p.product_id)])
  for (const l of links) (byProduct.get(Number(l.product_id))!.links[l.type] ??= []).push(l.code)
  const byId = new Map(products.map((p) => [p.product_id, p]))
  // Une lecture groupée coûte moins d'accès disque qu'une sous-requête par produit.
  const { rows } = await c.query<{ product_id: number; locale_id: number; values: Record<string, Value> }>(
    'SELECT product_id, locale_id, values FROM product_values WHERE product_id = ANY($1::bigint[]) AND locale_id = ANY($2::smallint[])',
    [[...byId.keys()], locales])
  for (const r of rows) byId.get(r.product_id)!.values.set(r.locale_id, r.values)
  return products
}
