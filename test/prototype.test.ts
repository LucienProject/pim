import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { after, before, test } from 'node:test'
import pg from 'pg'
import yauzl from 'yauzl'

// Préfixe distinct : annuaire, bases et index de test ne touchent jamais ceux de la démonstration.
process.env.PIM_PREFIX = 'pimtest'
const { app, server, withAdmin, withTenant } = await import('../src/db.ts')
type Tenant = import('../src/db.ts').Tenant
const { es } = await import('../src/es.ts')
const { exportChannel, csvCell } = await import('../src/exporter.ts')
const { sortableNumber } = await import('../src/filter.ts')
const { drainOutbox, reindex } = await import('../src/indexer.ts')
const { deleteProduct, updateProduct } = await import('../src/products.ts')
const { A, categoryOf, categoryPathOf, LOCALES, productOf, seed } = await import('../src/seed.ts')
const { closeTenants, createTenant, dropTenant, openTenant } = await import('../src/tenants.ts')

const N = 2000
const EXTREMES = 1
let t1: Tenant
let t2: Tenant
let dir: string

before(async () => {
  t1 = await seed({ tenant: 'un', products: N, locales: 2, extremes: EXTREMES })
  t2 = await seed({ tenant: 'deux', products: 50, locales: 2, extremes: 0 })
  assert.equal(await reindex(t1), N)
  assert.equal(await reindex(t2), 50)
  dir = await mkdtemp(join(tmpdir(), 'pim-'))
})
after(async () => {
  await closeTenants()
  if (dir) await rm(dir, { recursive: true })
})

async function unzip(path: string): Promise<Record<string, string>> {
  const zip = await yauzl.openPromise(path)
  const files: Record<string, string> = {}
  for await (const entry of zip.eachEntry()) files[entry.fileName] = (await buffer(await zip.openReadStreamPromise(entry))).toString('utf8')
  return files
}
let n = 0
async function run(options: object = {}, tenant = t1) {
  const out = join(dir, `${++n}.zip`)
  const report = await exportChannel(tenant, { channel: 'web', out, ...options })
  return { report, files: await unzip(out) }
}
const lines = (s: string) => s.replace('\uFEFF', '').trimEnd().split('\r\n').slice(1)
const members = (files: Record<string, string>, node: string) =>
  lines(files['affectations.csv']!).map((l) => l.split(',')).filter((c) => c[0] === node).map((c) => c[1]!).sort()

test("l'ordre des nombres encodés suit l'ordre numérique", () => {
  const sorted = [-1e300, -20.5, -20, -1, -0.001, 0, 0.001, 1, 9, 10, 100.5, 1e300]
  assert.deepEqual(sorted.map(sortableNumber).toSorted(), sorted.map(sortableNumber))
  assert.equal(sortableNumber(-0), sortableNumber(0))
})

test('échappement CSV', () => {
  assert.equal(csvCell('a"b,c'), '"a""b,c"')
  assert.equal(csvCell('a\nb'), '"a\nb"')
  assert.equal(csvCell(null), '')
  assert.equal(csvCell(false), 'false')
})

test('chaque nœud dynamique contient exactement les produits attendus', async () => {
  const all = Array.from({ length: N }, (_, i) => ({ ...productOf(i, 2, i >= N - EXTREMES), category: categoryOf(i, N) }))
  const expected = (f: (p: (typeof all)[number]) => boolean) => all.filter(f).map((p) => p.code).sort()
  const { report, files } = await run()

  assert.deepEqual(members(files, 'shoes'), expected((p) => p.typeId === 1))
  assert.deepEqual(members(files, 'textile_blue'), expected((p) => p.typeId === 2 && p.values[0]![A.color] === 'blue'))
  assert.deepEqual(members(files, 'petits_prix'), expected((p) => (p.values[0]![A.price] as number) <= 20))
  assert.deepEqual(members(files, 'nouveautes'), expected((p) => (p.values[0]![A.launch] as string) >= '2026-01-01'
    && p.values[0]![A.inStock] === true && !['opt_0', 'opt_1'].includes(p.values[0]![A.status] as string)))
  const frBE = LOCALES.indexOf('fr_BE') + 1
  assert.deepEqual(members(files, 'cuir_belgique'), expected((p) => (p.values[frBE] ?? p.values[2]!)[A.material] === 'cuir'))
  // Branche interne « textile » : ses produits sont rangés dans la feuille textile_1, un niveau plus bas.
  assert.deepEqual(members(files, 'branche_textile'), expected((p) => p.typeId === 2 && p.category !== null))
  assert.equal(members(files, 'selection').length, 100)
  for (const node of ['petits_prix', 'nouveautes', 'cuir_belgique', 'branche_textile']) assert.ok(members(files, node).length > 0, node)

  const tree = lines(files['arborescence.csv']!)
  assert.equal(tree.length, report.nodes)
  assert.ok(tree.some((l) => l.startsWith('vide,catalogue,catalogue/vide,1,') && l.includes(',manual,0,')), 'nœud vide présent')
  assert.ok(tree.some((l) => l.startsWith('shoes_red,shoes,catalogue/shoes/shoes_red,2,')))
  assert.equal(lines(files['affectations.csv']!).length, report.memberships)
  assert.equal(report.products, N)
})

