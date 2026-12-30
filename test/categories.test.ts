import assert from 'node:assert/strict'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

// Préfixe propre à ce fichier : node lance les fichiers de test en parallèle.
process.env.PIM_PREFIX = 'pimcat'
const { withAdmin, withTenant } = await import('../src/db.ts')
type Tenant = import('../src/db.ts').Tenant
const { es } = await import('../src/es.ts')
const { loadAccess } = await import('../src/access.ts')
const { drainOutbox, reindex } = await import('../src/indexer.ts')
const { loadMigrations, migrateTenant, MIGRATIONS_DIR } = await import('../src/migrations.ts')
const { loadModel } = await import('../src/model.ts')
const { classifyProduct, updateProduct } = await import('../src/products.ts')
const { updateCategory } = await import('../src/categories.ts')
const { searchProducts } = await import('../src/search.ts')
const { A, categoryOf, CATEGORY_TYPE, productOf, seed } = await import('../src/seed.ts')
const { closeTenants, createTenant, dropTenant } = await import('../src/tenants.ts')

const N = 3000 // 1 200 chaussures : deux feuilles, shoes_1 et shoes_2
let t: Tenant

before(async () => {
  t = await seed({ tenant: 'cat', products: N, locales: 2, extremes: 0 })
  assert.equal(await reindex(t), N)
})
after(async () => {
  await dropTenant('ancien')
  await closeTenants()
})

const sql = <T = any>(text: string, params: unknown[] = []) => withTenant(t, async (c) => (await c.query(text, params)).rows as T[])
const categoryId = async (code: string) => (await sql<{ id: number }>('SELECT id FROM category WHERE code = $1', [code]))[0]!.id
const productId = async (n: number) => (await sql<{ id: number }>('SELECT id FROM product WHERE code = $1', [productOf(n, 2, false).code]))[0]!.id
const search = async (o: Parameters<typeof searchProducts>[2]) =>
  searchProducts(t, await withTenant(t, loadModel), { size: 10_000, ...o })
const count = (f: (n: number) => boolean) => Array.from({ length: N }, (_, n) => n).filter(f).length
/** Premier produit n° n qui vérifie f. */
const first = (f: (n: number) => boolean) => Array.from({ length: N }, (_, n) => n).find(f)!

test('un produit est indexé avec tous ses ancêtres : filtrer une branche inclut ses sous-nœuds', async () => {
  assert.equal((await search({ filter: { category: await categoryId('shoes') } })).total,
    count((n) => categoryOf(n, N)?.startsWith('shoes_') ?? false))
  assert.equal((await search({ filter: { category: await categoryId('shoes_2') } })).total, count((n) => categoryOf(n, N) === 'shoes_2'))
  assert.equal((await search({ filter: { category: await categoryId('pim') } })).total, count((n) => categoryOf(n, N) !== null))
  assert.ok(count((n) => categoryOf(n, N) === null) > 0, 'des produits non rangés existent')
})

test('seules les feuilles reçoivent des produits', async () => {
  const p = await productId(first((n) => categoryOf(n, N) === 'shoes_1'))
  await assert.rejects(classifyProduct(t, p, 'shoes', 'test'), /seules les feuilles reçoivent des produits/)
  await assert.rejects(sql(`INSERT INTO category (parent_id, code) VALUES ($1, 'sous_rayon')`, [await categoryId('shoes_1')]),
    /contient des produits : il ne peut pas recevoir de sous-nœud/)
})

test("ranger un produit le retire de son ancien nœud et laisse une trace dans l'historique", async () => {
  const p = await productId(first((n) => categoryOf(n, N) === 'shoes_1'))
  await classifyProduct(t, p, 'shoes_2', 'test')
  await drainOutbox(t)
  assert.ok((await search({ filter: { category: await categoryId('shoes_2') } })).ids.includes(p))
  assert.ok(!(await search({ filter: { category: await categoryId('shoes_1') } })).ids.includes(p))
  const [log] = await sql('SELECT author, changes FROM change_log WHERE product_id = $1 ORDER BY id DESC LIMIT 1', [p])
  assert.deepEqual(log, { author: 'test', changes: [{ category: { before: 'pim/shoes/shoes_1', after: 'pim/shoes/shoes_2' } }] })
  await classifyProduct(t, p, 'shoes_1', 'test')
})

