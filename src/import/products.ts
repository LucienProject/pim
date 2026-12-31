// Import de produits : création ou mise à jour par code, par lots.
// Un lot = une transaction et quelques requêtes groupées, quel que soit le nombre de valeurs.
import type pg from 'pg'
import { categoryPath, NO_LOCALE, type Attribute, type Model, type Value } from '../model.ts'
import { isEmpty, parseCell, type Mapping, type OptionLabels, type Options } from './mapping.ts'
import type { Row } from './read.ts'

export type RowError = { line: number; column?: string; code?: string; message: string }
export type Outcome = 'created' | 'updated' | 'unchanged'

type Column = { index: number; name: string }
/** Correspondance traduite en positions de colonnes, une fois pour tout le fichier. */
export type Plan = {
  code: Column; type?: Column; category?: Column
  values: (Column & { attribute: Attribute; localeId: number })[]
  model: Model; options: Options; defaultType?: number
  labels?: OptionLabels
  /** Attributs autorisés par type de produit. */
  typeAttributes: Map<number, Set<number>>
  /** Langues à relire en base : celles du fichier et leurs langues de repli. */
  locales: number[]
}

/** Ligne lue et vérifiée. `category` : undefined = colonne absente ou vide ignorée, null = retirer de l'arborescence. */
export type Parsed = {
  line: number; code: string; typeId?: number; category?: number | null
  set: Map<number, Map<number, Value>>; erase: Map<number, Set<number>>
}

export function plan(model: Model, header: string[], mapping: Mapping, options: Options, typeAttributes: Map<number, Set<number>>, labels?: OptionLabels): Plan {
  const p: Plan = { code: undefined!, values: [], model, options, typeAttributes, labels, locales: [], defaultType: options.type ? model.byCode.types.get(options.type)!.id : undefined }
  for (const [name, target] of Object.entries(mapping)) {
    const index = header.indexOf(name)
    if ('attribute' in target) {
      p.values.push({ index, name, attribute: model.byCode.attributes.get(target.attribute)!, localeId: target.locale ? model.byCode.locales.get(target.locale)!.id : NO_LOCALE })
    } else if (target.field === 'code' || target.field === 'type' || target.field === 'category') p[target.field] = { index, name }
  }
  const locales = new Set(p.values.map((v) => v.localeId))
  for (const l of [...locales]) { const f = model.locales.get(l)?.fallback_id; if (f) locales.add(f) }
  p.locales = [...locales]
  return p
}

/** Lit une ligne ; toutes ses erreurs sont relevées, pas seulement la première. */
export function parseRow(p: Plan, row: Row): { parsed?: Parsed; errors: RowError[] } {
  const errors: RowError[] = []
  const code = String(row.cells[p.code.index] ?? '').trim()
  const fail = (column: string | undefined, message: string) => errors.push({ line: row.line, column, code: code || undefined, message })
  if (!code) fail(p.code.name, 'code manquant')
  else if (code.length > 255) fail(p.code.name, 'code trop long (255 caractères au plus)')
  const parsed: Parsed = { line: row.line, code, set: new Map(), erase: new Map() }
  const erase = p.options.emptyValues === 'erase'

  if (p.type && !isEmpty(row.cells[p.type.index] ?? null)) {
    const t = p.model.byCode.types.get(String(row.cells[p.type.index]).trim())
    if (t?.kind === 'product') parsed.typeId = t.id
    else fail(p.type.name, `type de produit « ${row.cells[p.type.index]} » inconnu`)
  }
  if (p.category) {
    const c = row.cells[p.category.index] ?? null
    if (isEmpty(c)) { if (erase) parsed.category = null }
    else {
      // Code du nœud, ou chemin complet comme dans nos exports (pim/shoes/shoes_1).
      const text = String(c).trim()
      const node = p.model.byCode.categories.get(text.split('/').pop()!)
      if (!node || (text.includes('/') && categoryPath(p.model, node.id) !== text)) fail(p.category.name, `nœud « ${text} » introuvable`)
      else parsed.category = node.id
    }
  }
  for (const v of p.values) {
    const c = row.cells[v.index] ?? null
    if (isEmpty(c)) {
      if (erase) (parsed.erase.get(v.localeId) ?? parsed.erase.set(v.localeId, new Set()).get(v.localeId)!).add(v.attribute.id)
      continue
    }
    try {
      const value = parseCell(v.attribute, c, p.options, p.labels);
      (parsed.set.get(v.localeId) ?? parsed.set.set(v.localeId, new Map()).get(v.localeId)!).set(v.attribute.id, value)
    } catch (e) {
      fail(v.name, (e as Error).message)
    }
  }
  return errors.length ? { errors } : { parsed, errors }
}