test('chaque produit sort une seule fois, avec ses valeurs et ses langues de repli', async () => {
  const { files } = await run({ locales: ['fr_FR', 'fr_BE'], attributes: ['color', 'price', 'name'] })
  const products = Object.entries(files).filter(([f]) => f.startsWith('produits_'))
    .flatMap(([, s]) => s.trimEnd().split('\n').map((l) => JSON.parse(l)))
  assert.equal(products.length, N)
  assert.equal(new Set(products.map((p) => p.code)).size, N)
  const source = productOf(5, 2, false)
  const name = source.values[2]![A.name]
  assert.deepEqual(products.find((p) => p.code === source.code), {
    code: source.code,
    category: categoryPathOf(5, N),
    values: { color: source.values[0]![A.color], price: source.values[0]![A.price] },
    translations: { fr_FR: { name }, fr_BE: { name } }, links: {}
  })
})

test('format CSV : une colonne par attribut et par langue', async () => {
  const { files } = await run({ format: 'csv', locales: ['fr_FR', 'fr_BE'], attributes: ['color', 'name'] })
  const csv = files['produits_shoes.csv']!
  assert.equal(csv.split('\r\n')[0], '\uFEFFcode,category,color,name[fr_FR],name[fr_BE]')
  const p = productOf(5, 2, false)
  const name = p.values[2]![A.name]
  assert.ok(lines(csv).includes([p.code, 'pim/shoes/shoes_1', p.values[0]![A.color], name, name].join(',')))
})

test('une modification met à jour index, historique et différentiel', async () => {
  await run()
  const id = (code: string) => withTenant(t1, async (c) =>
    (await c.query<{ id: number }>('SELECT id FROM product WHERE code = $1', [code])).rows[0]!.id)
  const changed = productOf(8, 2, false) // textile
  const removed = productOf(7, 2, false)
  const color = changed.values[0]![A.color] === 'blue' ? 'red' : 'blue'
  const changedId = await id(changed.code)
  await updateProduct(t1, changedId, 'test', [{ attributeId: A.color, value: color }])
  await deleteProduct(t1, await id(removed.code))

  // Aucun appel explicite à l'indexeur : l'export doit rattraper le retard lui-même.
  const { report, files } = await run()
  assert.deepEqual(report.delta, { added: 0, removed: 1, modified: 1 })
  assert.deepEqual(lines(files['differentiel.csv']!).sort(), [`${changed.code},modified`, `${removed.code},removed`].sort())
  assert.ok(members(files, `textile_${color}`).includes(changed.code))
  assert.equal(report.changedDuringExport, 0)

  const { rows } = await withTenant(t1, (c) => c.query('SELECT version, author, changes FROM change_log WHERE product_id = $1', [changedId]))
  assert.deepEqual(rows, [{ version: 2, author: 'test',
    changes: [{ attributeId: A.color, localeId: 0, before: changed.values[0]![A.color], after: color }] }])
})

test('une écriture invalide ne laisse aucune trace', async () => {
  const before = await withTenant(t1, async (c) => (await c.query('SELECT id, version FROM product ORDER BY id LIMIT 1')).rows[0])
  await assert.rejects(updateProduct(t1, before.id, 'test', [
    { attributeId: A.color, value: 'red' }, { attributeId: A.price, value: 'cher' }]), /valeur invalide/)
  const after = await withTenant(t1, async (c) => (await c.query('SELECT id, version FROM product WHERE id = $1', [before.id])).rows[0])
  assert.deepEqual(after, before)
})

