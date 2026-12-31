import { once } from 'node:events'
import { finished } from 'node:stream/promises'
import type pg from 'pg'
import copy from 'pg-copy-streams'
import { withAdmin, type Tenant } from './db.ts'
import type { Filter } from './filter.ts'
import type { Attribute, DataType, Value } from './model.ts'
import { createTenant, dropTenant } from './tenants.ts'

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
    filterable: id !== A.description && (id <= 20 || id % 50 === 0), rules: {}, value_type_id: null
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

/** Liste de valeurs d'un attribut option : 20 couleurs, 200 marques, 12 valeurs ailleurs. */
export function optionsOf(a: Attribute): string[] {
  if (a.id === A.color) return [...COLORS]
  return Array.from({ length: a.id === A.brand ? 200 : 12 }, (_, i) => `opt_${i}`)
}

function valueOf(a: Attribute, r: () => number): Value {
  switch (a.data_type) {
    case 'option': return a.id === A.color ? COLORS[Math.floor(r() * 20)]! : `opt_${Math.floor(r() * (a.id === A.brand ? 200 : 12))}`
    case 'options': return [`opt_${Math.floor(r() * 12)}`]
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

/** Type de nœud de l'arborescence interne, avec ses propres attributs. */
export const CATEGORY_TYPE = { id: TYPES.length + 1, code: 'rayon', attributes: [A.name, A.description, A.status] }
/** Feuilles d'un type : environ 800 produits chacune, sous le plafond de 1 000. */
export const leavesOf = (typeId: number, products: number) => Math.max(1, Math.ceil(products * (typeId === 1 ? 0.4 : 0.15) / 800))
/** Feuille du produit n° `n`, ou null : 2 % des produits ne sont pas rangés. */
export function categoryOf(n: number, products: number): string | null {
  if (n % 50 === 49) return null
  const type = typeOf(n)
  return `${TYPES[type - 1]}_${((Math.imul(n, 2654435761) >>> 0) % leavesOf(type, products)) + 1}`
}
export const categoryPathOf = (n: number, products: number) => {
  const leaf = categoryOf(n, products)
  return leaf && `pim/${TYPES[typeOf(n) - 1]}/${leaf}`
}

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

async function model(c: pg.Client): Promise<void> {
  const parent: Record<string, number> = { fr: 2, en: 1, de: 3, es: 4, nl: 6, pt: 7 }
  await c.query('INSERT INTO locale SELECT * FROM unnest($1::smallint[], $2::text[], $3::smallint[])', [
    LOCALES.map((_, i) => i + 1), LOCALES, LOCALES.map((l, i) => (i >= 20 ? parent[l.slice(0, 2)]! : null))])
  const attributes = Array.from({ length: 10_000 }, (_, i) => attributeOf(i + 1))
  await c.query('INSERT INTO attribute SELECT * FROM unnest($1::int[], $2::text[], $3::text[], $4::bool[], $5::bool[])', [
    attributes.map((a) => a.id), attributes.map((a) => a.code), attributes.map((a) => a.data_type),
    attributes.map((a) => a.localizable), attributes.map((a) => a.filterable)])
  const lists = attributes.filter((a) => a.data_type === 'option').flatMap((a) => optionsOf(a).map((code, i) => [a.id, code, i + 1] as const))
  await c.query('INSERT INTO attribute_option (attribute_id, code, position) SELECT * FROM unnest($1::int[], $2::text[], $3::int[])',
    [lists.map((x) => x[0]), lists.map((x) => x[1]), lists.map((x) => x[2])])
  for (const [i, code] of TYPES.entries()) {
    await c.query('INSERT INTO document_type VALUES ($1, $2)', [i + 1, code])
    await c.query('INSERT INTO document_type_attribute SELECT $1, a, o FROM unnest($2::int[]) WITH ORDINALITY u(a, o)',
      [i + 1, attributesOfType(i + 1)])
  }
  await c.query(`INSERT INTO document_type (id, code, kind) VALUES ($1, $2, 'category')`, [CATEGORY_TYPE.id, CATEGORY_TYPE.code])
  await c.query('INSERT INTO document_type_attribute SELECT $1, a, o FROM unnest($2::int[]) WITH ORDINALITY u(a, o)',
    [CATEGORY_TYPE.id, CATEGORY_TYPE.attributes])
  // Identifiants écrits explicitement ci-dessus : les suivants, attribués par la base, partent après.
  for (const table of ['locale', 'attribute', 'document_type']) {
    await c.query(`SELECT setval(pg_get_serial_sequence('pim.${table}', 'id'), (SELECT max(id) FROM ${table}))`)
  }
}

/** Arborescence interne : pim > un nœud par type > feuilles. Renvoie l'identifiant de chaque nœud par code. */
async function categories(c: pg.Client, products: number): Promise<Map<string, number>> {
  const ids = new Map<string, number>()
  const add = async (code: string, parent: string | null, position: number) => {
    const { rows: [r] } = await c.query<{ id: number }>(
      `INSERT INTO category (parent_id, code, position, labels, document_type_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [parent && ids.get(parent), code, position, { fr_FR: `Rayon ${code}`, en_US: `Shelf ${code}` }, CATEGORY_TYPE.id])
    ids.set(code, r!.id)
  }
  await add('pim', null, 0)
  for (const [i, type] of TYPES.entries()) {
    await add(type, 'pim', i)
    for (let k = 1; k <= leavesOf(i + 1, products); k++) await add(`${type}_${k}`, type, k)
  }
  return ids
}

async function channel(c: pg.Client, firstId: number, products: number, categoryIds: Map<string, number>): Promise<void> {
  const channelId = (await c.query<{ id: number }>(
    `INSERT INTO channel (code) VALUES ('web') RETURNING id`)).rows[0]!.id
  let position = 0
  const node = async (code: string, parent: number | null, filter: Filter | null) =>
    (await c.query<{ id: number }>(
      `INSERT INTO channel_node (channel_id, parent_id, code, position, labels, mode, filter)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [channelId, parent, code, position++, { fr_FR: `Nœud ${code}`, en_US: `Node ${code}` }, filter ? 'dynamic' : 'manual', filter]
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
  // Branche de l'arborescence interne : les produits des feuilles textile_*, sans filtre sur leurs valeurs.
  await node('branche_textile', root, narrow(0.147, { category: categoryIds.get('textile')! }))
  // fr_BE n'est jamais rempli : ce nœud vérifie la langue de repli.
  await node('cuir_belgique', root, narrow(0.05, { attr: A.material, locale: LOCALES.indexOf('fr_BE') + 1, op: 'eq', value: 'cuir' }))
  const manual = await node('selection', root, null)
  await node('vide', root, null)
  await c.query(
    `INSERT INTO node_product SELECT $1, id, row_number() OVER (ORDER BY id DESC) FROM
       (SELECT id FROM product WHERE id >= $2 ORDER BY id LIMIT 100) p`, [manual, firstId])
}

/** Efface le client s'il existe, le recrée (base et index) et le remplit. */
export async function seed(o: SeedOptions, log: (m: string) => void = () => {}): Promise<Tenant> {
  await dropTenant(o.tenant)
  const tenant = await createTenant(o.tenant)
  await withAdmin(tenant.database, (c) => withAdmin(tenant.database, async (c2) => {
    await model(c)
    const categoryIds = await categories(c, o.products)
    const first = (await c.query<{ id: number }>('SELECT coalesce(max(id), 0) + 1 AS id FROM product')).rows[0]!.id
    // Données générées cohérentes : on évite des millions de contrôles de clé étrangère.
    for (const x of [c, c2]) await x.query('SET session_replication_role = replica')
    const products = c.query(copy.from('COPY product (id, document_type_id, code, category_id) FROM STDIN'))
    const values = c2.query(copy.from('COPY product_values (product_id, locale_id, values) FROM STDIN'))
    const done = Promise.all([finished(products), finished(values)])
    done.catch(() => {}) // l'erreur est relancée par le await final
    const send = async (s: typeof products, text: string) => { if (text && !s.write(text)) await once(s, 'drain') }
    let p = ''
    let v = ''
    for (let i = 0; i < o.products; i++) {
      const id = first + i
      const d = productOf(i, o.locales, i >= o.products - o.extremes)
      const leaf = categoryOf(i, o.products)
      p += `${id}\t${d.typeId}\t${d.code}\t${leaf === null ? '\\N' : categoryIds.get(leaf)}\n`
      // Les valeurs générées ne contiennent ni tabulation, ni retour à la ligne, ni antislash.
      for (let l = 0; l < d.values.length; l++) v += `${id}\t${l}\t${JSON.stringify(d.values[l])}\n`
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
    await c.query(`INSERT INTO product_count SELECT coalesce(document_type_id, 0), count(*) FROM product
                   GROUP BY GROUPING SETS ((), (document_type_id))`)
    if (o.products) await c.query(`SELECT setval(pg_get_serial_sequence('product', 'id'), $1)`, [first + o.products - 1])
    await channel(c, first, o.products, categoryIds)
    await c.query('ANALYZE')
  }))
  return tenant
}
