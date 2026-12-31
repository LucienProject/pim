import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import sharp from 'sharp'

// Préfixe propre à ce fichier ; l'API vient de dist/ (décorateurs), un worker intégré exécute imports et vignettes.
process.env.PIM_PREFIX = 'pimmi'
const dir = await mkdtemp(join(tmpdir(), 'pim-media-import-'))
process.env.PIM_MEDIA = join(dir, 'media')
process.env.PIM_IMPORTS = join(dir, 'imports')
process.env.PIM_WORKER = 'inline'
process.env.PIM_SWEEP_MS = '200'
// Les fichiers viennent d'un serveur local : adresses internes permises pour ces essais (sauf le test qui les refuse).
process.env.PIM_IMPORT_PRIVATE_URLS = '1'
const dist = (path: string) => import(new URL(`../dist/${path}`, import.meta.url).href)
const { createApp } = await dist('api/app.js') as typeof import('../src/api/app.ts')
const M = await dist('datamodel.js') as typeof import('../src/datamodel.ts')
const { download } = await dist('download.js') as typeof import('../src/download.ts')
const { closeTenants, createTenant, dropTenant } = await dist('tenants.js') as typeof import('../src/tenants.ts')
const { createToken } = await dist('tokens.js') as typeof import('../src/tokens.ts')

let app: Awaited<ReturnType<typeof createApp>>
let admin: string
let server: Server
let base: string
/** Fichiers servis, par chemin ; et le nombre de téléchargements. */
const files = new Map<string, { type: string; body: Buffer }>()
let hits = 0

