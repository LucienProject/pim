import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import yauzl from 'yauzl'

// Préfixe propre à ce fichier ; l'API vient de dist/ (décorateurs), un worker intégré exécute exports et imports.
process.env.PIM_PREFIX = 'pimvar'
const dir = await mkdtemp(join(tmpdir(), 'pim-variants-'))
process.env.PIM_MEDIA = join(dir, 'media')
process.env.PIM_EXPORTS = join(dir, 'exports')
process.env.PIM_WORKER = 'inline'
process.env.PIM_SWEEP_MS = '200'
const dist = (path: string) => import(new URL(`../dist/${path}`, import.meta.url).href)
const { createApp } = await dist('api/app.js') as typeof import('../src/api/app.ts')
const { withAdmin, withTenant } = await dist('db.js') as typeof import('../src/db.ts')
const M = await dist('datamodel.js') as typeof import('../src/datamodel.ts')
const { drainOutbox } = await dist('indexer.js') as typeof import('../src/indexer.ts')
const { closeTenants, createTenant, dropTenant, openTenant } = await dist('tenants.js') as typeof import('../src/tenants.ts')
const { createToken } = await dist('tokens.js') as typeof import('../src/tokens.ts')

let app: Awaited<ReturnType<typeof createApp>>
let admin: string
let rayonA: string
let t: Awaited<ReturnType<typeof openTenant>>

before(async () => {
  await dropTenant('var')
  t = await createTenant('var')
  await M.createLocale(t, { code: 'fr_FR' })
  await M.createAttribute(t, { code: 'name', dataType: 'text', localizable: true })
  await M.createAttribute(t, { code: 'ean', dataType: 'text', localizable: false })
  await M.createAttribute(t, { code: 'size', dataType: 'option', localizable: false, filterable: true, options: [{ code: '38' }, { code: '39' }, { code: '40' }] })
  await M.createDocumentType(t, { code: 'bags', attributes: ['name'] })
  await M.createDocumentType(t, { code: 'rayon', kind: 'category' })
  admin = await createToken('var', 'admin')
  app = await createApp()
  for (const code of ['rayon_a', 'rayon_b']) assert.equal((await call({ method: 'POST', url: '/categories', body: { code } })).status, 201)
  await withTenant(t, async (c) => {
    await c.query(`INSERT INTO access_profile (code, all_categories) VALUES ('a', false)`)
    await c.query(`INSERT INTO access_profile_category SELECT p.id, c.id FROM access_profile p, category c WHERE p.code = 'a' AND c.code = 'rayon_a'`)
  })
  rayonA = await createToken('var', 'vendeur', 'a')
})
after(async () => {
  await app?.close()
  await closeTenants()
  await rm(dir, { recursive: true, force: true })
})

type Call = { method?: string; url: string; body?: unknown; raw?: Buffer; type?: string; token?: string }
async function call({ method = 'GET', url, body, raw, type = 'application/json', token = admin }: Call) {
  const r = await app.inject({
    method: method as 'GET', url: `/v1${url}`,
    headers: { authorization: `Bearer ${token}`, ...(body !== undefined || raw ? { 'content-type': type } : {}) },
    payload: raw ?? (body === undefined ? undefined : JSON.stringify(body))
  })
  return { status: r.statusCode, headers: r.headers, raw: r.rawPayload, body: r.headers['content-type']?.includes('json') ? r.json() : undefined }
}
const post = (body: object, token = admin) => call({ method: 'POST', url: '/products', body, token })
const variantCodes = async (code: string) => (await call({ url: `/products/${code}/variants` })).body.items.map((x: any) => x.code)
async function search(body: object, token = admin): Promise<string[]> {
  await drainOutbox(t)
  const r = await call({ method: 'POST', url: '/products/search', body: { size: 1000, ...body }, token })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  return r.body.items.map((x: any) => x.code).sort()
}
async function importCsv(name: string, csv: string) {
  const draft = await call({ method: 'POST', url: `/imports?kind=products&name=${name}`, raw: Buffer.from(csv), type: 'text/csv' })
  assert.equal(draft.status, 201, JSON.stringify(draft.body))
  assert.equal((await call({ method: 'POST', url: `/imports/${draft.body.id}/run`, body: {} })).status, 202)
  for (let i = 0; i < 200; i++) {
    const r = (await call({ url: `/imports/${draft.body.id}` })).body
    if (r.status !== 'queued' && r.status !== 'running') return r
    await new Promise((res) => setTimeout(res, 25))
  }
  assert.fail('import jamais terminé')
}
async function exportFiles(format: 'jsonl' | 'csv'): Promise<Record<string, string>> {
  const started = await call({ method: 'POST', url: '/channels/web/exports', body: { format } })
  assert.equal(started.status, 202, JSON.stringify(started.body))
  let run: any
  for (let i = 0; i < 200; i++) {
    run = (await call({ url: `/exports/${started.body.id}` })).body
    if (run.status !== 'queued' && run.status !== 'running') break
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.equal(run.status, 'done', JSON.stringify(run))
  const zip = await yauzl.fromBufferPromise((await call({ url: `/exports/${started.body.id}/file` })).raw)
  const files: Record<string, string> = { report: JSON.stringify(run.report) }
  for await (const entry of zip.eachEntry()) {
    const chunks: Buffer[] = []
    for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk as Buffer)
    files[entry.fileName] = Buffer.concat(chunks).toString('utf8').replace('\uFEFF', '')
  }
  return files
}

