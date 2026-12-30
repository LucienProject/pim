import { once } from 'node:events'
import { finished } from 'node:stream/promises'
import type pg from 'pg'
import copy from 'pg-copy-streams'
import { withAdmin } from './db.ts'
import type { Filter } from './filter.ts'
import type { Attribute, DataType, Value } from './model.ts'

export type SeedOptions = { tenant: string; products: number; locales: number; extremes: number }

export const A = { color: 1, brand: 2, price: 3, status: 4, launch: 5, inStock: 6, name: 7, description: 8, material: 12 } as const
export const LOCALES = ['en_US', 'fr_FR', 'de_DE', 'es_ES', 'it_IT', 'nl_NL', 'pt_PT', 'pl_PL', 'sv_SE', 'da_DK', 'fi_FI', 'cs_CZ',
  'ro_RO', 'hu_HU', 'el_GR', 'ja_JP', 'ko_KR', 'zh_CN', 'tr_TR', 'ru_RU', 'fr_BE', 'fr_CA', 'fr_CH', 'en_GB', 'en_AU', 'de_AT',
  'de_CH', 'es_MX', 'nl_BE', 'pt_BR']
const TYPES = ['shoes', 'textile', 'furniture', 'cosmetics', 'electronics']
const COMMON = 50
const SPECIFIC = 1950
const COLORS = ['red', 'blue', 'green', 'black', 'white', 'yellow', 'pink', 'grey', 'brown', 'orange',
  'purple', 'beige', 'navy', 'gold', 'silver', 'teal', 'olive', 'coral', 'ivory', 'khaki']
const WORDS = 'cuir coton laine acier verre chêne lin soie bambou liège été hiver confort léger durable souple mat brillant fin épais'.split(' ')

export function attributeOf(id: number): Attribute {
  const named = Object.entries(A).find(([, v]) => v === id)?.[0]
  const localizable = id === A.name || id === A.description || (id > 8 && id % 4 === 0)
  const fixed: Record<number, DataType> = { 1: 'option', 2: 'option', 3: 'number', 4: 'option', 5: 'date', 6: 'boolean' }
  const kinds: DataType[] = ['option', 'number', 'text', 'boolean', 'date']
  return {
    id, code: named ?? `attr_${id}`, localizable,
    data_type: fixed[id] ?? (localizable ? 'text' : kinds[id % 5]!),
    filterable: id !== A.description && (id <= 20 || id % 50 === 0)
  }
}

export function attributesOfType(typeId: number): number[] {
  const start = COMMON + (typeId - 1) * SPECIFIC
  return [...Array.from({ length: COMMON }, (_, i) => i + 1), ...Array.from({ length: SPECIFIC }, (_, i) => start + i + 1)]
}

function random(seed: number): () => number {
  let a = Math.imul(seed, 0x9e3779b1) >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), a | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const catalog = TYPES.map((_, i) => {
  const all = attributesOfType(i + 1).map(attributeOf)
  const pool = all.filter((a) => a.id > 8 && a.id !== A.material)
  return { all, plain: pool.filter((a) => !a.localizable), translated: pool.filter((a) => a.localizable) }
})

function valueOf(a: Attribute, r: () => number): Value {
  switch (a.data_type) {
    case 'option': return a.id === A.color ? COLORS[Math.floor(r() * 20)]! : `opt_${Math.floor(r() * (a.id === A.brand ? 200 : 12))}`
    case 'number': return Math.round(r() * 50_000) / 100
    case 'boolean': return r() < 0.5
    case 'date': return new Date(Date.UTC(2020, 0, 1 + Math.floor(r() * 2500))).toISOString().slice(0, 10)
    case 'text': {
      if (a.id === A.material) return WORDS[Math.floor(r() * WORDS.length)]!
      const n = a.id === A.description ? 30 : 4
      let s = WORDS[Math.floor(r() * WORDS.length)]!
      for (let i = 1; i < n; i++) s += ' ' + WORDS[Math.floor(r() * WORDS.length)]!
      return s
    }
  }
}

/** 40 % de chaussures et 15 % par autre type : à 500 000 produits, un type atteint le plafond de 200 000. */
export const typeOf = (n: number) => (n % 20 < 8 ? 1 : 2 + Math.floor(((n % 20) - 8) / 3))

