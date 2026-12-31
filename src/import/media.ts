// Import des médias, comme le modèle « asset » de l'ancien PIM : une ligne par média, son fichier téléchargé depuis
// l'URL de la ligne, et sa description (nom, type, nœud de l'arbre des médias, étiquettes, attributs, liens).
// Un média absent est créé (URL obligatoire) ; un média existant est mis à jour, et son fichier remplacé seulement
// si celui de l'URL est différent (empreinte). Les fichiers se téléchargent en parallèle ; les lignes s'écrivent une
// à une, dans l'ordre du fichier (une ligne peut lier un média créé plus haut), chacune dans sa transaction.
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withTenant, type Tenant } from '../db.ts'
import { download, type Downloaded } from '../download.ts'
import { InvalidError } from '../errors.ts'
import type { LinksInput } from '../links.ts'
import {
  applyAssetChanges, CODE, findAsset, IMAGES, insertAssetRow, inspectFile, lockAsset, originalPath, ownMediaCode, placeFile, replaceAssetRow, type FileInfo
} from '../media.ts'
import { loadModel, NO_LOCALE, type Attribute, type Model } from '../model.ts'
import type { Change } from '../products.ts'
import { enqueue } from '../queue.ts'
import { isEmpty, loadOptionLabels, parseCell, parseLinks, type Mapping, type OptionLabels, type Options } from './mapping.ts'
import type { Outcome, RowError } from './products.ts'
import type { Row } from './read.ts'

type Column = { index: number; name: string }
type Columns = {
  code: Column; url?: Column; file_name?: Column; name?: Column; type?: Column; folder?: Column; tags?: Column
  values: (Column & { attribute: Attribute; localeId: number })[]; links: (Column & { link: string })[]
}
/** Une ligne lue : undefined = colonne absente ou cellule vide ignorée ; null = effacer (option « effacer »). */
type Plan = {
  line: number; code: string; url?: string; fileName?: string
  name?: string | null; type?: string | null; folder?: string | null; tags?: string[]; changes: Change[]; links: LinksInput
}
export type MediaReport = { add(outcomes: Outcome[], errors: RowError[]): void; save(): Promise<void> }

/** Fichiers préparés en même temps (téléchargements) ; les écritures restent une par une, dans l'ordre du fichier. */
const PARALLEL = Math.max(1, Number(process.env.PIM_IMPORT_DOWNLOADS ?? 8))

/** Fichier prêt à poser (téléchargé, ou copie d'un média de ce PIM), ou l'erreur rencontrée en le préparant. */
type Prepared = { file?: Downloaded; info?: FileInfo; error?: Error }

export async function importMedia(
  t: Tenant, run: { id: number; dry_run: boolean; mapping: Mapping; options: Options }, header: string[], rows: AsyncIterable<Row>, report: MediaReport
): Promise<void> {
  const { model, labels } = await withTenant(t, async (c) => {
    const model = await loadModel(c)
    const mapped = Object.values(run.mapping).flatMap((x) => ('attribute' in x ? [model.byCode.attributes.get(x.attribute)!] : []))
    return { model, labels: await loadOptionLabels(c, mapped) }
  })
  const cols = compile(model, header, run.mapping)
  const seen = new Map<string, number>()
  // Fenêtre de lignes dont le fichier se prépare ; la plus ancienne s'écrit dès que son fichier est prêt. Les lignes
  // déjà en erreur y passent aussi : le rapport suit l'ordre du fichier.
  const window: ({ plan: Plan; prepared: Promise<Prepared> } | { errors: RowError[] })[] = []
  let pending = 0
  const write = async () => {
    const next = window.shift()!
    if ('errors' in next) return report.add([], next.errors)
    const { plan, prepared } = next
    const p = await prepared
    try {
      if (p.error) throw p.error
      report.add([await importRow(t, model, plan, p, run.dry_run)], [])
    } catch (e) {
      report.add([], [{ line: plan.line, code: plan.code, message: (e as Error).message }])
    } finally {
      await p.file?.cleanup()
    }
    // L'avancement se suit pendant l'import : un téléchargement peut être long.
    if (++pending >= 20) { pending = 0; await report.save() }
  }
  for await (const row of rows) {
    const parsed = parse(cols, run.options, labels, row)
    if ('errors' in parsed) window.push({ errors: parsed.errors })
    else if (seen.has(parsed.plan.code)) {
      window.push({ errors: [{ line: row.line, code: parsed.plan.code, message: `média « ${parsed.plan.code} » déjà présent ligne ${seen.get(parsed.plan.code)}` }] })
    } else {
      seen.set(parsed.plan.code, row.line)
      window.push({ plan: parsed.plan, prepared: prepare(t, parsed.plan, run.dry_run) })
      if (window.length >= PARALLEL) await write()
    }
  }
  while (window.length) await write()
}

/**
 * Fichier d'une ligne : rien en vérification seule ; une URL de ce PIM (PIM_PUBLIC_URL, comme dans nos exports)
 * se relit sur place, sans téléchargement ; une autre URL se télécharge.
 */
async function prepare(t: Tenant, p: Plan, dryRun: boolean): Promise<Prepared> {
  if (!p.url || dryRun) return {}
  let file: Downloaded | undefined
  try {
    const own = ownMediaCode(p.url)
    file = own !== null ? await copyOwnFile(t, own) : await download(p.url)
    return { file, info: await inspectFile(file.path, p.fileName ?? file.fileName) }
  } catch (e) {
    await file?.cleanup()
    return { error: e as Error }
  }
}