test('modèle : un type de variante, accepté par un type de produit', async () => {
  const sku = await call({ method: 'POST', url: '/document-types', body: { code: 'sku', kind: 'variant', attributes: ['size', 'ean'] } })
  assert.equal(sku.status, 201, JSON.stringify(sku.body))
  assert.deepEqual([sku.body.kind, sku.body.variantType], ['variant', null])
  const shoes = await call({ method: 'POST', url: '/document-types', body: { code: 'shoes', attributes: ['name'], variantType: 'sku' } })
  assert.equal(shoes.body.variantType, 'sku')
  const refused = async (body: object, re: RegExp) => {
    const r = await call({ method: 'POST', url: '/document-types', body })
    assert.equal(r.status, 422)
    assert.match(r.body.error.message, re)
  }
  await refused({ code: 'x1', variantType: 'bags' }, /type de variante « bags » inconnu/)
  await refused({ code: 'x2', kind: 'category', variantType: 'sku' }, /seul un type de produit accepte des variantes/)
  assert.equal((await call({ url: '/document-types' })).body.find((x: any) => x.code === 'shoes').variantType, 'sku')
  // Un type de variante utilisé ne se supprime pas.
  assert.equal((await call({ method: 'DELETE', url: '/document-types/sku' })).status, 409)
})