before(async () => {
  files.set('/visuels/tee.png', { type: 'image/png', body: await sharp({ create: { width: 40, height: 20, channels: 3, background: '#c00' } }).png().toBuffer() })
  files.set('/fiches/tee.pdf', { type: 'application/pdf', body: Buffer.from('%PDF-1.4\n% fiche technique\n') })
  server = createServer((req, res) => {
    hits++
    if (req.url === '/redirige') { res.writeHead(302, { location: '/visuels/tee.png' }); return res.end() }
    const f = files.get(req.url ?? '')
    if (!f) { res.writeHead(404); return res.end() }
    res.writeHead(200, { 'content-type': f.type, 'content-length': f.body.length })
    res.end(f.body)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  await dropTenant('mi')
  const t = await createTenant('mi')
  await M.createLocale(t, { code: 'fr_FR' })
  await M.createAttribute(t, { code: 'credit', dataType: 'text' })
  await M.createAttribute(t, { code: 'alt', dataType: 'text', localizable: true })
  await M.createAttribute(t, { code: 'usage', dataType: 'option', options: [{ code: 'web', labels: { fr_FR: 'Web' } }, { code: 'print' }] })
  await M.createDocumentType(t, { code: 'bags' })
  admin = await createToken('mi', 'admin')
  app = await createApp()
  assert.equal((await call({ method: 'POST', url: '/products', body: { code: 'SAC-1', type: 'bags' } })).status, 201)
  assert.equal((await call({ method: 'POST', url: '/media-folders', body: { code: 'packshots' } })).status, 201)
})
after(async () => {
  await app?.close()
  await closeTenants()
  await new Promise((r) => server?.close(r))
  await rm(dir, { recursive: true, force: true })
})

type Call = { method?: string; url: string; body?: unknown; raw?: Buffer; type?: string }
async function call({ method = 'GET', url, body, raw, type = 'application/json' }: Call) {
  const r = await app.inject({
    method: method as 'GET', url: `/v1${url}`,
    headers: { authorization: `Bearer ${admin}`, ...(body !== undefined || raw ? { 'content-type': type } : {}) },
    payload: raw ?? (body === undefined ? undefined : JSON.stringify(body))
  })
  return { status: r.statusCode, raw: r.rawPayload, body: r.headers['content-type']?.includes('json') ? r.json() : undefined }
}
async function importCsv(name: string, csv: string, options: object = {}, dryRun = false) {
  const draft = await call({ method: 'POST', url: `/imports?kind=media&name=${name}`, raw: Buffer.from(csv), type: 'text/csv' })
  assert.equal(draft.status, 201, JSON.stringify(draft.body))
  if (Object.keys(options).length) assert.equal((await call({ method: 'PATCH', url: `/imports/${draft.body.id}`, body: { options } })).status, 200)
  assert.equal((await call({ method: 'POST', url: `/imports/${draft.body.id}/run`, body: { dryRun } })).status, 202)
  for (let i = 0; i < 400; i++) {
    const r = (await call({ url: `/imports/${draft.body.id}` })).body
    if (r.status !== 'queued' && r.status !== 'running') return { ...r, draft: draft.body }
    await new Promise((res) => setTimeout(res, 25))
  }
  assert.fail('import jamais terminé')
}
async function ready(code: string) {
  for (let i = 0; i < 200; i++) {
    const a = (await call({ url: `/media/${code}` })).body
    if (a.status !== 'processing') return a
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.fail('vignettes jamais prêtes')
}

test('liens portés par les médias : types de lien du type de média, contrôlés comme ceux des fiches', async () => {
  const type = await call({ method: 'POST', url: '/document-types', body: {
    code: 'visuel', kind: 'asset', attributes: ['credit', 'alt', 'usage'],
    linkTypes: [{ code: 'produits', target: 'product', targetType: 'bags' }, { code: 'fiche', target: 'asset', maxItems: 1 }]
  } })
  assert.equal(type.status, 201, JSON.stringify(type.body))
  await call({ method: 'POST', url: '/document-types', body: { code: 'document', kind: 'asset' } })
  const png = files.get('/visuels/tee.png')!.body
  for (const name of ['a.png', 'b.png']) assert.equal((await call({ method: 'POST', url: `/media?name=${name}&type=visuel`, raw: png, type: 'image/png' })).status, 201)
  const r = await call({ method: 'PATCH', url: '/media/a', body: { links: { produits: ['SAC-1'], fiche: ['b'] } } })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual((await call({ url: '/media/a' })).body.links, { produits: ['SAC-1'], fiche: ['b'] })
  assert.equal((await call({ method: 'PATCH', url: '/media/a', body: { links: { fiche: ['a'] } } })).status, 422, 'pas de lien vers soi-même')
  assert.equal((await call({ method: 'PATCH', url: '/media/a', body: { links: { produits: ['INCONNU'] } } })).status, 422)
  assert.equal((await call({ method: 'PATCH', url: '/media/a', body: { links: { autre: [] } } })).status, 422)
  // Un média lié supprimé quitte les liens ; un nouveau type retire les liens de l'ancien.
  assert.equal((await call({ method: 'DELETE', url: '/media/b' })).status, 204)
  assert.deepEqual((await call({ url: '/media/a' })).body.links, { produits: ['SAC-1'] })
  await call({ method: 'PATCH', url: '/media/a', body: { type: 'document' } })
  assert.deepEqual((await call({ url: '/media/a' })).body.links, {})
  await call({ method: 'DELETE', url: '/media/a' })
})

test('import des médias : téléchargés depuis leur URL, décrits, liés ; erreurs ligne par ligne', async () => {
  const csv = [
    'code,url,name,type,folder,tags,credit,alt[fr_FR],usage,link[produits],link[fiche]',
    `tee-fiche,${base}/fiches/tee.pdf,Fiche technique,visuel,,,,,,,`,
    `tee,${base}/redirige,Tee-shirt rouge,visuel,packshots,rouge|Été,Studio Nord,Tee-shirt,Web,SAC-1,tee-fiche`,
    'inconnu,,,,,,,,,,', // pas d'URL pour un nouveau média
    `ftp,ftp://exemple.fr/x.png,,,,,,,,,`,
    `absent,${base}/absent.png,,,,,,,,,`,
    `mauvais-type,${base}/visuels/tee.png,,inconnu,,,,,,,`,
    `tee,${base}/visuels/tee.png,,,,,,,,,` // doublon
  ].join('\n')
  const before = hits
  const dry = await importCsv('medias.csv', csv, {}, true)
  assert.equal(dry.status, 'done', JSON.stringify(dry))
  assert.equal(hits, before, 'vérifier seulement : rien n’est téléchargé')
  assert.equal((await call({ url: '/media/tee' })).status, 404)
  assert.deepEqual(dry.draft.mapping.url, { field: 'url' })

  const r = await importCsv('medias.csv', csv)
  assert.equal(r.status, 'done', JSON.stringify(r))
  assert.deepEqual(r.counts, { rows: 7, created: 2, updated: 0, unchanged: 0, failed: 5 })
  const expected: [number, RegExp][] = [
    [4, /une URL est nécessaire pour le créer/], [5, /http ou https attendu/], [6, /réponse HTTP 404/],
    [7, /type de média « inconnu » inconnu/], [8, /déjà présent ligne 3/]
  ]
  assert.deepEqual(r.errors.map((e: any) => e.line), expected.map(([l]) => l))
  for (const [i, [, pattern]] of expected.entries()) assert.match(r.errors[i].message, pattern)

  const tee = await ready('tee')
  assert.deepEqual(
    [tee.name, tee.fileName, tee.mimeType, tee.width, tee.type, tee.folder, tee.tags, tee.values, tee.translations, tee.links],
    ['Tee-shirt rouge', 'tee.png', 'image/png', 40, 'visuel', 'packshots', ['été', 'rouge'], { credit: 'Studio Nord', usage: 'web' }, { fr_FR: { alt: 'Tee-shirt' } },
      { produits: ['SAC-1'], fiche: ['tee-fiche'] }])
  assert.ok(tee.thumbnail, 'vignettes faites par le worker')
  const pdf = (await call({ url: '/media/tee-fiche' })).body
  assert.deepEqual([pdf.mimeType, pdf.fileName], ['application/pdf', 'tee.pdf'])
  assert.equal((await call({ url: '/media/tee-fiche/file' })).raw.toString(), files.get('/fiches/tee.pdf')!.body.toString())
})

test('réimport : rien d’inutile ; un fichier différent remplace l’ancien ; colonnes de l’ancien PIM', async () => {
  const csv = `code,url,name\ntee,${base}/visuels/tee.png,Tee-shirt rouge\n`
  assert.deepEqual((await importCsv('meme.csv', csv)).counts, { rows: 1, created: 0, updated: 0, unchanged: 1, failed: 0 })
  const before = (await call({ url: '/media/tee' })).body.checksum
  files.set('/visuels/tee.png', { type: 'image/png', body: await sharp({ create: { width: 30, height: 30, channels: 3, background: '#00c' } }).png().toBuffer() })
  assert.deepEqual((await importCsv('nouveau.csv', csv)).counts, { rows: 1, created: 0, updated: 1, unchanged: 0, failed: 0 })
  const tee = await ready('tee')
  assert.notEqual(tee.checksum, before)
  assert.deepEqual([tee.width, tee.height, tee.tags], [30, 30, ['été', 'rouge']], 'nouveau fichier, description gardée')

  // media_code, media_name, original_filename, media_classification_code, comme l'ancien PIM ; option « effacer ».
  const legacy = await importCsv('ancien.csv', 'media_code;media_name;original_filename;media_classification_code;url\n' +
    `fiche-2;Fiche 2;fiche-tee-v2.pdf;packshots;${base}/fiches/tee.pdf\ntee;;;;\n`, { emptyValues: 'erase' })
  assert.deepEqual(legacy.draft.mapping, {
    media_code: { field: 'code' }, media_name: { field: 'name' }, original_filename: { field: 'file_name' },
    media_classification_code: { field: 'folder' }, url: { field: 'url' }
  })
  assert.deepEqual(legacy.counts, { rows: 2, created: 1, updated: 1, unchanged: 0, failed: 0 })
  const f2 = (await call({ url: '/media/fiche-2' })).body
  assert.deepEqual([f2.name, f2.fileName, f2.folder], ['Fiche 2', 'fiche-tee-v2.pdf', 'packshots'])
  const erased = (await call({ url: '/media/tee' })).body
  assert.deepEqual([erased.name, erased.folder], [null, null], 'cellules vides effacées')
})

test('téléchargement : adresses internes et schémas autres que http(s) refusés', async () => {
  process.env.PIM_IMPORT_PRIVATE_URLS = '0'
  try {
    await assert.rejects(download(`${base}/visuels/tee.png`), /adresse interne \(127\.0\.0\.1\)/)
    await assert.rejects(download('http://[::1]/x'), /adresse interne/)
    await assert.rejects(download('http://169.254.169.254/latest/meta-data'), /adresse interne/)
    await assert.rejects(download('http://localhost/x'), /adresse interne/)
    await assert.rejects(download('file:///etc/passwd'), /http ou https attendu/)
    await assert.rejects(download('http://user:pass@exemple.fr/x'), /identifiants refusés/)
  } finally {
    process.env.PIM_IMPORT_PRIVATE_URLS = '1'
  }
})
