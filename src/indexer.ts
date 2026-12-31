import type pg from 'pg'
import { withTenant, type Tenant } from './db.ts'
import { es } from './es.ts'
import { completenessKey, encodeIndexed, fieldKey, sortableNumber } from './filter.ts'
import { ancestors, completenessOf, loadModel, localized, NO_LOCALE, type Model, type Value } from './model.ts'

/** category_id : nœud du produit, ou de son parent pour une variante (droits par branche). */
type Row = { id: number; document_type_id: number; version: number; category_id: number | null; parent_id: number | null; locale_id: number | null; values: Record<string, Value> | null }
type Doc = { product_id: number; type_id: number; version: number; category: number[]; parent_id?: number; f: Record<string, string | string[]> }

export function toDocument(model: Model, p: Row, values: Map<number, Record<string, Value>>, links?: Map<number, number>): Doc {
  const f: Record<string, string | string[]> = {}
  for (const [key, v] of Object.entries(values.get(NO_LOCALE) ?? {})) {
    const a = model.attributes.get(Number(key))
    if (a?.filterable && !a.localizable) f[fieldKey(a.id)] = encodeIndexed(a, v)
  }
  const translated = new Set<number>()
  for (const [localeId, record] of values) {
    if (localeId !== NO_LOCALE) for (const key of Object.keys(record)) translated.add(Number(key))
  }
  for (const id of translated) {
    const a = model.attributes.get(id)
    if (!a?.filterable || !a.localizable) continue
    for (const localeId of model.locales.keys()) {
      const v = localized(model, values, id, localeId)
      if (v !== undefined) f[fieldKey(id, localeId)] = encodeIndexed(a, v)
    }
  }
  // Taux de complétude par langue, pour filtrer (« web à 100 % en fr_FR »).
  const ratios = completenessOf(model, p.document_type_id, values, links)
  for (const c of model.completeness.get(p.document_type_id) ?? []) {
    for (const [locale, { ratio }] of Object.entries(ratios[c.code]!)) {
      f[completenessKey(c.id, model.byCode.locales.get(locale)!.id)] = sortableNumber(Math.round(ratio * 100))
    }
  }
  const category = p.category_id === null ? [] : ancestors(model, p.category_id)
  return { product_id: p.id, type_id: p.document_type_id, version: p.version, category, ...(p.parent_id === null ? {} : { parent_id: Number(p.parent_id) }), f }
}

async function documents(c: pg.ClientBase, model: Model, ids: number[]): Promise<Doc[]> {
  const { rows } = await c.query<Row>(
    `SELECT p.id, p.document_type_id, p.version, coalesce(p.category_id, pp.category_id) AS category_id, p.parent_id, v.locale_id, v.values
     FROM product p LEFT JOIN product pp ON pp.id = p.parent_id LEFT JOIN product_values v ON v.product_id = p.id
     WHERE p.id = ANY($1::bigint[]) ORDER BY p.id`, [ids])
  // Nombre de liens par type, seulement si une complétude en exige.
  const counts = new Map<number, Map<number, number>>()
  if ([...model.completeness.values()].some((list) => list.some((x) => x.links.length))) {
    const { rows: links } = await c.query<{ product_id: number; link_type_id: number; n: number }>(
      'SELECT product_id, link_type_id, count(*)::int AS n FROM product_link WHERE product_id = ANY($1::bigint[]) GROUP BY 1, 2', [ids])
    for (const l of links) (counts.get(Number(l.product_id)) ?? counts.set(Number(l.product_id), new Map()).get(Number(l.product_id))!).set(l.link_type_id, l.n)
  }
  const docs: Doc[] = []
  let current: Row | undefined
  let values = new Map<number, Record<string, Value>>()
  const flush = () => { if (current) docs.push(toDocument(model, current, values, counts.get(Number(current.id)))) }
  for (const r of rows) {
    if (r.id !== current?.id) { flush(); current = r; values = new Map() }
    if (r.locale_id !== null) values.set(r.locale_id, r.values!)
  }
  flush()
  return docs
}