/** Copie du fichier d'un média de ce client, pour l'import : l'original reste en place. */
async function copyOwnFile(t: Tenant, code: string): Promise<Downloaded> {
  const a = await findAsset(t, code).catch(() => { throw new InvalidError(`URL du média « ${code} » de ce PIM : média introuvable`) })
  const dir = await mkdtemp(join(tmpdir(), 'pim-media-copy-'))
  const path = join(dir, 'file')
  await copyFile(originalPath(t, a), path)
  return { path, fileName: a.file_name, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

/** Une ligne, fichier déjà préparé : description et fichier dans une transaction. */
async function importRow(t: Tenant, model: Model, p: Plan, prepared: Prepared, dryRun: boolean): Promise<Outcome> {
  const { file, info } = prepared
  const exists = await withTenant(t, async (c) => (await c.query('SELECT 1 FROM asset WHERE code = $1', [p.code])).rowCount! > 0)
  if (!exists && !p.url) throw new InvalidError('média inconnu : une URL est nécessaire pour le créer')
  let thumbnails = false
  const c = await t.pool.connect()
  let broken: Error | undefined
  let outcome: Outcome
  try {
    await c.query('BEGIN')
    let a = await lockAsset(c, p.code)
    let created = false
    let replaced = false
    if (!a) {
      a = await insertAssetRow(c, p.code, info ?? { fileName: p.fileName ?? 'fichier', mime: 'application/octet-stream', checksum: '', size: 0 })
      created = true
    } else if (info && info.checksum !== a.checksum) {
      await replaceAssetRow(c, a, info)
      replaced = true
    }
    const changed = await applyAssetChanges(c, model, a, { name: p.name, type: p.type, folder: p.folder, tags: p.tags, changes: p.changes, links: p.links })
    // Le fichier en dernier : une ligne refusée plus haut ne touche pas au fichier en place.
    if (file && info && (created || replaced)) {
      await placeFile(t, p.code, file.path, info.fileName)
      thumbnails = IMAGES.has(info.mime)
    }
    if (changed && !created && !replaced) await c.query('UPDATE asset SET updated_at = now() WHERE id = $1', [a.id])
    await c.query(dryRun ? 'ROLLBACK' : 'COMMIT')
    outcome = created ? 'created' : replaced || changed ? 'updated' : 'unchanged'
  } catch (e) {
    await c.query('ROLLBACK').catch((r: Error) => { broken = r })
    throw e
  } finally {
    c.release(broken)
  }
  if (thumbnails) await enqueue('media', t.code, { code: p.code })
  return outcome
}

function compile(model: Model, header: string[], mapping: Mapping): Columns {
  const cols: Columns = { code: undefined!, values: [], links: [] }
  for (const [name, target] of Object.entries(mapping)) {
    const index = header.indexOf(name)
    if ('link' in target) cols.links.push({ index, name, link: target.link })
    else if ('attribute' in target) {
      cols.values.push({ index, name, attribute: model.byCode.attributes.get(target.attribute)!, localeId: target.locale ? model.byCode.locales.get(target.locale)!.id : NO_LOCALE })
    } else if (['code', 'url', 'file_name', 'name', 'type', 'folder', 'tags'].includes(target.field)) {
      cols[target.field as 'code'] = { index, name }
    }
  }
  return cols
}

function parse(cols: Columns, o: Options, labels: OptionLabels, row: Row): { plan: Plan } | { errors: RowError[] } {
  const errors: RowError[] = []
  const text = (col?: Column) => (col ? String(row.cells[col.index] ?? '').trim() : '')
  const empty = (col?: Column) => !col || isEmpty(row.cells[col.index] ?? null)
  const erase = o.emptyValues === 'erase'
  const code = text(cols.code)
  const fail = (column: string | undefined, message: string) => errors.push({ line: row.line, column, code: code || undefined, message })
  if (!CODE.test(code)) fail(cols.code.name, code ? `code « ${code} » invalide (lettres, chiffres, _ . -)` : 'code manquant')
  const plan: Plan = { line: row.line, code, changes: [], links: {} }
  if (!empty(cols.url)) plan.url = text(cols.url)
  if (!empty(cols.file_name)) plan.fileName = text(cols.file_name)
  // Une colonne présente mais vide : ignorée, ou effacée avec l'option « effacer ».
  const field = (col: Column | undefined) => (!col ? undefined : !empty(col) ? text(col) : erase ? null : undefined)
  plan.name = field(cols.name)
  plan.type = field(cols.type)
  plan.folder = field(cols.folder)
  if (cols.tags) {
    if (!empty(cols.tags)) plan.tags = text(cols.tags).split('|').map((x) => x.trim()).filter(Boolean)
    else if (erase) plan.tags = []
  }
  for (const v of cols.values) {
    const cell = row.cells[v.index] ?? null
    if (isEmpty(cell)) {
      if (erase) plan.changes.push({ attributeId: v.attribute.id, localeId: v.localeId, value: null })
      continue
    }
    try {
      plan.changes.push({ attributeId: v.attribute.id, localeId: v.localeId, value: parseCell(v.attribute, cell, o, labels) })
    } catch (e) {
      fail(v.name, (e as Error).message)
    }
  }
  for (const l of cols.links) {
    const cell = row.cells[l.index] ?? null
    if (isEmpty(cell)) { if (erase) plan.links[l.link] = []; continue }
    try { plan.links[l.link] = parseLinks(cell) } catch (e) { fail(l.name, (e as Error).message) }
  }
  return errors.length ? { errors } : { plan }
}
