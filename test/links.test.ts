import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import sharp from 'sharp'
import yauzl from 'yauzl'

// Préfixe propre à ce fichier ; l'API vient de dist/ (décorateurs), un worker intégré fait les vignettes.
process.env.PIM_PREFIX = 'pimlnk'
const dir = await mkdtemp(join(tmpdir(), 'pim-links-'))
process.env.PIM_MEDIA = join(dir, 'media')
process.env.PIM_EXPORTS = join(dir, 'exports')
process.env.PIM_WORKER = 'inline'
process.env.PIM_SWEEP_MS = '200'
const dist = (path: string) => import(new URL(`../dist/${path}`, import.meta.url).href)
const { createApp } = await dist('api/app.js') as typeof import('../src/api/app.ts')
const { withTenant } = await dist('db.js') as typeof import('../src/db.ts')
const M = await dist('datamodel.js') as typeof import('../src/datamodel.ts')
const { drainOutbox } = await dist('indexer.js') as typeof import('../src/indexer.ts')
const { closeTenants, createTenant, dropTenant, openTenant } = await dist('tenants.js') as typeof import('../src/tenants.ts')
const { createToken } = await dist('tokens.js') as typeof import('../src/tokens.ts')

let app: Awaited<ReturnType<typeof createApp>>
let admin: string
let editor: string
let t: Awaited<ReturnType<typeof openTenant>>

