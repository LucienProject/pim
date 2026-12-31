// Cycle de vie d'un import : fichier déposé et analysé (draft), correspondance ajustée, exécution, rapport.
import { copyFile, mkdir, rename, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type pg from 'pg'
import { withTenant, type Tenant } from '../db.ts'
import { ConflictError, InvalidError, NotFoundError } from '../errors.ts'
import { kickIndexing } from '../indexer.ts'
import { loadModel } from '../model.ts'
import { importCategories } from './categories.ts'
import { importMedia } from './media.ts'
import { importOptions } from './options.ts'
import { checkMapping, checkOptions, loadOptionLabels, proposeMapping, type Kind, type Mapping, type Options } from './mapping.ts'
import { parseRow, plan, writeBatch, type Outcome, type Parsed, type RowError } from './products.ts'
import { detectCsv, formatOf, readSheet, type CsvFormat, type Format, type Row } from './read.ts'

const IMPORTS_DIR = resolve(process.env.PIM_IMPORTS ?? 'imports')
export const BATCH = 500
/** Erreurs gardées par import ; au-delà, seul le compteur avance. */
export const MAX_ERRORS = 10_000
const SAMPLE_ROWS = 5

export type Analysis = { header: string[]; separator?: string; encoding?: string; samples: string[][]; unknown: string[] }
export type Counts = { rows: number; created: number; updated: number; unchanged: number; failed: number }
export type ImportView = {
  id: number; kind: Kind; fileName: string; format: Format; status: string; dryRun: boolean
  analysis: Analysis; options: Options; mapping: Mapping; counts: Counts | null; error: string | null
  createdAt: Date; startedAt: Date | null; finishedAt: Date | null; errors?: RowError[]; errorCount?: number
}
type RunRow = {
  id: number; kind: Kind; file_name: string; format: Format; status: string; dry_run: boolean; analysis: Analysis
  options: Options; mapping: Mapping; counts: Counts | null; error: string | null; created_at: Date; started_at: Date | null; finished_at: Date | null
}

const fileOf = (t: Tenant, id: number, format: Format) => resolve(IMPORTS_DIR, t.code, `${id}.${format}`)
const csvFormat = (a: Analysis, o: Options): CsvFormat | undefined =>
  a.separator ? { separator: o.separator ?? a.separator, encoding: o.encoding ?? (a.encoding as CsvFormat['encoding']) } : undefined

async function analyze(path: string, format: Format, csv?: CsvFormat): Promise<Omit<Analysis, 'unknown'>> {
  const sheet = await readSheet(path, format, csv)
  try {
    const duplicates = sheet.header.filter((h, i) => h && sheet.header.indexOf(h) !== i)
    if (duplicates.length) throw new InvalidError(`colonnes en double : ${[...new Set(duplicates)].join(', ')}`)
    const samples: string[][] = []
    for (let i = 0; i < SAMPLE_ROWS; i++) {
      const r = await sheet.rows.next()
      if (r.done) break
      samples.push(r.value.cells.map((c) => (c instanceof Date ? c.toISOString().slice(0, 10) : String(c ?? ''))))
    }
    return { header: sheet.header, ...(csv ?? {}), samples }
  } finally {
    await sheet.rows.return?.() // ferme le fichier sans le lire en entier
  }
}

/** Dépose le fichier (déplacé depuis `source`) et propose une correspondance. Rien n'est importé à ce stade. */
export async function createImport(t: Tenant, o: { source: string; fileName: string; kind: Kind }): Promise<ImportView> {
  try {
    const format = formatOf(o.fileName)
    const csv = format === 'csv' ? await detectCsv(o.source) : undefined
    const base = await analyze(o.source, format, csv)
    return await withTenant(t, async (c) => {
      const model = await loadModel(c)
      const { mapping, unknown } = proposeMapping(model, o.kind, base.header)
      const { rows: [r] } = await c.query<RunRow>(
        `INSERT INTO import_run (kind, file_name, format, analysis, mapping) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [o.kind, o.fileName, format, { ...base, unknown }, mapping])
      const path = fileOf(t, r!.id, format)
      await mkdir(dirname(path), { recursive: true })
      await move(o.source, path) // dans la transaction : si le déplacement échoue, l'import n'existe pas
      return view(r!)
    })
  } finally {
    await rm(o.source, { force: true })
  }
}

/** Correspondance et options modifiables tant que l'import ne tourne pas. Changer séparateur ou encodage relit l'en-tête. */
export async function updateImport(t: Tenant, id: number, patch: { mapping?: Mapping; options?: Options }): Promise<ImportView> {
  return withTenant(t, async (c) => {
    const r = await lock(c, id)
    if (r.status === 'running' || r.status === 'queued') throw new ConflictError(`import ${id} en cours`)
    const model = await loadModel(c)
    const options = { ...r.options, ...patch.options }
    checkOptions(model, options)
    let { analysis, mapping } = r
    if (r.format === 'csv' && (options.separator !== r.options.separator || options.encoding !== r.options.encoding)) {
      const base = await analyze(fileOf(t, id, r.format), r.format, csvFormat(analysis, options))
      const proposal = proposeMapping(model, r.kind, base.header)
      analysis = { ...base, unknown: proposal.unknown }
      mapping = proposal.mapping
    }
    if (patch.mapping) mapping = patch.mapping
    checkMapping(model, r.kind, analysis.header, mapping)
    const { rows: [u] } = await c.query<RunRow>('UPDATE import_run SET options = $2, mapping = $3, analysis = $4 WHERE id = $1 RETURNING *',
      [id, options, mapping, analysis])
    return view(u!)
  })
}

/** Met l'import en attente du worker (refusé s'il est déjà demandé) et efface le rapport précédent. */
export async function beginImport(t: Tenant, id: number, dryRun: boolean): Promise<void> {
  await withTenant(t, async (c) => {
    const r = await lock(c, id)
    if (r.status === 'running' || r.status === 'queued') throw new ConflictError(`import ${id} déjà en cours`)
    const model = await loadModel(c)
    checkOptions(model, r.options)
    checkMapping(model, r.kind, r.analysis.header, r.mapping)
    await c.query('DELETE FROM import_error WHERE run_id = $1', [id])
    await c.query(`UPDATE import_run SET status = 'queued', dry_run = $2, counts = $3, error = NULL, started_at = NULL, finished_at = NULL WHERE id = $1`,
      [id, dryRun, EMPTY])
  })
}

const EMPTY: Counts = { rows: 0, created: 0, updated: 0, unchanged: 0, failed: 0 }

/**
 * Exécute un import demandé. Des lignes en erreur n'empêchent pas « done » ; « failed » = fichier illisible ou panne.
 * Rejouable : un import interrompu (worker arrêté) repart du début, rapport remis à zéro ; les lignes déjà
 * enregistrées sont alors « inchangées ». Un import déjà terminé n'est pas refait (null).
 */
export async function executeImport(t: Tenant, id: number): Promise<Counts | null> {
  const r = await withTenant(t, async (c) => {
    const r = await lock(c, id)
    if (r.status !== 'queued' && r.status !== 'running') return null
    await c.query('DELETE FROM import_error WHERE run_id = $1', [id])
    await c.query(`UPDATE import_run SET status = 'running', counts = $2, error = NULL, started_at = now() WHERE id = $1`, [id, EMPTY])
    return r
  })
  if (!r) return null
  const report = new Report(t, id)
  try {
    const sheet = await readSheet(fileOf(t, id, r.format), r.format, csvFormat(r.analysis, r.options))
    const rows: AsyncIterable<Row> = { [Symbol.asyncIterator]: () => sheet.rows }
    if (r.kind === 'products') await products(t, r, sheet.header, rows, report)
    else if (r.kind === 'options') await valueLists(t, r, sheet.header, rows, report)
    else if (r.kind === 'media') await importMedia(t, r, sheet.header, rows, report)
    else await categories(t, r, sheet.header, rows, report)
    await report.finish('done')
  } catch (e) {
    await report.finish('failed', (e as Error).message)
    throw e
  } finally {
    // Les lignes déjà enregistrées sont indexées, même si l'import a échoué ensuite.
    if (!r.dry_run) kickIndexing(t)
  }
  return report.counts
}

export async function runImport(t: Tenant, id: number, dryRun = false): Promise<Counts> {
  await beginImport(t, id, dryRun)
  return (await executeImport(t, id))!
}

export async function getImport(t: Tenant, id: number): Promise<ImportView> {
  return withTenant(t, async (c) => {
    const { rows: [r] } = await c.query<RunRow>('SELECT * FROM import_run WHERE id = $1', [id])
    if (!r) throw new NotFoundError(`import ${id} introuvable`)
    const { rows } = await c.query<RowError>('SELECT line, "column", code, message FROM import_error WHERE run_id = $1 ORDER BY seq LIMIT 50', [id])
    return { ...view(r), errors: rows.map(clean) }
  })
}

/** Les 50 imports les plus récents, sans leurs erreurs. */
export async function listImports(t: Tenant): Promise<ImportView[]> {
  return withTenant(t, async (c) => (await c.query<RunRow>('SELECT * FROM import_run ORDER BY id DESC LIMIT 50')).rows.map(view))
}

/** Rapport d'erreurs complet (dans la limite de MAX_ERRORS), au fil de l'eau. */
export async function* importErrors(t: Tenant, id: number): AsyncGenerator<RowError> {
  await getImport(t, id)
  for (let after = 0; ;) {
    const { rows } = await withTenant(t, (c) => c.query<RowError & { seq: number }>(
      'SELECT seq, line, "column", code, message FROM import_error WHERE run_id = $1 AND seq > $2 ORDER BY seq LIMIT 1000', [id, after]))
    if (!rows.length) return
    for (const { seq, ...e } of rows) yield clean(e)
    after = rows.at(-1)!.seq
  }
}

/** Déplace un fichier, y compris d'un système de fichiers à un autre (dossier temporaire en mémoire, par exemple). */
async function move(from: string, to: string) {
  try {
    await rename(from, to)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e
    await copyFile(from, to)
    await rm(from, { force: true })
  }
}

const clean = (e: RowError): RowError => ({ line: e.line, ...(e.column ? { column: e.column } : {}), ...(e.code ? { code: e.code } : {}), message: e.message })

function view(r: RunRow): ImportView {
  return {
    id: r.id, kind: r.kind, fileName: r.file_name, format: r.format, status: r.status, dryRun: r.dry_run,
    analysis: r.analysis, options: r.options, mapping: r.mapping, counts: r.counts, error: r.error,
    createdAt: r.created_at, startedAt: r.started_at, finishedAt: r.finished_at
  }
}

async function lock(c: pg.ClientBase, id: number): Promise<RunRow> {
  const { rows: [r] } = await c.query<RunRow>('SELECT * FROM import_run WHERE id = $1 FOR UPDATE', [id])
  if (!r) throw new NotFoundError(`import ${id} introuvable`)
  return r
}

/** Transaction d'un lot ; en mode « vérifier seulement », tout est exécuté, règles de la base comprises, puis annulé. */
async function inBatch<T>(t: Tenant, dryRun: boolean, work: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await t.pool.connect()
  let broken: Error | undefined
  try {
    await c.query('BEGIN')
    const result = await work(c)
    await c.query(dryRun ? 'ROLLBACK' : 'COMMIT')
    return result
  } catch (e) {
    await c.query('ROLLBACK').catch((r: Error) => { broken = r })
    throw e
  } finally {
    c.release(broken)
  }
}

async function products(t: Tenant, r: RunRow, header: string[], rows: AsyncIterable<Row>, report: Report) {
  const { model, typeAttributes, labels } = await withTenant(t, async (c) => {
    const model = await loadModel(c)
    const typeAttributes = new Map<number, Set<number>>()
    const { rows: links } = await c.query<{ document_type_id: number; attribute_id: number }>('SELECT document_type_id, attribute_id FROM document_type_attribute')
    for (const l of links) (typeAttributes.get(l.document_type_id) ?? typeAttributes.set(l.document_type_id, new Set()).get(l.document_type_id)!).add(l.attribute_id)
    const mapped = Object.values(r.mapping).flatMap((x) => ('attribute' in x ? [model.byCode.attributes.get(x.attribute)!] : []))
    return { model, typeAttributes, labels: await loadOptionLabels(c, mapped) }
  })
  const p = plan(model, header, r.mapping, r.options, typeAttributes, labels)
  const author = `import:${r.id}`
  const seen = new Map<string, number>()
  let batch: Parsed[] = []

  const flush = async () => {
    if (!batch.length) return
    const rowsOf = batch
    batch = []
    try {
      const result = await inBatch(t, r.dry_run, (c) => writeBatch(c, p, rowsOf, author))
      report.add(result.outcomes.map(([, o]) => o), result.errors)
    } catch {
      // Une règle de la base a refusé le lot : chaque ligne est rejouée seule pour isoler les fautives.
      for (const row of rowsOf) {
        try {
          const result = await inBatch(t, r.dry_run, (c) => writeBatch(c, p, [row], author))
          report.add(result.outcomes.map(([, o]) => o), result.errors)
        } catch (e) {
          report.add([], [{ line: row.line, code: row.code, message: (e as Error).message }])
        }
      }
    }
    await report.save()
    // Les produits deviennent cherchables au fil de l'import, pas seulement à la fin.
    if (!r.dry_run) kickIndexing(t)
  }

  for await (const row of rows) {
    const { parsed, errors } = parseRow(p, row)
    if (!parsed) {
      report.add([], errors)
      if (report.waiting > 1000) await report.save() // fichier très fautif : ne pas tout garder en mémoire
      continue
    }
    const previous = seen.get(parsed.code)
    if (previous !== undefined) { report.add([], [{ line: row.line, code: parsed.code, message: `code en double (déjà ligne ${previous})` }]); continue }
    seen.set(parsed.code, row.line)
    batch.push(parsed)
    if (batch.length >= BATCH) await flush()
  }
  await flush()
}

async function categories(t: Tenant, r: RunRow, header: string[], rows: AsyncIterable<Row>, report: Report) {
  const result = await inBatch(t, r.dry_run, async (c) => importCategories(c, await loadModel(c), header, r.mapping, r.options, rows))
  report.add(result.outcomes, result.errors)
}

async function valueLists(t: Tenant, r: RunRow, header: string[], rows: AsyncIterable<Row>, report: Report) {
  const result = await inBatch(t, r.dry_run, async (c) => {
    // Écriture du modèle : sous son verrou, et à partir du modèle lu après l'avoir pris.
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('pim.model'))`)
    return importOptions(c, await loadModel(c), header, r.mapping, r.options, rows)
  })
  report.add(result.outcomes, result.errors)
}

/** Compteurs et erreurs, enregistrés à chaque lot : l'avancement se suit pendant l'import. */
class Report {
  readonly counts: Counts = { rows: 0, created: 0, updated: 0, unchanged: 0, failed: 0 }
  private pending: RowError[] = []
  private stored = 0
  get waiting() { return this.pending.length }
  private readonly t: Tenant
  private readonly id: number
  constructor(t: Tenant, id: number) { this.t = t; this.id = id }

  add(outcomes: Outcome[], errors: RowError[]) {
    for (const o of outcomes) this.counts[o]++
    const failed = new Set(errors.map((e) => e.line)).size
    this.counts.failed += failed
    this.counts.rows += outcomes.length + failed
    this.pending.push(...errors)
  }

  async save() {
    const keep = this.pending.slice(0, Math.max(0, MAX_ERRORS - this.stored))
    this.pending = []
    await withTenant(this.t, async (c) => {
      if (keep.length) {
        await c.query(
          `INSERT INTO import_error (run_id, seq, line, "column", code, message)
           SELECT $1, $2 + o, l, col, code, msg FROM unnest($3::int[], $4::text[], $5::text[], $6::text[]) WITH ORDINALITY u(l, col, code, msg, o)`,
          [this.id, this.stored, keep.map((e) => e.line), keep.map((e) => e.column ?? null), keep.map((e) => e.code ?? null), keep.map((e) => e.message)])
        this.stored += keep.length
      }
      await c.query('UPDATE import_run SET counts = $2 WHERE id = $1', [this.id, this.counts])
    })
  }

  async finish(status: 'done' | 'failed', error?: string) {
    await this.save().catch(() => {})
    await withTenant(this.t, (c) => c.query('UPDATE import_run SET status = $2, error = $3, counts = $4, finished_at = now() WHERE id = $1',
      [this.id, status, error ?? null, this.counts]))
  }
}
