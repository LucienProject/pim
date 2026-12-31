// Import des listes de valeurs, comme le modèle « predefined_value » de l'ancien PIM : une ligne par valeur
// (attribut liste, code), avec ses libellés et descriptions par langue, et ses liens. Une valeur absente est
// créée en fin de liste, dans l'ordre du fichier ; une valeur existante est mise à jour. Rien n'est supprimé.
import type pg from 'pg'
import { saveOption } from '../datamodel.ts'
import { InvalidError } from '../errors.ts'
import type { LinksInput } from '../links.ts'
import type { Model } from '../model.ts'
import { isEmpty, parseLinks, type Mapping, type Options } from './mapping.ts'
import type { Outcome, RowError } from './products.ts'
import type { Row } from './read.ts'

/** Au-delà, ce n'est plus un référentiel de valeurs mais une erreur de fichier. */
export const MAX_OPTION_ROWS = 200_000

type Column = { index: number; name: string }
type Columns = {
  attribute: Column; code: Column
  labels: (Column & { locale: string })[]; descriptions: (Column & { locale: string })[]; links: (Column & { link: string })[]
}

export async function importOptions(
  c: pg.ClientBase, model: Model, header: string[], mapping: Mapping, options: Options, rows: AsyncIterable<Row>
): Promise<{ outcomes: Outcome[]; errors: RowError[]; rows: number }> {
  // Appelé sous le verrou du modèle (un seul import ou une seule modification à la fois).
  const cols = compile(header, mapping)
  const attributes = new Map([...model.byCode.attributes.values()].map((a) => [a.code.toLowerCase(), a]))
  // Valeurs connues, y compris celles que crée l'import : le modèle chargé ne les voit pas.
  const known = new Map([...model.attributes.values()].filter((a) => a.options).map((a) => [a.id, new Set(a.options)]))
  const seen = new Set<string>()
  const errors: RowError[] = []
  const outcomes: Outcome[] = []
  let count = 0
  for await (const row of rows) {
    if (++count > MAX_OPTION_ROWS) throw new InvalidError(`plus de ${MAX_OPTION_ROWS} lignes : fichier refusé`)
    const text = (col: Column) => String(row.cells[col.index] ?? '').trim()
    const code = text(cols.code)
    const fail = (column: string | undefined, message: string) => errors.push({ line: row.line, column, code: code || undefined, message })
    const name = text(cols.attribute)
    const a = model.byCode.attributes.get(name) ?? attributes.get(name.toLowerCase())
    if (!name) { fail(cols.attribute.name, 'attribut manquant'); continue }
    if (!a) { fail(cols.attribute.name, `attribut « ${name} » inconnu`); continue }
    if (!a.options) { fail(cols.attribute.name, `« ${a.code} » n'est pas une liste de valeurs (${a.data_type})`); continue }
    if (!code) { fail(cols.code.name, 'code manquant'); continue }
    const key = `${a.id}|${code}`
    if (seen.has(key)) { fail(cols.code.name, `valeur « ${code} » de « ${a.code} » déjà présente plus haut dans le fichier`); continue }
    seen.add(key)

    const erase = options.emptyValues === 'erase'
    const texts = (list: (Column & { locale: string })[]) => {
      const out: Record<string, string> = {}
      for (const l of list) {
        if (!isEmpty(row.cells[l.index] ?? null)) out[l.locale] = text(l)
        else if (erase) out[l.locale] = ''
      }
      return Object.keys(out).length ? out : undefined
    }
    const links: LinksInput = {}
    let bad = false
    for (const l of cols.links) {
      const cell = row.cells[l.index] ?? null
      if (isEmpty(cell)) { if (erase) links[l.link] = []; continue }
      try { links[l.link] = parseLinks(cell) } catch (e) { fail(l.name, (e as Error).message); bad = true }
    }
    if (bad) continue

    // Un point de sauvegarde par ligne : une ligne refusée n'annule pas les autres.
    await c.query('SAVEPOINT option')
    try {
      const values = known.get(a.id)!
      outcomes.push(await saveOption(c, model, a, code, { labels: texts(cols.labels), descriptions: texts(cols.descriptions), links }, values.has(code)))
      values.add(code)
      await c.query('RELEASE SAVEPOINT option')
    } catch (e) {
      await c.query('ROLLBACK TO SAVEPOINT option')
      fail(undefined, (e as Error).message)
    }
  }
  return { outcomes, errors, rows: count }
}

function compile(header: string[], mapping: Mapping): Columns {
  const cols: Columns = { attribute: undefined!, code: undefined!, labels: [], descriptions: [], links: [] }
  for (const [name, target] of Object.entries(mapping)) {
    const index = header.indexOf(name)
    if ('link' in target) cols.links.push({ index, name, link: target.link })
    else if ('attribute' in target) continue
    else if (target.field === 'label') cols.labels.push({ index, name, locale: target.locale })
    else if (target.field === 'description') cols.descriptions.push({ index, name, locale: target.locale })
    else if (target.field === 'attribute' || target.field === 'code') cols[target.field] = { index, name }
  }
  return cols
}
