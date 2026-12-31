// Export des listes de valeurs, au format de leur import (comme le modèle « predefined_value » de l'ancien PIM) :
// une ligne par valeur, attribut puis code, libellés et descriptions par langue, liens par type de lien.
// Sert au téléchargement des listes (API) et au fichier valeurs.csv des exports de canal.
import { PassThrough, Readable } from 'node:stream'
import ExcelJS from 'exceljs'
import { withTenant, type Tenant } from './db.ts'
import { InvalidError, NotFoundError } from './errors.ts'
import { csvCell, MULTI_SEPARATOR } from './exporter.ts'
import { loadModel, type Model } from './model.ts'

type Query = <T>(sql: string, params: unknown[]) => Promise<T[]>
type OptionRow = { attribute: string; code: string; position: number; id: number; labels: Record<string, string>; descriptions: Record<string, string>; links: Record<string, string[]> }

export type OptionSheet = { header: string[]; rows: () => AsyncGenerator<unknown[][]> }

/**
 * Valeurs des attributs liste donnés (tous si null), dans l'ordre des listes, par pages. Les colonnes de liens
 * sont celles des types de lien des types de valeur de ces attributs.
 */
export function optionSheet(query: Query, model: Model, attributeIds: number[] | null, locales: string[]): OptionSheet {
  const lists = [...model.attributes.values()].filter((a) => a.options && (!attributeIds || attributeIds.includes(a.id)))
  const valueTypes = new Set(lists.map((a) => a.value_type_id).filter((x) => x !== null))
  const linkTypes = [...new Set([...model.linkTypes.values()].filter((l) => valueTypes.has(l.typeId)).map((l) => l.code))]
  const header = ['attribute', 'code', ...locales.map((l) => `label[${l}]`), ...locales.map((l) => `description[${l}]`), ...linkTypes.map((t) => `link[${t}]`)]
  const ids = lists.map((a) => a.id)
  async function* rows(): AsyncGenerator<unknown[][]> {
    let after: [string, number, number] = ['', -2147483648, 0]
    for (;;) {
      const page = await query<OptionRow>(
        `SELECT a.code AS attribute, o.code, o.position, o.id, o.labels, o.descriptions,
                coalesce((SELECT jsonb_object_agg(x.code, x.codes) FROM (
                  SELECT lt.code, array_agg(coalesce(p.code, s.code) ORDER BY l.position) AS codes FROM option_link l
                  JOIN link_type lt ON lt.id = l.link_type_id
                  LEFT JOIN product p ON p.id = l.target_product_id LEFT JOIN asset s ON s.id = l.target_asset_id
                  WHERE l.option_id = o.id GROUP BY lt.code) x), '{}') AS links
         FROM attribute_option o JOIN attribute a ON a.id = o.attribute_id
         WHERE a.id = ANY($1) AND (a.code, o.position, o.id) > ($2, $3, $4)
         ORDER BY a.code, o.position, o.id LIMIT 2000`, [ids, ...after])
      if (!page.length) return
      yield page.map((o) => [
        o.attribute, o.code, ...locales.map((l) => o.labels[l]), ...locales.map((l) => o.descriptions[l]), ...linkTypes.map((t) => o.links[t])
      ])
      const last = page.at(-1)!
      after = [last.attribute, last.position, last.id]
    }
  }
  return { header, rows }
}

/** CSV (UTF-8 avec BOM, comme nos autres exports). */
export async function* optionCsv(sheet: OptionSheet): AsyncGenerator<string> {
  const line = (cells: unknown[]) => cells.map(csvCell).join(',') + '\r\n'
  yield '\uFEFF' + line(sheet.header)
  for await (const page of sheet.rows()) yield page.map(line).join('')
}

/** Classeur Excel écrit au fil de l'eau : une feuille « valeurs ». */
export function optionXlsx(sheet: OptionSheet): Readable {
  const out = new PassThrough()
  const book = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: out, useStyles: false, useSharedStrings: false })
  const ws = book.addWorksheet('valeurs')
  ;(async () => {
    ws.addRow(sheet.header).commit()
    for await (const page of sheet.rows()) {
      for (const cells of page) ws.addRow(cells.map((v) => (Array.isArray(v) ? v.join(MULTI_SEPARATOR) : v ?? null))).commit()
    }
    ws.commit()
    await book.commit()
  })().catch((e: Error) => out.destroy(e))
  return out
}

/** Téléchargement des listes de valeurs d'un client : toutes, ou celles des attributs donnés ; toutes les langues par défaut. */
export async function openOptionExport(t: Tenant, o: { format: 'csv' | 'xlsx'; attributes?: string[]; locales?: string[] }): Promise<Readable> {
  const model = await withTenant(t, (c) => loadModel(c))
  const ids = o.attributes?.map((code) => {
    const a = model.byCode.attributes.get(code)
    if (!a) throw new NotFoundError(`attribut « ${code} » introuvable`)
    if (!a.options) throw new InvalidError(`« ${code} » n'est pas une liste de valeurs (${a.data_type})`)
    return a.id
  }) ?? null
  const locales = o.locales ?? [...model.locales.values()].map((l) => l.code)
  for (const l of locales) if (!model.byCode.locales.has(l)) throw new InvalidError(`langue « ${l} » inconnue`)
  const query: Query = async <T>(sql: string, params: unknown[]) => withTenant(t, async (c) => (await c.query(sql, params)).rows as T[])
  const sheet = optionSheet(query, model, ids, locales)
  return o.format === 'xlsx' ? optionXlsx(sheet) : Readable.from(optionCsv(sheet))
}