async function bulk(index: string, lines: object[]): Promise<void> {
  if (!lines.length) return
  const r = await es('POST', `/${index}/_bulk`, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  // 409 : une version plus récente est déjà indexée. 404 : suppression d'un produit jamais indexé.
  const bad = r.items.map((i: any) => i.index ?? i.delete).find((i: any) => i.status >= 300 && i.status !== 409 && i.status !== 404)
  if (bad) throw new Error(`indexation refusée : ${JSON.stringify(bad).slice(0, 500)}`)
}

const put = (d: Doc) => [{ index: { _id: String(d.product_id), version: d.version, version_type: 'external_gte' } }, d]

/** Reconstruit l'index d'un client depuis PostgreSQL. */
export async function reindex(t: Tenant, workers = 3, batch = 1000): Promise<number> {
  const model = await withTenant(t, loadModel)
  const bounds = await withTenant(t, async (c) =>
    (await c.query<{ min: number | null; max: number }>('SELECT min(id), max(id) FROM product')).rows[0]!)
  if (bounds.min === null) return 0
  let next = bounds.min
  let count = 0
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next <= bounds.max) {
      const from = next
      next += batch
      const ids = Array.from({ length: batch }, (_, i) => from + i)
      const docs = await withTenant(t, (c) => documents(c, model, ids))
      await bulk(t.index, docs.flatMap(put))
      count += docs.length
    }
  }))
  await es('POST', `/${t.index}/_refresh`)
  return count
}

/** Traite l'outbox d'un client jusqu'au repère donné. Relançable : une entrée n'est effacée qu'après indexation. */
export async function drainOutbox(t: Tenant, upTo = Number.MAX_SAFE_INTEGER, timeoutMs = 60_000): Promise<number> {
  const deadline = Date.now() + timeoutMs
  let done = 0
  for (;;) {
    const taken = await withTenant(t, async (c) => {
      const { rows } = await c.query<{ id: number; product_id: number }>(
        'SELECT id, product_id FROM outbox WHERE id <= $1 ORDER BY id LIMIT 1000 FOR UPDATE SKIP LOCKED', [upTo])
      if (!rows.length) return 0
      // Modèle relu à chaque lot (cache) : une entrée écrite avec un changement du modèle (attribut devenu
      // filtrable) est indexée avec ce modèle-là, visible dans la même transaction que l'entrée.
      const model = await loadModel(c)
      const ids = [...new Set(rows.map((r) => r.product_id))]
      const docs = await documents(c, model, ids)
      const found = new Set(docs.map((d) => d.product_id))
      await bulk(t.index, [
        ...docs.flatMap(put),
        ...ids.filter((id) => !found.has(id)).map((id) => ({ delete: { _id: String(id) } }))
      ])
      await c.query('DELETE FROM outbox WHERE id = ANY($1::bigint[])', [rows.map((r) => r.id)])
      return rows.length
    })
    done += taken
    if (taken) continue
    // Rien à prendre : soit tout est traité, soit un autre indexeur détient encore des entrées.
    const left = await withTenant(t, async (c) =>
      (await c.query('SELECT 1 FROM outbox WHERE id <= $1 LIMIT 1', [upTo])).rowCount)
    if (!left) break
    if (Date.now() > deadline) throw new Error("l'index n'a pas rattrapé son retard à temps")
    await new Promise((r) => setTimeout(r, 100))
  }
  await es('POST', `/${t.index}/_refresh`)
  return done
}

const indexers = new Map<string, { again: boolean; done: Promise<number> }>()

/**
 * Indexe en tâche de fond les écritures en attente du client. Appelée après chaque écriture : un appel
 * pendant qu'une passe tourne la relance à la fin au lieu d'en démarrer une seconde, si bien qu'une rafale
 * d'écritures se regroupe en quelques passes. Rend le nombre d'entrées traitées.
 */
export function scheduleIndexing(t: Tenant): Promise<number> {
  const running = indexers.get(t.database)
  if (running) {
    running.again = true
    return running.done
  }
  const state = { again: false, done: Promise.resolve(0) }
  state.done = (async () => {
    let done = 0
    try {
      do {
        state.again = false
        done += await drainOutbox(t)
      } while (state.again)
    } finally {
      indexers.delete(t.database)
    }
    return done
  })()
  indexers.set(t.database, state)
  return state.done
}

/** Comme scheduleIndexing, sans attendre : un échec (Elasticsearch absent) est journalisé, l'outbox garde les entrées. */
export function kickIndexing(t: Tenant): void {
  scheduleIndexing(t).catch((e: Error) => console.warn(`client « ${t.code} » : indexation reportée (${e.message})`))
}

/** Une entrée attend-elle dans l'outbox ? Lecture légère, pour le balayage périodique. */
export async function hasPendingIndexing(t: Tenant): Promise<boolean> {
  return withTenant(t, async (c) => ((await c.query('SELECT 1 FROM outbox LIMIT 1')).rowCount ?? 0) > 0)
}
