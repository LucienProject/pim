// Export des médias au format de leur import (modèle « asset » de l'ancien PIM) : une ligne par média, son fichier
// désigné par son URL dans ce PIM (PIM_PUBLIC_URL), sa description, ses valeurs et ses liens. L'import reconnaît
// ces URL et relit le fichier sur place : l'export se réimporte sans rien changer.
import { PassThrough, Readable } from 'node:stream'
import ExcelJS from 'exceljs'
import { withTenant, type Tenant } from './db.ts'
import { csvCell, MULTI_SEPARATOR } from './exporter.ts'
import { InvalidError } from './errors.ts'
import { fileUrl, listAssets, type AssetFilter } from './media.ts'
import { loadModel, NO_LOCALE, type Attribute, type Value } from './model.ts'

type Row = { id: number; code: string; values: Record<string, Record<string, Value>>; links: Record<string, string[]> }

/** Médias filtrés comme la liste (sans pages), toutes les langues par défaut ; CSV ou Excel. */
export async function openMediaExport(t: Tenant, o: AssetFilter & { format: 'csv' | 'xlsx'; locales?: string[] }): Promise<Readable> {
  const model = await withTenant(t, (c) => loadModel(c))
  const locales = o.locales ?? [...model.locales.values()].map((l) => l.code)
  for (const l of locales) if (!model.byCode.locales.has(l)) throw new InvalidError(`langue « ${l} » inconnue`)
  // Colonnes d'attributs : ceux des types de média, dans l'ordre des types puis de leurs fiches.
  const { rows: order } = await withTenant(t, (c) => c.query<{ attribute_id: number }>(
    `SELECT l.attribute_id FROM document_type_attribute l JOIN document_type d ON d.id = l.document_type_id
     WHERE d.kind = 'asset' ORDER BY d.id, l.position`))
  const attributes = [...new Map(order.map((r) => [r.attribute_id, model.attributes.get(r.attribute_id)!])).values()]
  const columns: { name: string; attribute: Attribute; locale: number }[] = attributes.flatMap((a) => a.localizable
    ? locales.map((l) => ({ name: `${a.code}[${l}]`, attribute: a, locale: model.byCode.locales.get(l)!.id }))
    : [{ name: a.code, attribute: a, locale: NO_LOCALE }])
  const linkTypes = [...new Set([...model.linkTypes.values()].filter((l) => model.types.get(l.typeId)?.kind === 'asset').map((l) => l.code))]
  const header = ['code', 'url', 'file_name', 'name', 'type', 'folder', 'tags', ...columns.map((c) => c.name), ...linkTypes.map((l) => `link[${l}]`)]

  async function* pages(): AsyncGenerator<unknown[][]> {
    let after: number | undefined
    for (;;) {
      const page = await listAssets(t, { ...o, after, limit: 500 })
      if (!page.items.length) return
      const codes = page.items.map((a) => a.code)
      const { rows } = await withTenant(t, (c) => c.query<Row>(
        `SELECT a.id, a.code,
                coalesce((SELECT jsonb_object_agg(v.locale_id::text, v.values) FROM asset_values v WHERE v.asset_id = a.id), '{}') AS values,
                coalesce((SELECT jsonb_object_agg(x.code, x.codes) FROM (
                  SELECT lt.code, array_agg(coalesce(p.code, s.code) ORDER BY l.position) AS codes FROM asset_link l JOIN link_type lt ON lt.id = l.link_type_id
                  LEFT JOIN product p ON p.id = l.target_product_id LEFT JOIN asset s ON s.id = l.target_asset_id
                  WHERE l.asset_id = a.id GROUP BY lt.code) x), '{}') AS links
         FROM asset a WHERE a.code = ANY($1)`, [codes]))
      const byCode = new Map(rows.map((r) => [r.code, r]))
      yield page.items.map((a) => {
        const r = byCode.get(a.code)!
        return [a.code, fileUrl(a.code), a.fileName, a.name, a.type, a.folder, a.tags.join(MULTI_SEPARATOR),
          ...columns.map((c) => r.values[String(c.locale)]?.[String(c.attribute.id)]), ...linkTypes.map((l) => r.links[l])]
      })
      if (!page.next) return
      after = Number(page.next)
    }
  }
  return o.format === 'xlsx' ? xlsx(header, pages) : Readable.from(csv(header, pages))
}

async function* csv(header: string[], pages: () => AsyncGenerator<unknown[][]>): AsyncGenerator<string> {
  const line = (cells: unknown[]) => cells.map(csvCell).join(',') + '\r\n'
  yield '\uFEFF' + line(header)
  for await (const page of pages()) yield page.map(line).join('')
}

function xlsx(header: string[], pages: () => AsyncGenerator<unknown[][]>): Readable {
  const out = new PassThrough()
  const book = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: out, useStyles: false, useSharedStrings: false })
  const ws = book.addWorksheet('medias')
  ;(async () => {
    ws.addRow(header).commit()
    for await (const page of pages()) for (const cells of page) ws.addRow(cells.map((v) => (Array.isArray(v) ? v.join(MULTI_SEPARATOR) : v ?? null))).commit()
    ws.commit()
    await book.commit()
  })().catch((e: Error) => out.destroy(e))
  return out
}