type Existing = { id: number; code: string; document_type_id: number; category_id: number | null }

/**
 * Écrit un lot dans la transaction ouverte sur `c`. Les erreurs connues d'avance (type, attribut hors du type)
 * écartent la ligne sans gêner les autres ; une règle refusée par la base fait échouer tout le lot (à rejouer ligne à ligne).
 */
export async function writeBatch(c: pg.ClientBase, p: Plan, rows: Parsed[], author: string): Promise<{ outcomes: [Parsed, Outcome][]; errors: RowError[] }> {
  const errors: RowError[] = []
  const { rows: found } = await c.query<Existing>(
    'SELECT id, code, document_type_id, category_id FROM product WHERE code = ANY($1::text[]) FOR UPDATE', [rows.map((r) => r.code)])
  const existing = new Map(found.map((r) => [r.code, r]))

  const work: { row: Parsed; ex?: Existing; typeId: number; id?: number }[] = []
  for (const row of rows) {
    const ex = existing.get(row.code)
    const typeId = ex?.document_type_id ?? row.typeId ?? p.defaultType
    const fail = (message: string, column?: string) => errors.push({ line: row.line, code: row.code, column, message })
    if (typeId === undefined) { fail('type obligatoire pour créer un produit (colonne « type » ou option « type »)'); continue }
    if (ex && row.typeId !== undefined && row.typeId !== ex.document_type_id) {
      fail(`le type d'un produit est définitif (« ${p.model.types.get(ex.document_type_id)!.code} »)`, p.type?.name)
      continue
    }
    const allowed = p.typeAttributes.get(typeId)!
    const outside = [...[...row.set.values()].flatMap((m) => [...m.keys()]), ...[...row.erase.values()].flatMap((s) => [...s])]
      .filter((id) => !allowed.has(id))
    if (outside.length) {
      for (const id of new Set(outside)) fail(`attribut « ${p.model.attributes.get(id)!.code} » absent du type « ${p.model.types.get(typeId)!.code} »`)
      continue
    }
    work.push({ row, ex, typeId, id: ex?.id })
  }

  const created = work.filter((w) => !w.ex)
  if (created.length) {
    const { rows: ids } = await c.query<{ id: number; code: string }>(
      `INSERT INTO product (document_type_id, code, category_id) SELECT * FROM unnest($1::int[], $2::text[], $3::int[]) RETURNING id, code`,
      [created.map((w) => w.typeId), created.map((w) => w.row.code), created.map((w) => w.row.category ?? null)])
    const byCode = new Map(ids.map((r) => [r.code, r.id]))
    for (const w of created) w.id = byCode.get(w.row.code)!
  }

  // Valeurs actuelles des produits existants, pour ne rien réécrire d'inchangé et tenir l'historique.
  const current = new Map<number, Map<number, Record<string, Value>>>()
  const { rows: stored } = await c.query<{ product_id: number; locale_id: number; values: Record<string, Value> }>(
    'SELECT product_id, locale_id, values FROM product_values WHERE product_id = ANY($1::bigint[]) AND locale_id = ANY($2::smallint[])',
    [work.filter((w) => w.ex).map((w) => w.id), p.locales])
  for (const r of stored) (current.get(r.product_id) ?? current.set(r.product_id, new Map()).get(r.product_id)!).set(r.locale_id, r.values)

  const values: { id: number; locale: number; json: string }[] = []
  const updates: { id: number; category: number | null; changes: object[] }[] = []
  const logs: { id: number; version: number; changes: object[] }[] = []
  const outcomes: [Parsed, Outcome][] = []
  for (const w of work) {
    const id = w.id!
    const history: object[] = []
    // Langues sans repli d'abord : la valeur de repli d'une langue est connue avant de la traiter.
    const locales = [...new Set([...w.row.set.keys(), ...w.row.erase.keys()])]
      .sort((x, y) => Number(!!p.model.locales.get(x)?.fallback_id) - Number(!!p.model.locales.get(y)?.fallback_id))
    for (const locale of locales) {
      const before = current.get(id)?.get(locale) ?? {}
      const after = { ...before }
      const fallback = p.model.locales.get(locale)?.fallback_id ?? null
      for (const [attr, value] of w.row.set.get(locale) ?? []) {
        if (same(before[attr], value)) continue
        // Valeur égale à celle de la langue de repli, sans valeur propre : la langue continue d'hériter.
        // C'est ce que contient un export (repli appliqué) : le réimporter ne fige pas l'héritage.
        if (fallback !== null && before[attr] === undefined
          && same(value, w.row.set.get(fallback)?.get(attr) ?? current.get(id)?.get(fallback)?.[attr])) continue
        history.push({ attributeId: attr, localeId: locale, before: before[attr] ?? null, after: value })
        after[attr] = value
      }
      for (const attr of w.row.erase.get(locale) ?? []) {
        if (!(attr in after)) continue
        history.push({ attributeId: attr, localeId: locale, before: after[attr]!, after: null })
        delete after[attr]
      }
      if (history.some((h: any) => h.localeId === locale)) values.push({ id, locale, json: JSON.stringify(after) })
    }
    if (!w.ex) {
      logs.push({ id, version: 1, changes: [{ created: { type: p.model.types.get(w.typeId)!.code, category: categoryPath(p.model, w.row.category ?? null) } }, ...history] })
      outcomes.push([w.row, 'created'])
      continue
    }
    const category = w.row.category === undefined ? w.ex.category_id : w.row.category
    if (category !== w.ex.category_id) history.push({ category: { before: categoryPath(p.model, w.ex.category_id), after: categoryPath(p.model, category) } })
    if (!history.length) { outcomes.push([w.row, 'unchanged']); continue }
    updates.push({ id, category, changes: history })
    outcomes.push([w.row, 'updated'])
  }

  if (values.length) {
    await c.query(
      `INSERT INTO product_values (product_id, locale_id, values) SELECT * FROM unnest($1::bigint[], $2::smallint[], $3::jsonb[])
       ON CONFLICT (product_id, locale_id) DO UPDATE SET values = excluded.values`,
      [values.map((v) => v.id), values.map((v) => v.locale), values.map((v) => v.json)])
  }
  if (updates.length) {
    // Le nœud et la version changent ensemble ; les déclencheurs vérifient feuilles et plafond pour tout le lot.
    const { rows: versions } = await c.query<{ id: number; version: number }>(
      `UPDATE product p SET category_id = u.category, version = p.version + 1, updated_at = now()
       FROM unnest($1::bigint[], $2::int[]) u(id, category) WHERE p.id = u.id RETURNING p.id, p.version`,
      [updates.map((u) => u.id), updates.map((u) => u.category)])
    const version = new Map(versions.map((v) => [v.id, v.version]))
    for (const u of updates) logs.push({ id: u.id, version: version.get(u.id)!, changes: u.changes })
  }
  if (logs.length) {
    await c.query(
      `INSERT INTO change_log (product_id, version, author, changes) SELECT l.id, l.version, $1, l.changes
       FROM unnest($2::bigint[], $3::int[], $4::jsonb[]) l(id, version, changes)`,
      [author, logs.map((l) => l.id), logs.map((l) => l.version), logs.map((l) => JSON.stringify(l.changes))])
    await c.query('INSERT INTO outbox (product_id) SELECT unnest($1::bigint[])', [logs.map((l) => l.id)])
  }
  return { outcomes, errors }
}

/** Deux valeurs égales ; un choix multiple se compare élément par élément, dans l'ordre. */
function same(a: Value | undefined, b: Value | undefined): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => x === b[i])
  return a === b
}
