// Lecture des fichiers d'import, en flux : CSV (séparateur et encodage détectés) ou XLSX (première feuille).
import { createReadStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { Transform } from 'node:stream'
import { parse } from 'csv-parse'
import ExcelJS from 'exceljs'
import { InvalidError } from '../errors.ts'

export type Format = 'csv' | 'xlsx'
/** Valeur brute d'une cellule : texte en CSV ; nombre, booléen ou date possibles en XLSX. */
export type Cell = string | number | boolean | Date | null
export type Row = { line: number; cells: Cell[] }
export type CsvFormat = { separator: string; encoding: 'utf-8' | 'windows-1252' }

const SEPARATORS = [',', ';', '\t', '|']

export function formatOf(fileName: string): Format {
  const ext = fileName.toLowerCase().split('.').pop()
  if (ext === 'csv' || ext === 'txt') return 'csv'
  if (ext === 'xlsx') return 'xlsx'
  throw new InvalidError(`format de fichier non pris en charge : « ${fileName} » (CSV ou XLSX attendu)`)
}

/** Encodage : UTF-8 s'il est valide (BOM ou non), sinon Windows-1252, fréquent dans les exports Excel. Séparateur : le plus présent en ligne 1. */
export async function detectCsv(path: string): Promise<CsvFormat> {
  const handle = await open(path)
  try {
    const buffer = Buffer.alloc(64 * 1024)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const head = buffer.subarray(0, bytesRead)
    let encoding: CsvFormat['encoding'] = 'utf-8'
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true }) // stream : un caractère coupé en fin de tampon n'est pas une erreur
    } catch {
      encoding = 'windows-1252'
    }
    const first = new TextDecoder(encoding).decode(head).split(/\r?\n/)[0] ?? ''
    const outside = first.replace(/"[^"]*"/g, '') // les séparateurs entre guillemets ne comptent pas
    const counts = SEPARATORS.map((s) => outside.split(s).length - 1)
    const best = counts.indexOf(Math.max(...counts))
    return { separator: counts[best]! > 0 ? SEPARATORS[best]! : ',', encoding }
  } finally {
    await handle.close()
  }
}

function decoder(encoding: string): Transform {
  const d = new TextDecoder(encoding)
  return new Transform({
    transform(chunk, _, done) { done(null, d.decode(chunk, { stream: true })) },
    flush(done) { done(null, d.decode()) }
  })
}

/** En-tête puis lignes. Les lignes entièrement vides sont sautées ; `line` est le numéro de ligne dans le fichier. */
export async function readSheet(path: string, format: Format, csv?: CsvFormat): Promise<{ header: string[]; rows: AsyncIterator<Row> }> {
  const rows = format === 'csv' ? csvRows(path, csv ?? await detectCsv(path)) : xlsxRows(path)
  const first = await rows.next()
  if (first.done) throw new InvalidError('fichier vide')
  const header = first.value.cells.map((c) => String(c ?? '').trim())
  if (!header.some(Boolean)) throw new InvalidError("la première ligne doit contenir les noms des colonnes")
  return { header, rows }
}

async function* csvRows(path: string, f: CsvFormat): AsyncGenerator<Row> {
  const parser = createReadStream(path).pipe(decoder(f.encoding)).pipe(parse({
    delimiter: f.separator, bom: true, relax_column_count: true, skip_empty_lines: true, info: true
  }))
  for await (const { record, info } of parser as AsyncIterable<{ record: string[]; info: { lines: number } }>) {
    yield { line: info.lines, cells: record }
  }
}

async function* xlsxRows(path: string): AsyncGenerator<Row> {
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(path, { sharedStrings: 'cache', hyperlinks: 'ignore', styles: 'cache', worksheets: 'emit' })
  for await (const sheet of reader) {
    for await (const row of sheet as AsyncIterable<ExcelJS.Row>) {
      const values = row.values as unknown[] // tableau creux, indice 1 = colonne A
      const cells: Cell[] = []
      for (let i = 1; i < values.length; i++) cells.push(cell(values[i]))
      if (cells.some((c) => c !== null && c !== '')) yield { line: row.number, cells }
    }
    return // première feuille seulement
  }
}

/** Formules, liens et textes enrichis d'Excel -> valeur simple. */
function cell(v: any): Cell {
  if (v === undefined || v === null) return null
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v instanceof Date) return v
  if ('result' in v) return cell(v.result)
  if ('richText' in v) return v.richText.map((r: { text: string }) => r.text).join('')
  if ('text' in v) return String(v.text)
  if ('error' in v) return null
  return String(v)
}