before(async () => {
  await dropTenant('lnk')
  t = await createTenant('lnk')
  await M.createLocale(t, { code: 'fr_FR' })
  await M.createLocale(t, { code: 'en_US' })
  await M.createAttribute(t, { code: 'name', dataType: 'text', localizable: true })
  await M.createDocumentType(t, { code: 'bags', attributes: ['name'] })
  await M.createDocumentType(t, { code: 'shoes', attributes: ['name'] })
  await withTenant(t, (c) => c.query(`INSERT INTO access_profile (code, all_categories) VALUES ('tout', true)`))
  admin = await createToken('lnk', 'admin')
  editor = await createToken('lnk', 'editeur', 'tout')
  app = await createApp()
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
const png = (w: number, h: number, color = '#c33') => sharp({ create: { width: w, height: h, channels: 3, background: color } }).png().toBuffer()

/** Attend que le worker intégré ait fabriqué les vignettes. */
async function ready(code: string) {
  for (let i = 0; i < 200; i++) {
    const a = (await call({ url: `/media/${code}` })).body
    if (a.status !== 'processing') return a
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.fail(`vignettes de ${code} jamais prêtes`)
}

test('médiathèque : envoi, empreinte, vignettes par le worker, fichier servi sans risque', async () => {
  const image = await png(1200, 600)
  const up = await call({ method: 'POST', url: `/media?name=${encodeURIComponent('Visuel Été 2027.png')}&title=Visuel`, raw: image, type: 'image/png' })
  assert.equal(up.status, 201)
  assert.deepEqual([up.body.code, up.body.mimeType, up.body.size, up.body.status], ['visuel-ete-2027', 'image/png', image.length, 'processing'])
  const a = await ready('visuel-ete-2027')
  assert.deepEqual([a.status, a.width, a.height, a.name], ['ready', 1200, 600, 'Visuel'])
  assert.match(a.checksum, /^[0-9a-f]{64}$/)
  const thumb = await call({ url: '/media/visuel-ete-2027/thumbnail/small' })
  assert.equal(thumb.headers['content-type'], 'image/webp')
  assert.deepEqual(await sharp(thumb.raw).metadata().then((m) => [m.width, m.height]), [200, 100], 'vignette dans 200 px, proportions gardées')
  const file = await call({ url: '/media/visuel-ete-2027/file' })
  assert.ok(file.raw.equals(image))
  assert.equal(file.headers['x-content-type-options'], 'nosniff')
  assert.match(String(file.headers['content-security-policy']), /sandbox/)

  const pdf = await call({ method: 'POST', url: '/media?name=fiche.pdf', raw: Buffer.from('%PDF-1.4\n%fin\n'), type: 'application/pdf' })
  assert.deepEqual([pdf.body.mimeType, pdf.body.status, pdf.body.thumbnail], ['application/pdf', 'ready', null], 'pas de vignette pour un PDF')
  // Le type vient du contenu, pas de ce que déclare l'envoi.
  const disguised = await call({ method: 'POST', url: '/media?name=photo.jpg&code=deguise', raw: await png(10, 10), type: 'image/jpeg' })
  assert.equal(disguised.body.mimeType, 'image/png')
  assert.equal((await call({ method: 'POST', url: '/media?name=vide.png', raw: Buffer.alloc(0), type: 'image/png' })).status, 422)
  assert.equal((await call({ method: 'POST', url: '/media?name=x.png&code=deguise', raw: await png(5, 5), type: 'image/png' })).status, 409)
  // Un fichier qui se dit image mais n'en est pas une : le média passe en échec, sans planter le worker.
  const broken = await call({ method: 'POST', url: '/media?name=casse.png&code=casse', raw: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from('pas une image')]), type: 'image/png' })
  assert.equal((await ready(broken.body.code)).status, 'failed')

  assert.deepEqual((await call({ url: '/media?search=visuel' })).body.items.map((x: any) => x.code), ['visuel-ete-2027'])
  assert.equal((await call({ method: 'PATCH', url: '/media/fiche', body: { name: 'Fiche technique' } })).body.name, 'Fiche technique')
  assert.equal((await call({ method: 'POST', url: '/media?name=editeur.png', raw: await png(8, 8), type: 'image/png', token: editor })).status, 201, 'un éditeur ajoute des fichiers')
  assert.equal((await call({ method: 'DELETE', url: '/media/editeur', token: editor })).status, 403, 'seul un administrateur supprime')
})

test('liens : types définis par type de document, vers des médias ou des produits, ordonnés et contrôlés', async () => {
  const type = await call({ method: 'PATCH', url: '/document-types/shoes', body: { linkTypes: [
    { code: 'visuels', labels: { fr_FR: 'Visuels' }, target: 'asset', maxItems: 3 },
    { code: 'accessoires', target: 'product', targetType: 'bags' }
  ] } })
  assert.deepEqual(type.body.linkTypes.map((l: any) => [l.code, l.target, l.targetType, l.maxItems]),
    [['visuels', 'asset', null, 3], ['accessoires', 'product', 'bags', null]])
  assert.equal((await call({ method: 'POST', url: '/products', body: { code: 'SAC-1', type: 'bags' } })).status, 201)
  assert.equal((await call({ method: 'POST', url: '/products', body: { code: 'SAC-2', type: 'bags' } })).status, 201)
  assert.equal((await call({ method: 'POST', url: '/products', body: { code: 'AUTRE', type: 'shoes' } })).status, 201)
  const created = await call({ method: 'POST', url: '/products', body: {
    code: 'P1', type: 'shoes', translations: { fr_FR: { name: 'Botte' } }, links: { visuels: ['visuel-ete-2027'], accessoires: ['SAC-2', 'SAC-1'] }
  } })
  assert.equal(created.status, 201)
  assert.deepEqual(created.body.links, { visuels: ['visuel-ete-2027'], accessoires: ['SAC-2', 'SAC-1'] }, 'l’ordre donné est gardé')

  const patch = (links: object) => call({ method: 'PATCH', url: '/products/P1', body: { links } })
  for (const [links, message] of [
    [{ visuels: ['inconnu'] }, /média\(s\) introuvable\(s\) inconnu/],
    [{ visuels: ['visuel-ete-2027', 'fiche', 'deguise', 'casse'] }, /3 au plus/],
    [{ accessoires: ['AUTRE'] }, /n'est pas un produit « bags »/],
    [{ accessoires: ['SAC-1', 'SAC-1'] }, /deux fois/],
    [{ vendus: [] }, /absent de ce type/]
  ] as const) {
    const r = await patch(links)
    assert.equal(r.status, 422, JSON.stringify(links))
    assert.match(r.body.error.message, message)
  }
  await M.patchDocumentType(t, 'shoes', { linkTypes: [
    { code: 'visuels', labels: { fr_FR: 'Visuels' }, target: 'asset', maxItems: 3 }, { code: 'accessoires', target: 'product', targetType: 'bags' },
    { code: 'similaires', target: 'product' }
  ] })
  assert.match((await patch({ similaires: ['P1'] })).body.error.message, /lui-même/)
  const ok = await patch({ visuels: ['fiche', 'visuel-ete-2027'] })
  assert.deepEqual(ok.body.links, { visuels: ['fiche', 'visuel-ete-2027'], accessoires: ['SAC-2', 'SAC-1'] }, 'les autres types ne changent pas')
  const [log] = await withTenant(t, async (c) => (await c.query(
    `SELECT changes FROM change_log l JOIN product p ON p.id = l.product_id WHERE p.code = 'P1' ORDER BY l.id DESC LIMIT 1`)).rows)
  assert.deepEqual(log.changes, [{ links: { type: 'visuels', before: ['visuel-ete-2027'], after: ['fiche', 'visuel-ete-2027'] } }])
})

test('complétude : un nombre minimal de liens, en plus des attributs', async () => {
  const type = await call({ method: 'PATCH', url: '/document-types/shoes', body: {
    completeness: [{ code: 'web', attributes: ['name'], links: [{ type: 'visuels', minimum: 3 }] }]
  } })
  assert.deepEqual(type.body.completeness[0].links, [{ type: 'visuels', minimum: 3 }])
  const p = (await call({ url: '/products/P1' })).body
  assert.deepEqual(p.completeness.web.fr_FR, { percent: 50, missing: [], missingLinks: [{ type: 'visuels', have: 2, need: 3 }] })
  assert.deepEqual(p.completeness.web.en_US, { percent: 0, missing: ['name'], missingLinks: [{ type: 'visuels', have: 2, need: 3 }] })
  const complete = { filter: { completeness: 'web', type: 'shoes', locale: 'fr_FR', min: 100 } }
  await drainOutbox(t)
  assert.equal((await call({ method: 'POST', url: '/products/search', body: complete })).body.total, 0)
  await call({ method: 'PATCH', url: '/products/P1', body: { links: { visuels: ['fiche', 'visuel-ete-2027', 'deguise'] } } })
  assert.equal((await call({ url: '/products/P1' })).body.completeness.web.fr_FR.percent, 100)
  await drainOutbox(t)
  assert.deepEqual((await call({ method: 'POST', url: '/products/search', body: complete })).body.items.map((i: any) => i.code), ['P1'])
  assert.equal((await call({ method: 'PATCH', url: '/document-types/shoes', body: { completeness: [{ code: 'web', attributes: [], links: [{ type: 'inconnu', minimum: 1 }] }] } })).status, 422)
})

test('export : les liens sur chaque produit, et la liste des médias liés', async () => {
  await withTenant(t, async (c) => {
    await c.query(`INSERT INTO channel (code) VALUES ('web')`)
    await c.query(`INSERT INTO channel_node (channel_id, code, mode, filter) SELECT id, 'tout', 'dynamic', '{"all": []}' FROM channel WHERE code = 'web'`)
  })
  const started = await call({ method: 'POST', url: '/channels/web/exports', body: {} })
  let run: any
  for (let i = 0; i < 200; i++) {
    run = (await call({ url: `/exports/${started.body.id}` })).body
    if (run.status !== 'queued' && run.status !== 'running') break
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.equal(run.status, 'done', JSON.stringify(run))
  const zip = await yauzl.fromBufferPromise((await call({ url: `/exports/${started.body.id}/file` })).raw)
  const files: Record<string, string> = {}
  for await (const entry of zip.eachEntry()) {
    const chunks: Buffer[] = []
    for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk as Buffer)
    files[entry.fileName] = Buffer.concat(chunks).toString('utf8')
  }
  const p1 = files['produits_shoes.jsonl']!.trim().split('\n').map((l) => JSON.parse(l)).find((p) => p.code === 'P1')
  assert.deepEqual(p1.links, { visuels: ['fiche', 'visuel-ete-2027', 'deguise'], accessoires: ['SAC-2', 'SAC-1'] })
  assert.deepEqual(files['medias.csv']!.replace('\uFEFF', '').trim().split('\r\n').map((l) => l.split(',')[0]), ['code', 'deguise', 'fiche', 'visuel-ete-2027'])
})

test('supprimer une cible ou un type de lien retire les liens des fiches, avec une nouvelle version', async () => {
  const version = async () => (await call({ url: '/products/P1' })).body.version
  let v = await version()
  assert.equal((await call({ method: 'DELETE', url: '/media/deguise' })).status, 204)
  assert.deepEqual((await call({ url: '/products/P1' })).body.links.visuels, ['fiche', 'visuel-ete-2027'])
  assert.equal(await version(), ++v)
  assert.equal((await call({ method: 'DELETE', url: '/products/SAC-2' })).status, 204)
  assert.deepEqual((await call({ url: '/products/P1' })).body.links.accessoires, ['SAC-1'])
  assert.equal(await version(), ++v)
  const [log] = await withTenant(t, async (c) => (await c.query(
    `SELECT changes FROM change_log l JOIN product p ON p.id = l.product_id WHERE p.code = 'P1' ORDER BY l.id DESC LIMIT 1`)).rows)
  assert.deepEqual(log.changes, [{ unlinked: 'produit « SAC-2 » supprimé' }])
  await call({ method: 'PATCH', url: '/document-types/shoes', body: { linkTypes: [{ code: 'visuels', target: 'asset' }] } })
  assert.deepEqual((await call({ url: '/products/P1' })).body.links, { visuels: ['fiche', 'visuel-ete-2027'] })
  assert.equal(await version(), ++v)
  assert.equal((await call({ method: 'PATCH', url: '/document-types/shoes', body: { linkTypes: [{ code: 'visuels', target: 'product' }] } })).status, 409, 'cible figée une fois des liens posés')
})
