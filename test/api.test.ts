import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import yauzl from 'yauzl'

// L'API est compilée (décorateurs) : tout vient de dist/, pour partager les mêmes pools que l'application.
process.env.PIM_PREFIX = 'pimapi'
const exportsDir = await mkdtemp(join(tmpdir(), 'pim-api-exports-'))
process.env.PIM_EXPORTS = exportsDir
process.env.PIM_IMPORTS = join(exportsDir, 'imports')
process.env.PIM_WORKER = 'inline' // exports, imports et effacements passent par la file, traités par un worker intégré
process.env.PIM_SWEEP_MS = '200' // balayage des clients rapproché, pour le tester
// Chemin calculé : dist/ n'a pas de déclarations de types, on reprend celles des sources.
const dist = (path: string) => import(new URL(`../dist/${path}`, import.meta.url).href)
const { createApp, registeredRoutes } = await dist('api/app.js') as typeof import('../src/api/app.ts')
const { openApiDocument, responsesOf, ROUTES } = await dist('api/openapi.js') as typeof import('../src/api/openapi.ts')
const { withTenant } = await dist('db.js') as typeof import('../src/db.ts')
const { drainOutbox, reindex } = await dist('indexer.js') as typeof import('../src/indexer.ts')
const { updateProduct } = await dist('products.js') as typeof import('../src/products.ts')
const { categoryOf, productOf, seed } = await dist('seed.js') as typeof import('../src/seed.ts')
const { createToken, revokeToken } = await dist('tokens.js') as typeof import('../src/tokens.ts')

const N = 600
let app: Awaited<ReturnType<typeof createApp>>
let admin: string
let shoesOnly: string

before(async () => {
  const t = await seed({ tenant: 'api', products: N, locales: 2, extremes: 0 })
  await reindex(t)
  await withTenant(t, async (c) => {
    await c.query(`INSERT INTO access_profile (code) VALUES ('chaussures')`)
    await c.query(`INSERT INTO access_profile_category SELECT p.id, c.id FROM access_profile p, category c
                   WHERE p.code = 'chaussures' AND c.code = 'shoes'`)
  })
  admin = await createToken('api', 'admin')
  shoesOnly = await createToken('api', 'vendeur', 'chaussures')
  app = await createApp()
})
after(async () => {
  await app?.close() // attend les exports en cours, puis ferme les connexions
  await rm(exportsDir, { recursive: true })
})

/** Attend que l'outbox du client soit indexée (l'indexation suit les écritures, après la réponse). */
async function indexed() {
  const t = await (await dist('tenants.js') as typeof import('../src/tenants.ts')).openTenant('api')
  await drainOutbox(t)
}

type Call = { method?: string; url: string; body?: unknown; token?: string | null; raw?: string; type?: string }
async function call({ method = 'GET', url, body, token = admin, raw, type = 'application/json' }: Call) {
  const r = await app.inject({
    method, url: `/v1${url}`,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined || raw ? { 'content-type': type } : {}) },
    payload: raw ?? (body === undefined ? undefined : JSON.stringify(body))
  })
  const result = { status: r.statusCode, body: r.body ? (r.headers['content-type']?.includes('json') ? r.json() : r.rawPayload) : null }
  checkContract(method, url, result.status, result.body)
  return result
}

/** Chaque réponse doit correspondre à ce que la description OpenAPI annonce pour cette route et ce statut. */
function checkContract(method: string, url: string, status: number, body: unknown) {
  const path = url.split('?')[0]!
  const route = ROUTES.find((r) => r.method === method.toLowerCase() && new RegExp(`^${r.path.replace(/\{\w+\}/g, '[^/]+')}$`).test(path))
  if (!route) throw new Error(`route non décrite dans l'OpenAPI : ${method} ${path}`)
  const responses = responsesOf(route)
  if (!(status in responses)) throw new Error(`statut ${status} non décrit pour ${method} ${route.path}`)
  const expected = responses[status]!
  if (expected === null || typeof expected === 'string') return
  const r = expected.safeParse(body)
  if (!r.success) throw new Error(`réponse hors contrat pour ${method} ${route.path} (${status}) : ${r.error.message.slice(0, 500)}`)
}
const code = (n: number) => productOf(n, 2, false).code
const first = (f: (n: number) => boolean) => code(Array.from({ length: N }, (_, n) => n).find(f)!)
const isShoe = (n: number) => categoryOf(n, N)?.startsWith('shoes_') ?? false
const isTextile = (n: number) => categoryOf(n, N)?.startsWith('textile_') ?? false