test('un nœud accepte 1 000 produits, pas 1 001', async () => {
  await sql(`INSERT INTO category (parent_id, code) VALUES ($1, 'plein')`, [await categoryId('pim')])
  const fill = (n: number) => withTenant(t, async (c) => {
    await c.query(`UPDATE product SET category_id = (SELECT id FROM category WHERE code = 'plein')
                   WHERE id IN (SELECT id FROM product ORDER BY id LIMIT $1)`, [n])
    throw new Error('annulé')
  })
  await assert.rejects(fill(1000), /annulé/)
  await assert.rejects(fill(1001), /1000 produits par classification/)
  await sql(`DELETE FROM category WHERE code = 'plein'`)
})

test('déplacer une branche réindexe ses produits ; une boucle est refusée', async () => {
  const textile = count((n) => categoryOf(n, N)?.startsWith('textile_') ?? false)
  await drainOutbox(t) // part d'une outbox vide pour compter ce que le déplacement y ajoute
  await sql(`INSERT INTO category (parent_id, code) VALUES ($1, 'archives')`, [await categoryId('pim')])
  await sql('UPDATE category SET parent_id = $1 WHERE code = $2', [await categoryId('archives'), 'textile'])
  // Aucun appel explicite : le déplacement a remis les produits de la branche dans l'outbox.
  assert.equal((await sql<{ n: number }>('SELECT count(DISTINCT product_id) AS n FROM outbox'))[0]!.n, textile)
  await drainOutbox(t)
  assert.equal((await search({ filter: { category: await categoryId('archives') } })).total, textile)

  await assert.rejects(sql('UPDATE category SET parent_id = $1 WHERE code = $2', [await categoryId('textile_1'), 'archives']),
    /contient des produits/)
  await assert.rejects(sql('UPDATE category SET parent_id = $1 WHERE code = $2', [await categoryId('textile'), 'archives']),
    /sous lui-même ou sous un de ses descendants/)

  await sql('UPDATE category SET parent_id = $1 WHERE code = $2', [await categoryId('pim'), 'textile'])
  await sql(`DELETE FROM category WHERE code = 'archives'`)
  await drainOutbox(t)
  assert.equal((await search({ filter: { category: await categoryId('pim') } })).total, count((n) => categoryOf(n, N) !== null))
})

test('un nœud qui a des produits ou des enfants ne se supprime pas', async () => {
  await assert.rejects(sql(`DELETE FROM category WHERE code = 'shoes_1'`), /foreign key/)
  await assert.rejects(sql(`DELETE FROM category WHERE code = 'shoes'`), /foreign key/)
})

test("les attributs d'un nœud suivent son type de catégorie", async () => {
  const shoes = await categoryId('shoes')
  await updateCategory(t, shoes, [{ attributeId: A.name, localeId: 2, value: 'Chaussures' }, { attributeId: A.status, value: 'opt_3' }])
  assert.deepEqual(await sql('SELECT locale_id, values FROM category_values WHERE category_id = $1 ORDER BY locale_id', [shoes]), [
    { locale_id: 0, values: { [A.status]: 'opt_3' } }, { locale_id: 2, values: { [A.name]: 'Chaussures' } }])
  await assert.rejects(updateCategory(t, shoes, [{ attributeId: A.color, value: 'red' }]), /absent de ce type de document/)
  await assert.rejects(updateCategory(t, shoes, [{ attributeId: A.name, localeId: 2, value: 42 }]), /valeur invalide/)
  // Un type de produit ne décrit pas un nœud, et inversement.
  await assert.rejects(sql('UPDATE category SET document_type_id = 1 WHERE id = $1', [shoes]), /foreign key/)
  await assert.rejects(sql(`INSERT INTO product (document_type_id, code) VALUES ($1, 'X')`, [CATEGORY_TYPE.id]), /foreign key/)
})