/** Produit déterministe n° `n` : 80 valeurs simples et 20 valeurs traduites, ou tout pour un cas extrême. */
export function productOf(n: number, localeCount: number, extreme: boolean) {
  const r = random(n)
  const typeId = typeOf(n)
  const t = catalog[typeId - 1]!
  // Pas premier avec la taille des listes : aucun attribut n'est tiré deux fois.
  const pick = (pool: Attribute[], count: number) => {
    const from = Math.floor(r() * pool.length)
    return Array.from({ length: count }, (_, i) => pool[(from + i * 7) % pool.length]!)
  }
  const plain = extreme ? t.all.filter((a) => !a.localizable) : [...t.all.slice(0, 6), ...pick(t.plain, 74)]
  const translated = extreme ? t.all.filter((a) => a.localizable)
    : [attributeOf(A.name), attributeOf(A.description), attributeOf(A.material), ...pick(t.translated, 17)]
  const fill = (list: Attribute[]) => Object.fromEntries(list.map((a) => [a.id, valueOf(a, r)]))
  const values: Record<string, Value>[] = [fill(plain)]
  for (let l = 1; l <= (extreme ? LOCALES.length : localeCount); l++) values.push(fill(translated))
  return { typeId, code: `SKU-${String(n).padStart(8, '0')}`, values }
}

async function model(c: pg.Client, tenant: string): Promise<number> {
  const id = (await c.query<{ id: number }>('INSERT INTO tenant (code) VALUES ($1) RETURNING id', [tenant])).rows[0]!.id
  const parent: Record<string, number> = { fr: 2, en: 1, de: 3, es: 4, nl: 6, pt: 7 }
  await c.query('INSERT INTO locale SELECT $1, * FROM unnest($2::smallint[], $3::text[], $4::smallint[])', [
    id, LOCALES.map((_, i) => i + 1), LOCALES, LOCALES.map((l, i) => (i >= 20 ? parent[l.slice(0, 2)]! : null))])
  const attributes = Array.from({ length: 10_000 }, (_, i) => attributeOf(i + 1))
  await c.query('INSERT INTO attribute SELECT $1, * FROM unnest($2::int[], $3::text[], $4::text[], $5::bool[], $6::bool[])', [
    id, attributes.map((a) => a.id), attributes.map((a) => a.code), attributes.map((a) => a.data_type),
    attributes.map((a) => a.localizable), attributes.map((a) => a.filterable)])
  for (const [i, code] of TYPES.entries()) {
    await c.query('INSERT INTO document_type VALUES ($1, $2, $3)', [id, i + 1, code])
    await c.query('INSERT INTO document_type_attribute SELECT $1, $2, a, o FROM unnest($3::int[]) WITH ORDINALITY u(a, o)',
      [id, i + 1, attributesOfType(i + 1)])
  }
  return id
}