test('la description OpenAPI couvre exactement les routes du serveur', async () => {
  const described = ROUTES.map((r) => `${r.method.toUpperCase()} ${r.path.replace(/\{(\w+)\}/g, ':$1')}`).sort()
  const served = [...new Set(registeredRoutes.map((r) => `${r.method} ${r.url}`))].sort()
  assert.deepEqual(served, described)
  const doc = (await call({ url: '/openapi.json', token: null })).body
  assert.equal(doc.openapi, '3.1.0')
  assert.deepEqual(doc, JSON.parse(JSON.stringify(openApiDocument())))
  // Toute référence pointe vers un composant existant.
  const refs = [...JSON.stringify(doc).matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g)].map((m) => m[1]!)
  assert.deepEqual(refs.filter((r) => !(r in doc.components.schemas)), [])
})

test("les types du front sont générés depuis la description actuelle (sinon : npm run openapi)", async () => {
  const { readFile } = await import('node:fs/promises')
  const committed = JSON.parse(await readFile(new URL('../web/openapi.json', import.meta.url), 'utf8'))
  assert.deepEqual(committed, JSON.parse(JSON.stringify(openApiDocument())))
})

test('jeton obligatoire, sauf pour la santé du service', async () => {
  assert.deepEqual(await call({ url: '/health', token: null }), { status: 200, body: { status: 'ok' } })
  assert.equal((await call({ url: '/locales', token: null })).status, 401)
  assert.equal((await call({ url: '/locales', token: 'pim_faux' })).status, 401)
  const temporary = await createToken('api', 'temporaire')
  assert.equal((await call({ url: '/locales', token: temporary })).status, 200)
  await revokeToken('api', 'temporaire')
  assert.deepEqual(await call({ url: '/locales', token: temporary }), { status: 401, body: { error: { status: 401, message: 'jeton invalide ou révoqué' } } })
})

test('modèle de données : langues, types, attributs par pages', async () => {
  const locales = (await call({ url: '/locales' })).body
  assert.deepEqual(locales.slice(0, 2), [{ code: 'en_US', fallback: null }, { code: 'fr_FR', fallback: null }])
  const types = (await call({ url: '/document-types' })).body
  assert.deepEqual(types.find((x: any) => x.code === 'rayon'), { code: 'rayon', kind: 'category', labels: {}, variantType: null, attributes: 3 })
  const shoes = (await call({ url: '/document-types/shoes' })).body
  assert.equal(shoes.attributes.length, 2000)
  assert.deepEqual(shoes.attributes[0], { code: 'color', dataType: 'option', localizable: false, filterable: true, labels: {}, rules: {}, valueType: null, group: null })
  const page1 = (await call({ url: '/attributes?limit=1000' })).body
  const page2 = (await call({ url: `/attributes?limit=1000&after=${page1.next}` })).body
  assert.equal(page1.items.length + page2.items.length, 2000)
  assert.notEqual(page1.items.at(-1).code, page2.items[0].code)
  assert.equal((await call({ url: '/document-types/inconnu' })).status, 404)
})