test('variantes : création sous un produit, positions, état actif, règles', async () => {
  assert.equal((await post({ code: 'P1', type: 'shoes', category: 'rayon_a', translations: { fr_FR: { name: 'Botte' } } })).status, 201)
  const v1 = await post({ code: 'V1', parent: 'P1', values: { size: '38', ean: '111' } })
  assert.equal(v1.status, 201, JSON.stringify(v1.body))
  assert.deepEqual([v1.body.type, v1.body.parent, v1.body.position, v1.body.active, v1.body.category], ['sku', 'P1', 1, true, null])
  const v2 = await post({ code: 'V2', type: 'sku', parent: 'P1', active: false, values: { size: '39' } })
  assert.deepEqual([v2.body.position, v2.body.active], [2, false])
  const p1 = (await call({ url: '/products/P1' })).body
  assert.deepEqual([p1.variants, p1.parent, p1.position], [2, null, null])

  const refused = async (body: object, re: RegExp) => {
    const r = await post(body)
    assert.equal(r.status, 422, JSON.stringify(r.body))
    assert.match(r.body.error.message, re)
  }
  await refused({ code: 'X', parent: 'P1', type: 'bags' }, /accepte des variantes « sku », pas « bags »/)
  await refused({ code: 'X', parent: 'P1', category: 'rayon_a' }, /une variante n'est pas rangée/)
  await refused({ code: 'X', parent: 'V1' }, /« V1 » est une variante/)
  await refused({ code: 'X', type: 'sku' }, /type de produit « sku » inconnu/)
  await refused({ code: 'X', type: 'shoes', active: false }, /réservé aux variantes/)
  assert.equal((await post({ code: 'B1', type: 'bags' })).status, 201)
  await refused({ code: 'X', parent: 'B1' }, /le type « bags » n'accepte pas de variantes/)
  assert.equal((await post({ code: 'X', parent: 'INCONNU' })).status, 404)
  // Une variante n'a pas d'attributs du produit : ceux de son type seulement.
  await refused({ code: 'X', parent: 'P1', translations: { fr_FR: { name: 'non' } } }, /« name » absent de ce type/)

  const patched = await call({ method: 'PATCH', url: '/products/V2', body: { active: true, values: { ean: '222' } } })
  assert.deepEqual([patched.status, patched.body.active, patched.body.version], [200, true, 2])
  assert.equal((await call({ method: 'PATCH', url: '/products/V2', body: { category: 'rayon_a' } })).status, 422)
  assert.equal((await call({ method: 'PATCH', url: '/products/P1', body: { active: false } })).status, 422)
  const history = await withTenant(t, async (c) => (await c.query(
    `SELECT changes FROM change_log WHERE product_id = (SELECT id FROM product WHERE code = 'V2') ORDER BY id`)).rows.map((r) => r.changes))
  assert.deepEqual(history[0][0], { created: { type: 'sku', parent: 'P1' } })
  assert.deepEqual(history[1].find((h: any) => h.active), { active: { before: false, after: true } })
})

test('ordre des variantes : celles données passent en tête, les autres suivent', async () => {
  await post({ code: 'V3', parent: 'P1', values: { size: '40' } })
  assert.deepEqual(await variantCodes('P1'), ['V1', 'V2', 'V3'])
  const r = await call({ method: 'PUT', url: '/products/P1/variants/order', body: { codes: ['V3', 'V1'] } })
  assert.deepEqual(r.body, ['V3', 'V1', 'V2'])
  const list = (await call({ url: '/products/P1/variants' })).body
  assert.deepEqual([list.total, list.items.map((x: any) => [x.code, x.position])], [3, [['V3', 1], ['V1', 2], ['V2', 3]]])
  assert.equal(list.items[0].values.size, '40')
  // Une page à la fois.
  assert.deepEqual((await call({ url: '/products/P1/variants?offset=1&limit=1' })).body.items.map((x: any) => x.code), ['V1'])
  assert.equal((await call({ method: 'PUT', url: '/products/P1/variants/order', body: { codes: ['V9'] } })).status, 422)
  assert.equal((await call({ url: '/products/V1/variants' })).status, 422)
})

test('recherche : produits par défaut, variantes sur demande, droits du produit parent', async () => {
  await post({ code: 'P2', type: 'shoes', category: 'rayon_b' })
  await post({ code: 'W1', parent: 'P2' })
  assert.deepEqual(await search({}), ['B1', 'P1', 'P2'])
  assert.deepEqual(await search({ kind: 'variant' }), ['V1', 'V2', 'V3', 'W1'])
  assert.deepEqual(await search({ kind: 'all', filter: { attr: 'size', op: 'eq', value: '38' } }), ['V1'])
  const found = (await call({ method: 'POST', url: '/products/search', body: { kind: 'variant', filter: { type: 'sku' }, size: 1 } })).body
  assert.deepEqual([found.total, found.items[0].parent], [4, 'P1'])

  // Profil limité au rayon A : il voit et modifie les variantes de ses produits, pas les autres.
  assert.deepEqual(await search({ kind: 'variant' }, rayonA), ['V1', 'V2', 'V3'])
  assert.equal((await call({ url: '/products/V1', token: rayonA })).status, 200)
  assert.equal((await call({ url: '/products/W1', token: rayonA })).status, 404)
  assert.equal((await post({ code: 'W2', parent: 'P2' }, rayonA)).status, 404)
  assert.equal((await call({ method: 'PATCH', url: '/products/V1', token: rayonA, body: { values: { ean: '112' } } })).status, 200)
  // Le produit change de rayon : ses variantes suivent, dans l'index aussi.
  await call({ method: 'PATCH', url: '/products/P1', body: { category: 'rayon_b' } })
  assert.deepEqual(await search({ kind: 'variant' }, rayonA), [])
  await call({ method: 'PATCH', url: '/products/P1', body: { category: 'rayon_a' } })
})

test('rattacher une variante à un autre produit, puis supprimer un produit et ses variantes', async () => {
  const moved = await call({ method: 'PATCH', url: '/products/W1', body: { parent: 'P1' } })
  assert.deepEqual([moved.status, moved.body.parent, moved.body.position], [200, 'P1', 4])
  assert.equal((await call({ method: 'PATCH', url: '/products/W1', body: { parent: 'B1' } })).status, 422)
  await call({ method: 'PATCH', url: '/products/W1', body: { parent: 'P2' } })

  // Un lien vers une variante, retiré quand elle disparaît avec son produit.
  await call({ method: 'PATCH', url: '/document-types/bags', body: { linkTypes: [{ code: 'tailles', target: 'product', targetType: 'sku' }] } })
  const linked = await call({ method: 'PATCH', url: '/products/B1', body: { links: { tailles: ['W1', 'V1'] } } })
  assert.equal(linked.status, 200, JSON.stringify(linked.body))
  assert.equal((await call({ method: 'PATCH', url: '/products/B1', body: { links: { tailles: ['P1'] } } })).status, 422)

  const counts = async () => Object.fromEntries((await withTenant(t, (c) => c.query('SELECT document_type_id AS t, n FROM product_count'))).rows.map((r) => [r.t, r.n]))
  const before = await counts()
  assert.equal((await call({ method: 'DELETE', url: '/products/P2' })).status, 204)
  assert.equal((await call({ url: '/products/W1' })).status, 404, 'la variante part avec son produit')
  const b1 = (await call({ url: '/products/B1' })).body
  assert.deepEqual(b1.links, { tailles: ['V1'] })
  const after = await counts()
  assert.deepEqual([after[0], after[-1]], [before[0] - 1, before[-1] - 1], 'produits et variantes ont chacun leur compteur')
  assert.deepEqual(await search({ kind: 'all' }), ['B1', 'P1', 'V1', 'V2', 'V3'])
  // Supprimer une variante seule ne touche pas au produit.
  await post({ code: 'V4', parent: 'P1' })
  assert.equal((await call({ method: 'DELETE', url: '/products/V4' })).status, 204)
  assert.equal((await call({ url: '/products/P1' })).body.variants, 3)
})

test('plafond : 500 000 variantes par client, en plus des produits', async () => {
  const n = (await withTenant(t, (c) => c.query('SELECT n FROM product_count WHERE document_type_id = -1'))).rows[0].n
  await withAdmin(t.database, (c) => c.query('UPDATE product_count SET n = 500000 WHERE document_type_id = -1'))
  try {
    const r = await post({ code: 'TROP', parent: 'P1' })
    assert.equal(r.status, 422)
    assert.match(r.body.error.message, /500000 variantes/)
    assert.equal((await post({ code: 'PRODUIT-OK', type: 'bags' })).status, 201, 'les produits ont leur propre plafond')
  } finally {
    await withAdmin(t.database, (c) => c.query('UPDATE product_count SET n = $1 WHERE document_type_id = -1', [n]))
  }
})

test('export : les variantes suivent leurs produits, dans un fichier par type de variante', async () => {
  await withTenant(t, async (c) => {
    await c.query(`INSERT INTO channel (code) VALUES ('web')`)
    await c.query(`INSERT INTO channel_node (channel_id, code, mode, filter) SELECT id, 'chaussures', 'dynamic', '{"type": ${(await c.query(`SELECT id FROM document_type WHERE code = 'shoes'`)).rows[0].id}}' FROM channel WHERE code = 'web'`)
  })
  const files = await exportFiles('jsonl')
  assert.deepEqual(JSON.parse(files.report!).variants, 3)
  assert.deepEqual(files['affectations.csv']!.trim().split('\r\n').slice(1).map((l) => l.split(',')[1]), ['P1'], 'seuls les produits sont classés')
  const variants = files['variantes_sku.jsonl']!.trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(variants.map((v) => [v.code, v.parent, v.position, v.active]).sort(), [['V1', 'P1', 2, true], ['V2', 'P1', 3, true], ['V3', 'P1', 1, true]])
  assert.deepEqual(variants.find((v) => v.code === 'V3').values, { size: '40' })

  const csv = await exportFiles('csv')
  const lines = csv['variantes_sku.csv']!.trim().split('\r\n')
  assert.deepEqual(lines[0]!.split(','), ['code', 'parent', 'position', 'active', 'size', 'ean'])
  // L'export se réimporte sans rien changer.
  const again = await importCsv('variantes_sku.csv', csv['variantes_sku.csv']!)
  assert.deepEqual(again.counts, { rows: 3, created: 0, updated: 0, unchanged: 3, failed: 0 }, JSON.stringify(again.errors))
})

test('import : variantes créées et rattachées par la colonne parent, contrôlées ligne par ligne', async () => {
  const r = await importCsv('variantes.csv', [
    'code,type,parent,active,size,name[fr_FR]',
    'P3,shoes,,,,Sandale',
    'V31,,P3,non,38,',
    'V32,sku,P3,,39,',
    'V1,,P3,,,',
    'E1,,INCONNU,,,',
    'E2,,V31,,,',
    'E3,,B1,,,',
    'P1,,P3,,,',
    'B1,,,oui,,',
    'E4,sku,,,,'
  ].join('\n'))
  assert.deepEqual(r.counts, { rows: 10, created: 3, updated: 1, unchanged: 0, failed: 6 }, JSON.stringify(r.errors))
  assert.deepEqual(r.errors.map((e: any) => [e.code, e.message]).sort(), [
    ['B1', '« active » est réservé aux variantes'],
    ['E1', 'produit parent « INCONNU » introuvable'],
    ['E2', '« V31 » est une variante : une variante n\'a pas de variantes'],
    ['E3', 'le type « bags » n\'accepte pas de variantes'],
    ['E4', '« sku » est un type de variante : colonne « parent » obligatoire'],
    ['P1', '« P1 » est un produit : il ne devient pas une variante']
  ])
  const list = (await call({ url: '/products/P3/variants' })).body.items
  assert.deepEqual(list.map((x: any) => [x.code, x.position, x.active]), [['V31', 1, false], ['V32', 2, true], ['V1', 3, true]])
  assert.deepEqual(await variantCodes('P1'), ['V3', 'V2'])
})
