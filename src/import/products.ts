// Import de produits : création ou mise à jour par code, par lots.
// Un lot = une transaction et quelques requêtes groupées, quel que soit le nombre de valeurs.
import type pg from 'pg'
import { categoryPath, NO_LOCALE, type Attribute, type Model, type Value } from '../model.ts'
import { LINKS, replaceLinks, sameList } from '../links.ts'
import { isEmpty, parseBoolean, parseCell, parseLinks, type Mapping, type OptionLabels, type Options } from './mapping.ts'
import type { Row } from './read.ts'

export type RowError = { line: number; column?: string; code?: string; message: string }
export type Outcome = 'created' | 'updated' | 'unchanged'

type Column = { index: number; name: string }
/** Correspondance traduite en positions de colonnes, une fois pour tout le fichier. */
export type Plan = {
  code: Column; type?: Column; category?: Column
  /** Lignes de variantes : code du produit parent, état actif. */
  parent?: Column; active?: Column
  values: (Column & { attribute: Attribute; localeId: number })[]
  /** Colonnes de liens : « link[visuels] ». */
  links: (Column & { link: string })[]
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
  /** Code du produit parent : la ligne est une variante. */
  parent?: string; active?: boolean
  set: Map<number, Map<number, Value>>; erase: Map<number, Set<number>>
  /** Liens par type de lien ; une liste vide retire les liens du type (cellule vide et option « effacer »). */
  links: Map<string, string[]>
}