test("cycle de vie d'un produit : création, lecture, modification, suppression", async () => {
  const created = await call({ method: 'POST', url: '/products', body: {
    code: 'NEUF-1', type: 'shoes', category: 'shoes_1', values: { color: 'red', price: 10 }, translations: { fr_FR: { name: 'Bottes' } }
  } })
  assert.equal(created.status, 201)
  assert.deepEqual({ ...created.body, updatedAt: undefined }, {
    code: 'NEUF-1', type: 'shoes', category: 'shoes_1', categoryPath: 'pim/shoes/shoes_1', version: 1, updatedAt: undefined,
    parent: null, position: null, active: true, variants: 0,
    values: { color: 'red', price: 10 }, translations: { fr_FR: { name: 'Bottes' } }, links: {}, completeness: {}
  })
  assert.deepEqual((await call({ url: '/products/NEUF-1' })).body, created.body)

  const patched = await call({ method: 'PATCH', url: '/products/NEUF-1', body: { version: 1, values: { price: 12.5, color: null } } })
  assert.equal(patched.status, 200)
  assert.equal(patched.body.version, 2)
  assert.deepEqual(patched.body.values, { price: 12.5 })
  // Version périmée : quelqu'un a écrit entre la lecture et l'écriture.
  const stale = await call({ method: 'PATCH', url: '/products/NEUF-1', body: { version: 1, values: { price: 1 } } })
  assert.equal(stale.status, 409)
  assert.match(stale.body.error.message, /modifié entre-temps : version 2, 1 attendue/)

  assert.equal((await call({ method: 'POST', url: '/products', body: { code: 'NEUF-1', type: 'shoes' } })).status, 409)
  assert.equal((await call({ method: 'DELETE', url: '/products/NEUF-1' })).status, 204)
  assert.equal((await call({ url: '/products/NEUF-1' })).status, 404)
})

test('les règles du modèle et de la base remontent en erreurs lisibles', async () => {
  const p = first(isShoe)
  const patch = async (body: unknown) => call({ method: 'PATCH', url: `/products/${p}`, body })
  const expect = async (body: unknown, status: number, message: RegExp) => {
    const r = await patch(body)
    assert.equal(r.status, status, JSON.stringify(r.body))
    assert.match(r.body.error.message, message)
  }
  await expect({ values: { price: 'cher' } }, 422, /valeur invalide pour « price »/)
  await expect({ values: { name: 'x' } }, 422, /« name » : à écrire dans translations/)
  await expect({ values: { inconnu: 1 } }, 422, /attribut « inconnu » inconnu/)
  await expect({ translations: { xx_XX: { name: 'x' } } }, 422, /langue « xx_XX » inconnue/)
  await expect({ category: 'shoes' }, 422, /seules les feuilles reçoivent des produits/)
  await expect({ champ: 1 }, 422, /champ/)
  const bad = await call({ method: 'PATCH', url: `/products/${p}`, raw: '{"values":' })
  assert.equal(bad.status, 400)
})

test('recherche par codes, avec pagination complète et sans doublon', async () => {
  await indexed() // les écritures des tests précédents (création puis suppression) sont indexées après leur réponse
  const filter = { category: 'shoes' }
  const seen: string[] = []
  let next: string | null = null
  let total = 0
  do {
    const r: any = (await call({ method: 'POST', url: '/products/search', body: { filter, size: 100, ...(next ? { after: next } : {}) } })).body
    total = r.total
    seen.push(...r.items.map((x: any) => x.code))
    next = r.next
  } while (next)
  assert.equal(total, Array.from({ length: N }, (_, n) => n).filter(isShoe).length)
  assert.equal(seen.length, total)
  assert.equal(new Set(seen).size, total)

  const red = (await call({ method: 'POST', url: '/products/search', body: {
    filter: { all: [{ type: 'shoes' }, { attr: 'color', op: 'eq', value: 'red' }] }, size: 1000 } })).body
  const expected = Array.from({ length: N }, (_, n) => productOf(n, 2, false)).filter((x) => x.typeId === 1 && x.values[0]![1] === 'red')
  assert.deepEqual(red.items.map((x: any) => x.code).sort(), expected.map((x) => x.code).sort())
  const unknown = await call({ method: 'POST', url: '/products/search', body: { filter: { attr: 'nope', op: 'exists' } } })
  assert.equal(unknown.status, 422)
})

test('un jeton limité à une branche ne voit et ne modifie que cette branche', async () => {
  await indexed()
  const textile = first(isTextile)
  const shoe = first(isShoe)
  assert.equal((await call({ url: `/products/${textile}`, token: shoesOnly })).status, 404)
  assert.equal((await call({ method: 'PATCH', url: `/products/${textile}`, token: shoesOnly, body: { values: { price: 1 } } })).status, 404)
  assert.equal((await call({ url: `/products/${shoe}`, token: shoesOnly })).status, 200)
  const move = await call({ method: 'PATCH', url: `/products/${shoe}`, token: shoesOnly, body: { category: 'textile_1' } })
  assert.equal(move.status, 403)
  const all = (await call({ method: 'POST', url: '/products/search', token: shoesOnly, body: { size: 1 } })).body
  assert.equal(all.total, Array.from({ length: N }, (_, n) => n).filter(isShoe).length)
  assert.equal((await call({ method: 'POST', url: '/categories', token: shoesOnly, body: { code: 'x' } })).status, 403)
  assert.equal((await call({ method: 'POST', url: '/channels/web/exports', token: shoesOnly, body: {} })).status, 403)
})