test('renommer un attribut ne casse ni les filtres ni les produits', async () => {
  const { report: before } = await run()
  await withTenant(t1, (c) => c.query(`UPDATE attribute SET code = 'couleur' WHERE id = $1`, [A.color]))
  try {
    const { report, files } = await run({ attributes: ['couleur'] })
    assert.equal(report.memberships, before.memberships)
    assert.match(files['produits_shoes.jsonl']!, /"couleur":"/)
  } finally {
    await withTenant(t1, (c) => c.query(`UPDATE attribute SET code = 'color' WHERE id = $1`, [A.color]))
  }
})

test("un filtre invalide bloque l'export sans laisser de fichier", async () => {
  await withTenant(t1, (c) => c.query('UPDATE attribute SET filterable = false WHERE id = $1', [A.price]))
  try {
    await assert.rejects(run(), /catalogue\/petits_prix : attribut « price » non filtrable/)
    assert.ok(!(await readdir(dir)).some((f) => f.endsWith('.partial') || f === `${n}.zip`))
    const { rows } = await withTenant(t1, (c) => c.query('SELECT status FROM export_run ORDER BY id DESC LIMIT 1'))
    assert.equal(rows[0].status, 'failed')
  } finally {
    await withTenant(t1, (c) => c.query('UPDATE attribute SET filterable = true WHERE id = $1', [A.price]))
  }
})

test("chaque client a sa base et son index, sans accès à ceux des autres", async () => {
  const { report } = await run({}, t2)
  assert.equal(report.products, 50)
  assert.notEqual(t1.database, t2.database)
  assert.notEqual(t1.index, t2.index)

  // Plus aucune colonne tenant_id : l'isolation vient de la base elle-même.
  const columns = await withTenant(t2, (c) => c.query(
    `SELECT table_name FROM information_schema.columns WHERE table_schema = 'pim' AND column_name = 'tenant_id'`))
  assert.equal(columns.rowCount, 0)

  // Chaque index contient exactement les produits de sa base.
  for (const t of [t1, t2]) {
    const n = await withTenant(t, async (c) => (await c.query<{ n: number }>('SELECT count(*) AS n FROM product')).rows[0]!.n)
    assert.equal((await es('POST', `/${t.index}/_count`)).count, n, t.code)
  }

  // Un identifiant qui n'existe que chez « un » est introuvable chez « deux ».
  const foreign = await withTenant(t1, async (c) => (await c.query('SELECT max(id) AS id FROM product')).rows[0].id)
  assert.ok(foreign > 50)
  await assert.rejects(updateProduct(t2, foreign, 'intrus', [{ attributeId: A.color, value: 'red' }]), /introuvable/)

  // L'application lit l'annuaire sans pouvoir le modifier.
  const directory = new pg.Client({ ...server, ...app, database: 'pimtest' })
  await directory.connect()
  try {
    assert.equal((await directory.query(`SELECT 1 FROM catalog.tenant WHERE code = 'deux'`)).rowCount, 1)
    await assert.rejects(directory.query(`UPDATE catalog.tenant SET database = 'pimtest_t_un' WHERE code = 'deux'`), /permission denied/)
  } finally {
    await directory.end()
  }
})

test('supprimer un client efface sa base, son index et son entrée d\'annuaire', async () => {
  await dropTenant('trois')
  const t = await createTenant('trois')
  await withTenant(t, (c) => c.query(`INSERT INTO document_type VALUES (1, 'shoes')`))
  await dropTenant('trois')
  const left = await withAdmin('postgres', (c) => c.query('SELECT 1 FROM pg_database WHERE datname = $1', [t.database]))
  assert.equal(left.rowCount, 0)
  await assert.rejects(es('GET', `/${t.index}`), /404/)
  await assert.rejects(openTenant('trois'), /introuvable/)
  await assert.rejects(createTenant('Trois!'), /code client invalide/)
})

test('les limites 30 langues, 10 000 attributs et 2 000 par type sont refusées en base', async () => {
  await assert.rejects(withTenant(t1, (c) => c.query(`INSERT INTO locale VALUES (31, 'xx_XX')`)), /30 langues/)
  await assert.rejects(withTenant(t1, (c) => c.query(
    `INSERT INTO attribute (id, code, data_type) VALUES (10001, 'trop', 'text')`)), /10000 attributs/)
  await assert.rejects(withTenant(t1, (c) => c.query('INSERT INTO document_type_attribute VALUES (1, 10000)')), /2000 attributs/)
})

test('les limites de produits, total et par type, sont refusées en base', async () => {
  const insert = (code: string, type = 1) => withTenant(t2, (c) =>
    c.query('INSERT INTO product (document_type_id, code) VALUES ($1, $2)', [type, code]))
  const counts = async () => Object.fromEntries((await withTenant(t2, (c) =>
    c.query('SELECT document_type_id AS t, n FROM product_count'))).rows.map((r) => [r.t, r.n]))
  const set = (type: number, n: number) => withAdmin(t2.database, (c) =>
    c.query('UPDATE product_count SET n = $2 WHERE document_type_id = $1', [type, n]))
  const initial = await counts()
  assert.equal(initial[0], 50)
  try {
    await insert('NEUF')
    assert.deepEqual([(await counts())[0], (await counts())[1]], [51, initial[1] + 1])
    await withTenant(t2, (c) => c.query(`DELETE FROM product WHERE code = 'NEUF'`))
    assert.deepEqual(await counts(), initial)

    await set(1, 199_999)
    // Deux créations simultanées pour une seule place : une seule doit passer.
    const results = await Promise.allSettled([insert('A'), insert('B')])
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected'])
    assert.match(String((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason), /200000 produits par type/)
    await insert('C', 2)
    await set(0, 500_000)
    await assert.rejects(insert('D', 2), /500000 produits/)
    await assert.rejects(withTenant(t2, (c) => c.query('UPDATE product_count SET n = 0')), /permission denied/)
    await assert.rejects(withTenant(t2, (c) => c.query('UPDATE product SET document_type_id = 2')), /permission denied/)
  } finally {
    await withTenant(t2, (c) => c.query(`DELETE FROM product WHERE code IN ('A', 'B', 'C')`))
    for (const [type, n] of Object.entries(initial)) await set(Number(type), n as number)
  }
})

test('une classification manuelle accepte 1 000 produits, pas 1 001', async () => {
  const fill = (count: number) => withTenant(t1, async (c) => {
    await c.query(`INSERT INTO node_product SELECT n.id, p.id FROM channel_node n,
      (SELECT id FROM product ORDER BY id LIMIT $1) p WHERE n.code = 'vide'`, [count])
    throw new Error('annulé')
  })
  await assert.rejects(fill(1000), /annulé/)
  await assert.rejects(fill(1001), /1000 produits par classification/)
})

test("une classification dynamique de plus de 1 000 produits bloque l'export", async () => {
  const set = (filter: object) => withTenant(t1, (c) =>
    c.query(`UPDATE channel_node SET filter = $1 WHERE code = 'petits_prix'`, [filter]))
  const total = await withTenant(t1, async (c) => (await c.query<{ n: number }>('SELECT count(*) AS n FROM product')).rows[0]!.n)
  try {
    await set({ attr: A.price, op: 'exists' })
    await assert.rejects(run(), new RegExp(`catalogue/petits_prix : ${total} produits`))
  } finally {
    await set({ attr: A.price, op: 'between', max: 20 })
  }
})

test("deux indexeurs simultanés vident l'outbox sans perte et le mapping reste fixe", async () => {
  const ids = await withTenant(t1, async (c) => (await c.query<{ id: number }>('SELECT id FROM product ORDER BY id LIMIT 40')).rows.map((r) => r.id))
  await withTenant(t1, (c) => c.query(`INSERT INTO attribute_option (attribute_id, code) VALUES ($1, 'opt_unique')`, [A.brand]))
  await Promise.all(ids.map((id) => updateProduct(t1, id, 'test', [{ attributeId: A.brand, value: 'opt_unique' }])))
  await Promise.all([drainOutbox(t1), drainOutbox(t1)])
  const r = await es('POST', `/${t1.index}/_count`, { query: { term: { 'f.a2': 'opt_unique' } } })
  assert.equal(r.count, 40)
  const mapping = await es('GET', `/${t1.index}/_mapping`)
  assert.deepEqual(Object.keys(mapping[t1.index].mappings.properties).sort(), ['category', 'f', 'parent_id', 'product_id', 'type_id', 'version'])
})

test("le cache du modèle suit les changements, et oublie ceux d'une transaction annulée", async () => {
  const { loadModel } = await import('../src/model.ts')
  const first = await withTenant(t1, loadModel)
  assert.equal(await withTenant(t1, loadModel), first, 'modèle inchangé : même objet, sans relecture')
  // Renommé puis annulé : le modèle lu entre-temps ne doit jamais ressortir.
  await assert.rejects(withTenant(t1, async (c) => {
    await c.query(`UPDATE attribute SET code = 'temporaire' WHERE id = $1`, [A.color])
    assert.equal((await loadModel(c)).attributes.get(A.color)!.code, 'temporaire')
    throw new Error('annulé')
  }), /annulé/)
  assert.equal((await withTenant(t1, loadModel)).attributes.get(A.color)!.code, 'color')
  // Validé : visible tout de suite, y compris par une autre connexion.
  await withTenant(t1, (c) => c.query(`UPDATE attribute SET code = 'couleur' WHERE id = $1`, [A.color]))
  try {
    assert.equal((await withTenant(t1, loadModel)).attributes.get(A.color)!.code, 'couleur')
  } finally {
    await withTenant(t1, (c) => c.query(`UPDATE attribute SET code = 'color' WHERE id = $1`, [A.color]))
  }
})