async function channel(c: pg.Client, tenantId: number, firstId: number, products: number): Promise<void> {
  const channelId = (await c.query<{ id: number }>(
    `INSERT INTO channel (tenant_id, code) VALUES ($1, 'web') RETURNING id`, [tenantId])).rows[0]!.id
  let position = 0
  const node = async (code: string, parent: number | null, filter: Filter | null) =>
    (await c.query<{ id: number }>(
      `INSERT INTO channel_node (tenant_id, channel_id, parent_id, code, position, labels, mode, filter)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [tenantId, channelId, parent, code, position++, { fr_FR: `Nœud ${code}`, en_US: `Node ${code}` }, filter ? 'dynamic' : 'manual', filter]
    )).rows[0]!.id

  // Un filtre qui viserait trop de produits est resserré par le prix pour rester sous 1 000.
  const narrow = (share: number, filter: Filter): Filter => products * share <= 400 ? filter
    : { all: [filter, { attr: A.price, op: 'between', max: 500 * 400 / (products * share) }] }

  const root = await node('catalogue', null, null)
  for (const [i, code] of TYPES.entries()) {
    const type = i + 1
    const count = products * (type === 1 ? 0.4 : 0.15)
    if (count <= 1000) {
      const id = await node(code, root, { type })
      for (const color of COLORS.slice(0, 4)) {
        await node(`${code}_${color}`, id, { all: [{ type }, { attr: A.color, op: 'eq', value: color }] })
      }
      continue
    }
    // Grand catalogue : un nœud par marque, dédoublé par disponibilité quand une marque dépasserait 700 produits.
    const id = await node(code, root, null)
    for (let b = 0; b < 200; b++) {
      const brand: Filter[] = [{ type }, { attr: A.brand, op: 'eq', value: `opt_${b}` }]
      if (count / 200 <= 700) await node(`${code}_marque_${b}`, id, { all: brand })
      else for (const stock of [true, false]) {
        await node(`${code}_marque_${b}_${stock ? 'dispo' : 'rupture'}`, id, { all: [...brand, { attr: A.inStock, op: 'eq', value: stock }] })
      }
    }
  }
  await node('petits_prix', root, { attr: A.price, op: 'between', max: Math.min(20, 500 * 400 / products) })
  await node('nouveautes', root, narrow(0.05, { all: [
    { attr: A.launch, op: 'between', min: '2026-01-01' }, { attr: A.inStock, op: 'eq', value: true },
    { not: { attr: A.status, op: 'in', value: ['opt_0', 'opt_1'] } }] }))
  // fr_BE n'est jamais rempli : ce nœud vérifie la langue de repli.
  await node('cuir_belgique', root, narrow(0.05, { attr: A.material, locale: LOCALES.indexOf('fr_BE') + 1, op: 'eq', value: 'cuir' }))
  const manual = await node('selection', root, null)
  await node('vide', root, null)
  await c.query(
    `INSERT INTO node_product SELECT $1, $2, id, row_number() OVER (ORDER BY id DESC) FROM
       (SELECT id FROM product WHERE tenant_id = $1 AND id >= $3 ORDER BY id LIMIT 100) p`, [tenantId, manual, firstId])
}

export async function seed(o: SeedOptions, log: (m: string) => void = () => {}): Promise<number> {
  return withAdmin((c) => withAdmin(async (c2) => {
    const tenantId = await model(c, o.tenant)
    const first = (await c.query<{ id: number }>('SELECT coalesce(max(id), 0) + 1 AS id FROM product')).rows[0]!.id
    // Données générées cohérentes : on évite des millions de contrôles de clé étrangère.
    for (const x of [c, c2]) await x.query('SET session_replication_role = replica')
    const products = c.query(copy.from('COPY product (id, tenant_id, document_type_id, code) FROM STDIN'))
    const values = c2.query(copy.from('COPY product_values (tenant_id, product_id, locale_id, values) FROM STDIN'))
    const done = Promise.all([finished(products), finished(values)])
    done.catch(() => {}) // l'erreur est relancée par le await final
    const send = async (s: typeof products, text: string) => { if (text && !s.write(text)) await once(s, 'drain') }
    let p = ''
    let v = ''
    for (let i = 0; i < o.products; i++) {
      const id = first + i
      const d = productOf(i, o.locales, i >= o.products - o.extremes)
      p += `${id}\t${tenantId}\t${d.typeId}\t${d.code}\n`
      // Les valeurs générées ne contiennent ni tabulation, ni retour à la ligne, ni antislash.
      for (let l = 0; l < d.values.length; l++) v += `${tenantId}\t${id}\t${l}\t${JSON.stringify(d.values[l])}\n`
      if (v.length > 1 << 20) { await send(products, p); await send(values, v); p = v = '' }
      if ((i + 1) % 100_000 === 0) log(`${i + 1} produits générés`)
    }
    await send(products, p)
    await send(values, v)
    products.end()
    values.end()
    await done
    await c.query('SET session_replication_role = origin')
    // Les déclencheurs étaient coupés : on recalcule les compteurs.
    await c.query(`INSERT INTO product_count SELECT tenant_id, coalesce(document_type_id, 0), count(*) FROM product
                   WHERE tenant_id = $1 GROUP BY GROUPING SETS ((tenant_id), (tenant_id, document_type_id))`, [tenantId])
    if (o.products) await c.query(`SELECT setval(pg_get_serial_sequence('product', 'id'), $1)`, [first + o.products - 1])
    await channel(c, tenantId, first, o.products)
    await c.query('ANALYZE')
    return tenantId
  }))
}