test("arborescence interne : création, déplacement, attributs et règles de l'arbre", async () => {
  const created = await call({ method: 'POST', url: '/categories', body: { code: 'promo', parent: 'pim', labels: { fr_FR: 'Promo' } } })
  assert.equal(created.status, 201)
  assert.equal(created.body.path, 'pim/promo')
  const moved = await call({ method: 'PATCH', url: '/categories/promo', body: { parent: 'textile' } })
  assert.equal(moved.body.path, 'pim/textile/promo')
  assert.ok((await call({ url: '/categories' })).body.some((x: any) => x.path === 'pim/textile/promo'))

  const leafWithProducts = await call({ method: 'POST', url: '/categories', body: { code: 'sous', parent: 'shoes_1' } })
  assert.equal(leafWithProducts.status, 422)
  assert.match(leafWithProducts.body.error.message, /contient des produits/)
  assert.equal((await call({ method: 'DELETE', url: '/categories/shoes_1' })).status, 409)
  assert.equal((await call({ method: 'DELETE', url: '/categories/promo' })).status, 204)

  const named = await call({ method: 'PATCH', url: '/categories/shoes', body: { translations: { fr_FR: { name: 'Chaussures' } } } })
  assert.deepEqual(named.body.translations, { fr_FR: { name: 'Chaussures' } })
  assert.equal((await call({ method: 'PATCH', url: '/categories/shoes', body: { values: { color: 'red' } } })).status, 422)
})