export function plan(model: Model, header: string[], mapping: Mapping, options: Options, typeAttributes: Map<number, Set<number>>, labels?: OptionLabels): Plan {
  const p: Plan = { code: undefined!, values: [], links: [], model, options, typeAttributes, labels, locales: [], defaultType: options.type ? model.byCode.types.get(options.type)!.id : undefined }
  for (const [name, target] of Object.entries(mapping)) {
    const index = header.indexOf(name)
    if ('link' in target) p.links.push({ index, name, link: target.link })
    else if ('attribute' in target) {
      p.values.push({ index, name, attribute: model.byCode.attributes.get(target.attribute)!, localeId: target.locale ? model.byCode.locales.get(target.locale)!.id : NO_LOCALE })
    } else if (target.field === 'code' || target.field === 'type' || target.field === 'category' || target.field === 'parent' || target.field === 'active') {
      p[target.field] = { index, name }
    }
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
  const parsed: Parsed = { line: row.line, code, set: new Map(), erase: new Map(), links: new Map() }
  const erase = p.options.emptyValues === 'erase'

  if (p.type && !isEmpty(row.cells[p.type.index] ?? null)) {
    const t = p.model.byCode.types.get(String(row.cells[p.type.index]).trim())
    if (t?.kind === 'product' || t?.kind === 'variant') parsed.typeId = t.id
    else fail(p.type.name, `type de produit ou de variante « ${row.cells[p.type.index]} » inconnu`)
  }
  if (p.parent && !isEmpty(row.cells[p.parent.index] ?? null)) parsed.parent = String(row.cells[p.parent.index]).trim()
  if (p.active && !isEmpty(row.cells[p.active.index] ?? null)) {
    try { parsed.active = parseBoolean(row.cells[p.active.index]!) } catch (e) { fail(p.active.name, (e as Error).message) }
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
  for (const l of p.links) {
    const cell = row.cells[l.index] ?? null
    if (isEmpty(cell)) { if (erase) parsed.links.set(l.link, []); continue }
    try { parsed.links.set(l.link, parseLinks(cell)) } catch (e) { fail(l.name, (e as Error).message) }
  }
  return errors.length ? { errors } : { parsed, errors }
}

type Existing = { id: number; code: string; document_type_id: number; category_id: number | null; parent_id: number | null; parent_code: string | null; position: number; active: boolean }
/** Produit parent d'une ligne de variante : en base, ou créé plus haut dans le même lot. */
type Parent = { id?: number; typeId: number; variant: boolean }

/**
 * Écrit un lot dans la transaction ouverte sur `c`. Les erreurs connues d'avance (type, attribut hors du type)
 * écartent la ligne sans gêner les autres ; une règle refusée par la base fait échouer tout le lot (à rejouer ligne à ligne).
 */
export async function writeBatch(c: pg.ClientBase, p: Plan, rows: Parsed[], author: string): Promise<{ outcomes: [Parsed, Outcome][]; errors: RowError[] }> {
  const errors: RowError[] = []
  const { rows: found } = await c.query<Existing>(
    `SELECT p.id, p.code, p.document_type_id, p.category_id, p.parent_id, pp.code AS parent_code, p.position, p.active
     FROM product p LEFT JOIN product pp ON pp.id = p.parent_id WHERE p.code = ANY($1::text[]) FOR UPDATE OF p`, [rows.map((r) => r.code)])
  const existing = new Map(found.map((r) => [r.code, r]))
  // Parents des variantes : en base (verrouillés, pour leurs positions), ou produits créés plus haut dans le lot.
  const parentCodes = [...new Set(rows.flatMap((r) => r.parent === undefined ? [] : [r.parent]))]
  const parents = new Map<string, Parent>()
  if (parentCodes.length) {
    const { rows: ps } = await c.query<{ id: number; code: string; document_type_id: number; parent_id: number | null }>(
      'SELECT id, code, document_type_id, parent_id FROM product WHERE code = ANY($1::text[]) ORDER BY id FOR UPDATE', [parentCodes])
    for (const x of ps) parents.set(x.code, { id: x.id, typeId: x.document_type_id, variant: x.parent_id !== null })
  }

  const work: { row: Parsed; ex?: Existing; typeId: number; id?: number; parent?: string }[] = []
  for (const row of rows) {
    const ex = existing.get(row.code)
    const fail = (message: string, column?: string) => errors.push({ line: row.line, code: row.code, column, message })
    const isVariant = ex ? ex.parent_id !== null : row.parent !== undefined
    if (ex && ex.parent_id === null && row.parent !== undefined) { fail(`« ${row.code} » est un produit : il ne devient pas une variante`, p.parent?.name); continue }
    if (!isVariant && row.active !== undefined) { fail('« active » est réservé aux variantes', p.active?.name); continue }
    if (isVariant && row.category != null) { fail("une variante n'est pas rangée dans l'arborescence : elle suit son produit", p.category?.name); continue }
    // Parent visé (nouvelle variante, ou rattachement à un autre produit) : il doit accepter ce type de variante.
    let expected: number | undefined
    if (row.parent !== undefined && row.parent !== ex?.parent_code) {
      const parent = parents.get(row.parent)
      const parentType = parent && p.model.types.get(parent.typeId)!
      if (!parent) { fail(`produit parent « ${row.parent} » introuvable`, p.parent?.name); continue }
      if (parent.variant) { fail(`« ${row.parent} » est une variante : une variante n'a pas de variantes`, p.parent?.name); continue }
      if (parentType!.variantTypeId === null) { fail(`le type « ${parentType!.code} » n'accepte pas de variantes`, p.parent?.name); continue }
      expected = parentType!.variantTypeId
      if (ex && ex.document_type_id !== expected) { fail(`« ${row.parent} » n'accepte pas les variantes « ${p.model.types.get(ex.document_type_id)!.code} »`, p.parent?.name); continue }
    }
    const typeId = ex?.document_type_id ?? row.typeId ?? expected ?? p.defaultType
    if (typeId === undefined) { fail('type obligatoire pour créer un produit (colonne « type » ou option « type »)'); continue }
    if (ex && row.typeId !== undefined && row.typeId !== ex.document_type_id) {
      fail(`le type d'un produit est définitif (« ${p.model.types.get(ex.document_type_id)!.code} »)`, p.type?.name)
      continue
    }
    if (!ex && expected !== undefined && typeId !== expected) {
      fail(`le type « ${p.model.types.get(parents.get(row.parent!)!.typeId)!.code} » accepte des variantes « ${p.model.types.get(expected)!.code} »`, p.type?.name)
      continue
    }
    if (!ex && !isVariant && p.model.types.get(typeId)!.kind !== 'product') { fail(`« ${p.model.types.get(typeId)!.code} » est un type de variante : colonne « parent » obligatoire`); continue }
    const allowed = p.typeAttributes.get(typeId)!
    const outside = [...[...row.set.values()].flatMap((m) => [...m.keys()]), ...[...row.erase.values()].flatMap((s) => [...s])]
      .filter((id) => !allowed.has(id))
    if (outside.length) {
      for (const id of new Set(outside)) fail(`attribut « ${p.model.attributes.get(id)!.code} » absent du type « ${p.model.types.get(typeId)!.code} »`)
      continue
    }
    work.push({ row, ex, typeId, id: ex?.id, parent: expected === undefined ? undefined : row.parent })
    // Un produit créé dans ce lot peut recevoir des variantes plus bas dans le même lot (une variante, jamais).
    if (!ex && !parents.has(row.code) && parentCodes.includes(row.code)) parents.set(row.code, { typeId, variant: isVariant })
  }

  // Liens : cibles du lot résolues d'un coup. Un produit lié doit exister, ou être créé dans ce même lot.
  const linked = [...new Set(work.flatMap((w) => [...w.row.links.values()].flat()))]
  const targets = new Map<string, { id?: number; typeId: number }>()
  const assets = new Map<string, number>()
  if (linked.length) {
    const { rows: ps } = await c.query<{ id: number; code: string; document_type_id: number }>('SELECT id, code, document_type_id FROM product WHERE code = ANY($1)', [linked])
    for (const x of ps) targets.set(x.code, { id: x.id, typeId: x.document_type_id })
    for (const w of work) if (!targets.has(w.row.code)) targets.set(w.row.code, { typeId: w.typeId })
    const { rows: as } = await c.query<{ id: number; code: string }>('SELECT id, code FROM asset WHERE code = ANY($1)', [linked])
    for (const x of as) assets.set(x.code, x.id)
  }
  const invalid = new Set<Parsed>()
  for (const w of work) {
    for (const [code, list] of w.row.links) {
      const fail = (message: string) => { errors.push({ line: w.row.line, code: w.row.code, column: `link[${code}]`, message }); invalid.add(w.row) }
      const lt = p.model.typeLinks.get(w.typeId)?.find((x) => x.code === code)
      if (!lt) { fail(`type de lien « ${code} » absent du type « ${p.model.types.get(w.typeId)!.code} »`); continue }
      if (lt.maxItems !== null && list.length > lt.maxItems) fail(`${lt.maxItems} lien(s) au plus`)
      if (lt.target === 'asset') {
        const unknown = list.filter((x) => !assets.has(x))
        if (unknown.length) fail(`média(s) introuvable(s) : ${unknown.join(', ')}`)
      } else {
        if (list.includes(w.row.code)) fail('un produit ne se lie pas à lui-même')
        const unknown = list.filter((x) => !targets.has(x))
        if (unknown.length) fail(`produit(s) introuvable(s) : ${unknown.join(', ')}`)
        const wrong = list.filter((x) => lt.targetTypeId !== null && targets.has(x) && targets.get(x)!.typeId !== lt.targetTypeId)
        if (wrong.length) fail(`${wrong.join(', ')} : pas un produit « ${p.model.types.get(lt.targetTypeId!)!.code} »`)
      }
    }
  }
  if (invalid.size) work.splice(0, work.length, ...work.filter((w) => !invalid.has(w.row)))

  // Produits d'abord, puis variantes : un parent créé dans le lot a alors son identifiant.
  const created = work.filter((w) => !w.ex)
  const positions = new Map<number, number>()
  const nextPosition = (parentId: number) => { const n = (positions.get(parentId) ?? 0) + 1; positions.set(parentId, n); return n }
  const moving = work.filter((w) => w.parent !== undefined && parents.get(w.parent)!.id !== undefined).map((w) => parents.get(w.parent!)!.id!)
  if (moving.length) {
    const { rows: max } = await c.query<{ parent_id: number; n: number }>(
      'SELECT parent_id, max(position)::int AS n FROM product WHERE parent_id = ANY($1::bigint[]) GROUP BY 1', [[...new Set(moving)]])
    for (const m of max) positions.set(Number(m.parent_id), m.n)
  }
  const place = new Map<Parsed, { parentId: number; position: number }>()
  for (const group of [created.filter((w) => w.parent === undefined), created.filter((w) => w.parent !== undefined)]) {
    if (!group.length) continue
    for (const w of group) if (w.parent !== undefined) {
      const parentId = parents.get(w.parent)!.id!
      place.set(w.row, { parentId, position: nextPosition(Number(parentId)) })
    }
    const { rows: ids } = await c.query<{ id: number; code: string }>(
      `INSERT INTO product (document_type_id, code, category_id, parent_id, position, active)
       SELECT * FROM unnest($1::int[], $2::text[], $3::int[], $4::bigint[], $5::int[], $6::boolean[]) RETURNING id, code`,
      [group.map((w) => w.typeId), group.map((w) => w.row.code), group.map((w) => w.row.category ?? null),
        group.map((w) => place.get(w.row)?.parentId ?? null), group.map((w) => place.get(w.row)?.position ?? 0), group.map((w) => w.row.active ?? true)])
    const byCode = new Map(ids.map((r) => [r.code, r.id]))
    for (const w of group) {
      w.id = byCode.get(w.row.code)!
      if (targets.has(w.row.code)) targets.get(w.row.code)!.id = w.id
      if (parents.has(w.row.code)) parents.get(w.row.code)!.id = w.id
    }
  }

  // Liens actuels des produits existants qui en reçoivent, pour ne réécrire que ce qui change.
  const currentLinks = new Map<number, Map<number, string[]>>()
  const withLinks = work.filter((w) => w.ex && w.row.links.size).map((w) => w.id)
  if (withLinks.length) {
    const { rows: ls } = await c.query<{ product_id: number; link_type_id: number; code: string }>(
      `SELECT l.product_id, l.link_type_id, coalesce(p.code, a.code) AS code FROM product_link l
       LEFT JOIN product p ON p.id = l.target_product_id LEFT JOIN asset a ON a.id = l.target_asset_id
       WHERE l.product_id = ANY($1::bigint[]) ORDER BY l.product_id, l.link_type_id, l.position`, [withLinks])
    for (const l of ls) {
      const m = currentLinks.get(Number(l.product_id)) ?? currentLinks.set(Number(l.product_id), new Map()).get(Number(l.product_id))!
      ;(m.get(l.link_type_id) ?? m.set(l.link_type_id, []).get(l.link_type_id)!).push(l.code)
    }
  }
  const linkWrites: { id: number; linkTypeId: number; target: 'product' | 'asset'; ids: number[] }[] = []

  // Valeurs actuelles des produits existants, pour ne rien réécrire d'inchangé et tenir l'historique.
  const current = new Map<number, Map<number, Record<string, Value>>>()
  const { rows: stored } = await c.query<{ product_id: number; locale_id: number; values: Record<string, Value> }>(
    'SELECT product_id, locale_id, values FROM product_values WHERE product_id = ANY($1::bigint[]) AND locale_id = ANY($2::smallint[])',
    [work.filter((w) => w.ex).map((w) => w.id), p.locales])
  for (const r of stored) (current.get(r.product_id) ?? current.set(r.product_id, new Map()).get(r.product_id)!).set(r.locale_id, r.values)

  const values: { id: number; locale: number; json: string }[] = []
  const updates: { id: number; category: number | null; parentId: number | null; position: number; active: boolean; changes: object[] }[] = []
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
    for (const [code, list] of w.row.links) {
      const lt = p.model.typeLinks.get(w.typeId)!.find((x) => x.code === code)!
      const previous = currentLinks.get(id)?.get(lt.id) ?? []
      if (sameList(previous, list)) continue
      linkWrites.push({ id, linkTypeId: lt.id, target: lt.target, ids: list.map((x) => (lt.target === 'asset' ? assets.get(x)! : targets.get(x)!.id!)) })
      history.push({ links: { type: code, before: previous, after: list } })
    }
    if (!w.ex) {
      const type = p.model.types.get(w.typeId)!.code
      const origin = w.parent !== undefined ? { type, parent: w.parent } : { type, category: categoryPath(p.model, w.row.category ?? null) }
      logs.push({ id, version: 1, changes: [{ created: origin }, ...history] })
      outcomes.push([w.row, 'created'])
      continue
    }
    const category = w.row.category === undefined ? w.ex.category_id : w.row.category
    if (category !== w.ex.category_id) history.push({ category: { before: categoryPath(p.model, w.ex.category_id), after: categoryPath(p.model, category) } })
    // Variante rattachée à un autre produit : en dernière position de celui-ci.
    let parentId = w.ex.parent_id, position = w.ex.position
    if (w.parent !== undefined) {
      parentId = parents.get(w.parent)!.id!
      position = nextPosition(Number(parentId))
      history.push({ parent: { before: w.ex.parent_code, after: w.parent } })
    }
    const active = w.row.active ?? w.ex.active
    if (active !== w.ex.active) history.push({ active: { before: w.ex.active, after: active } })
    if (!history.length) { outcomes.push([w.row, 'unchanged']); continue }
    updates.push({ id, category, parentId, position, active, changes: history })
    outcomes.push([w.row, 'updated'])
  }

  if (values.length) {
    await c.query(
      `INSERT INTO product_values (product_id, locale_id, values) SELECT * FROM unnest($1::bigint[], $2::smallint[], $3::jsonb[])
       ON CONFLICT (product_id, locale_id) DO UPDATE SET values = excluded.values`,
      [values.map((v) => v.id), values.map((v) => v.locale), values.map((v) => v.json)])
  }
  for (const l of linkWrites) await replaceLinks(c, LINKS.product, l.id, l.linkTypeId, l.target, l.ids)
  if (updates.length) {
    // Le nœud et la version changent ensemble ; les déclencheurs vérifient feuilles et plafond pour tout le lot.
    const { rows: versions } = await c.query<{ id: number; version: number }>(
      `UPDATE product p SET category_id = u.category, parent_id = u.parent, position = u.position, active = u.active, version = p.version + 1, updated_at = now()
       FROM unnest($1::bigint[], $2::int[], $3::bigint[], $4::int[], $5::boolean[]) u(id, category, parent, position, active) WHERE p.id = u.id RETURNING p.id, p.version`,
      [updates.map((u) => u.id), updates.map((u) => u.category), updates.map((u) => u.parentId), updates.map((u) => u.position), updates.map((u) => u.active)])
    const version = new Map(versions.map((v) => [v.id, v.version]))
    for (const u of updates) logs.push({ id: u.id, version: version.get(u.id)!, changes: u.changes })
    // Les variantes suivent les droits de leur produit : celles d'un produit déplacé sont réindexées.
    const moved = updates.filter((u) => u.changes.some((h) => 'category' in h)).map((u) => u.id)
    if (moved.length) await c.query('INSERT INTO outbox (product_id) SELECT id FROM product WHERE parent_id = ANY($1::bigint[])', [moved])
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