test('un profil ne voit et ne modifie que les produits de ses branches', async () => {
  await sql(`INSERT INTO access_profile (code, all_categories) VALUES ('chaussures', false), ('tout', true), ('aucun', false)`)
  await sql(`INSERT INTO access_profile_category SELECT p.id, $1 FROM access_profile p WHERE p.code = 'chaussures'`, [await categoryId('shoes')])
  const access = (code: string) => withTenant(t, (c) => loadAccess(c, code))
  const shoes = await access('chaussures')

  const seen = await search({ access: shoes })
  assert.equal(seen.total, count((n) => categoryOf(n, N)?.startsWith('shoes_') ?? false))
  const inShoes = new Set((await search({ filter: { category: await categoryId('shoes') } })).ids)
  assert.ok(seen.ids.every((id) => inShoes.has(id)))
  assert.equal((await search({ access: await access('aucun') })).total, 0)
  assert.equal((await search({ access: await access('tout') })).total, N) // produits non rangés compris

  const textile = await productId(first((n) => categoryOf(n, N)?.startsWith('textile_') ?? false))
  const shoe = await productId(first((n) => categoryOf(n, N)?.startsWith('shoes_') ?? false))
  const loose = await productId(first((n) => categoryOf(n, N) === null))
  const version = async (id: number) => (await sql<{ version: number }>('SELECT version FROM product WHERE id = $1', [id]))[0]!.version
  const before = await version(textile)
  // Hors de ses branches, un produit est introuvable pour le profil : son existence ne fuit pas.
  await assert.rejects(updateProduct(t, textile, 'test', [{ attributeId: A.price, value: 1 }], shoes), /introuvable/)
  assert.equal(await version(textile), before, 'rien n\'a été écrit')
  await updateProduct(t, shoe, 'test', [{ attributeId: A.price, value: 1 }], shoes)
  await assert.rejects(classifyProduct(t, shoe, 'textile_1', 'test', shoes), /accès refusé au profil « chaussures »/)
  await assert.rejects(updateProduct(t, loose, 'test', [{ attributeId: A.price, value: 1 }], shoes), /introuvable/)
  await updateProduct(t, loose, 'test', [{ attributeId: A.price, value: 1 }], await access('tout'))
})

test("une base existante passe à l'arborescence par migration, index compris", async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pim-migrations-'))
  try {
    await copyFile(join(MIGRATIONS_DIR, '0001_initial.sql'), join(dir, '0001_initial.sql'))
    await dropTenant('ancien')
    const old = await createTenant('ancien', dir)
    await withAdmin(old.database, async (c) => {
      await c.query(`INSERT INTO document_type VALUES (1, 'shoes')`)
      await c.query(`INSERT INTO product (document_type_id, code) VALUES (1, 'P1')`)
    })
    // Index créé avec le mapping actuel ; on le ramène à l'ancien pour vérifier l'ajout du champ.
    await es('DELETE', `/${old.index}`)
    await es('PUT', `/${old.index}`, { mappings: { dynamic: 'strict', properties: { product_id: { type: 'long' } } } })

    // De la version 1 à la dernière, quelle qu'elle soit.
    const latest = (await loadMigrations()).length
    assert.deepEqual((await migrateTenant('ancien')).applied, Array.from({ length: latest - 1 }, (_, i) => i + 2))
    const mapping = await es('GET', `/${old.index}/_mapping`)
    assert.ok('category' in mapping[old.index].mappings.properties)
    const [p] = (await withAdmin(old.database, (c) => c.query('SELECT category_id, type_kind FROM product'))).rows
    assert.deepEqual(p, { category_id: null, type_kind: 'product' })
  } finally {
    await rm(dir, { recursive: true })
  }
})