test("export de canal : lancement, suivi puis téléchargement de l'archive", async () => {
  const started = await call({ method: 'POST', url: '/channels/web/exports', body: { format: 'csv', locales: ['fr_FR'], attributes: ['color'] } })
  assert.equal(started.status, 202)
  const { id } = started.body
  let status: any
  for (let i = 0; i < 300; i++) {
    status = (await call({ url: `/exports/${id}` })).body
    if (status.status !== 'queued' && status.status !== 'running') break
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.equal(status.status, 'done', JSON.stringify(status))
  assert.ok(status.report.products > 0 && status.report.nodes > 0, JSON.stringify(status.report))
  assert.equal(status.file, `/v1/exports/${id}/file`)
  const file = await call({ url: status.file.replace(/^\/v1/, '') })
  assert.equal(file.status, 200)
  const zip = await yauzl.fromBufferPromise(file.body as Buffer)
  const names: string[] = []
  for await (const entry of zip.eachEntry()) names.push(entry.fileName)
  assert.ok(names.includes('arborescence.csv') && names.includes('produits_shoes.csv'), names.join(', '))

  // Une erreur découverte après l'enregistrement est inscrite sur l'export.
  const failing = await call({ method: 'POST', url: '/channels/web/exports', body: { locales: ['xx_XX'] } })
  assert.equal(failing.status, 202)
  let report: any
  for (let i = 0; i < 100 && report?.status !== 'failed'; i++) {
    report = (await call({ url: `/exports/${failing.body.id}` })).body
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.equal(report.status, 'failed')
  assert.match(report.report.error, /langue « xx_XX »/)
  assert.equal((await call({ url: `/exports/${failing.body.id}/file` })).status, 409)
  assert.equal((await call({ method: 'POST', url: '/channels/inconnu/exports', body: {} })).status, 404)
})

test('import par l\'API : dépôt du fichier, correspondance, exécution en tâche de fond, rapport', async () => {
  const shoe = first(isShoe)
  const file = `code,price,couleur\r\nAPI-NEUF,10,red\r\n${shoe},abc,blue\r\n`
  const draft = await call({ method: 'POST', url: '/imports?kind=products&name=produits.csv', raw: file, type: 'text/csv' })
  assert.equal(draft.status, 201, JSON.stringify(draft.body))
  assert.deepEqual(draft.body.analysis.unknown, ['couleur'])
  const id = draft.body.id

  const fixed = await call({ method: 'PATCH', url: `/imports/${id}`, body: {
    options: { type: 'shoes' }, mapping: { code: { field: 'code' }, price: { attribute: 'price' }, couleur: { attribute: 'color' } } } })
  assert.equal(fixed.status, 200, JSON.stringify(fixed.body))
  assert.equal((await call({ method: 'PATCH', url: `/imports/${id}`, body: { mapping: { price: { attribute: 'price' } } } })).status, 422)

  assert.equal((await call({ method: 'POST', url: `/imports/${id}/run`, body: {} })).status, 202)
  let status: any
  for (let i = 0; i < 100; i++) {
    status = (await call({ url: `/imports/${id}` })).body
    if (status.status !== 'queued' && status.status !== 'running') break
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.equal(status.status, 'done', JSON.stringify(status))
  assert.deepEqual(status.counts, { rows: 2, created: 1, updated: 0, unchanged: 0, failed: 1 })
  assert.deepEqual(status.errors, [{ line: 3, column: 'price', code: shoe, message: 'nombre attendu : « abc »' }])
  assert.deepEqual((await call({ url: '/products/API-NEUF' })).body.values, { price: 10, color: 'red' })

  const report = await call({ url: `/imports/${id}/errors` })
  assert.equal(report.status, 200)
  assert.equal(String(report.body), `\uFEFFline,column,code,message\r\n3,price,${shoe},nombre attendu : « abc »\r\n`)

  const json = await call({ method: 'POST', url: '/imports?name=x.csv', body: { a: 1 } })
  assert.equal(json.status, 422)
  assert.equal((await call({ method: 'POST', url: '/imports?name=x.pdf', raw: 'x', type: 'text/csv' })).status, 422)
  assert.equal((await call({ method: 'POST', url: '/imports?name=x.csv', raw: file, type: 'text/csv', token: shoesOnly })).status, 403)
})

/** Attend que la recherche trouve `expected` produits ; rend le délai en ms. */
async function searchable(filter: unknown, expected: number): Promise<number> {
  const start = performance.now()
  for (;;) {
    const r = await call({ method: 'POST', url: '/products/search', body: { filter } })
    if (r.body.total === expected) return performance.now() - start
    if (performance.now() - start > 5000) assert.fail(`recherche : ${r.body.total} produit(s) au lieu de ${expected} après 5 s`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

test("la recherche suit les écritures de l'API, sans indexation manuelle", async () => {
  const fluo = { attr: 'color', op: 'eq', value: 'fluo' }
  for (const code of ['fluo', 'balayage']) assert.equal((await call({ method: 'POST', url: '/attributes/color/options', body: { code } })).status, 201)
  assert.equal((await call({ method: 'POST', url: '/products', body: { code: 'IDX-1', type: 'shoes', values: { color: 'fluo' } } })).status, 201)
  const created = await searchable(fluo, 1)
  assert.equal((await call({ method: 'PATCH', url: '/products/IDX-1', body: { values: { color: 'red' } } })).status, 200)
  await searchable(fluo, 0)
  assert.equal((await call({ method: 'PATCH', url: '/products/IDX-1', body: { values: { color: 'fluo' } } })).status, 200)
  await searchable(fluo, 1)
  assert.equal((await call({ method: 'DELETE', url: '/products/IDX-1' })).status, 204)
  await searchable(fluo, 0)
  assert.ok(created < 2000, `${created} ms`)
})

test('une écriture faite hors de l’API (CLI, autre instance) est rattrapée par le balayage', async () => {
  const t = await (await dist('tenants.js') as typeof import('../src/tenants.ts')).openTenant('api')
  const [p] = await withTenant(t, async (c) => (await c.query<{ id: number }>(
    `SELECT id FROM product WHERE document_type_id = 1 ORDER BY id LIMIT 1`)).rows)
  const colorId = await withTenant(t, async (c) => (await c.query<{ id: number }>(`SELECT id FROM attribute WHERE code = 'color'`)).rows[0]!.id)
  await updateProduct(t, Number(p!.id), 'cli', [{ attributeId: colorId, value: 'balayage' }])
  await searchable({ attr: 'color', op: 'eq', value: 'balayage' }, 1)
})

// En dernier : modifie le modèle partagé par les autres tests.
test('modifier le modèle : langues, attributs, types, et effacement des valeurs', async () => {
  const post = (url: string, body: unknown, token?: string) => call({ method: 'POST', url, body, ...(token ? { token } : {}) })
  assert.equal((await post('/locales', { code: 'es_AR' }, shoesOnly)).status, 403)
  assert.equal((await call({ method: 'DELETE', url: '/attributes/color', token: shoesOnly })).status, 403)

  // Le client de démonstration est à ses plafonds : 30 langues, 10 000 attributs, 2 000 attributs par type.
  assert.equal((await post('/locales', { code: 'es_AR' })).status, 422)
  assert.equal((await call({ method: 'DELETE', url: '/locales/ko_KR' })).status, 204)
  assert.deepEqual((await post('/locales', { code: 'es_AR', fallback: 'es_ES' })).body, { code: 'es_AR', fallback: 'es_ES' })
  assert.deepEqual((await call({ method: 'PATCH', url: '/locales/es_AR', body: { fallback: null } })).body, { code: 'es_AR', fallback: null })
  assert.equal((await post('/locales', { code: 'es_AR' })).status, 409)

  assert.equal((await post('/attributes', { code: 'eco_score', dataType: 'number' })).status, 422)
  assert.equal((await call({ method: 'DELETE', url: '/attributes/attr_10000' })).status, 204)
  const created = await post('/attributes', { code: 'eco_score', dataType: 'number', labels: { fr_FR: 'Éco-score' } })
  assert.equal(created.status, 201)
  assert.equal((await post('/attributes', { code: 'eco_score', dataType: 'number' })).status, 409)
  assert.equal((await post('/attributes', { code: 'x', dataType: 'number', unknown: 1 })).status, 422)
  assert.equal((await call({ method: 'PATCH', url: '/document-types/shoes', body: { attributes: [...(await call({ url: '/document-types/shoes' })).body.attributes.map((a: any) => a.code), 'eco_score'] } })).status, 422)

  const bags = await post('/document-types', { code: 'bags', labels: { fr_FR: 'Sacs' }, attributes: ['color', 'eco_score'] })
  assert.equal(bags.status, 201)
  assert.deepEqual(bags.body.attributes.map((a: any) => a.code), ['color', 'eco_score'])
  assert.deepEqual((await call({ url: '/attributes/eco_score' })).body.types, ['bags'])
  const patched = await call({ method: 'PATCH', url: '/attributes/eco_score', body: { labels: { fr_FR: 'Score', en_US: 'Score' } } })
  assert.deepEqual(patched.body.labels, { fr_FR: 'Score', en_US: 'Score' })

  assert.equal((await post('/products', { code: 'SAC-1', type: 'bags', values: { color: 'red', eco_score: 7 } })).status, 201)
  assert.equal((await call({ method: 'DELETE', url: '/document-types/bags' })).status, 409)
  const removed = await call({ method: 'PATCH', url: '/document-types/bags', body: { attributes: ['color'] } })
  assert.deepEqual(removed.body.attributes.map((a: any) => a.code), ['color'])
  assert.deepEqual((await call({ url: '/products/SAC-1' })).body.values, { color: 'red' })

  // L'effacement tourne en tâche de fond : la liste des purges le montre terminé.
  let purge: any
  for (let i = 0; i < 100 && purge?.status !== 'done'; i++) {
    purge = (await call({ url: '/purges' })).body.find((p: any) => /eco_score/.test(p.description))
    if (purge?.status !== 'done') await new Promise((r) => setTimeout(r, 50))
  }
  assert.equal(purge.status, 'done')
  assert.equal(purge.touched, 1)
  assert.equal((await call({ url: '/products/SAC-1' })).body.version, 2)
  assert.equal((await call({ method: 'DELETE', url: '/products/SAC-1' })).status, 204)
  assert.equal((await call({ method: 'DELETE', url: '/document-types/bags' })).status, 204)
})
