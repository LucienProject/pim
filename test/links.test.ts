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

test('liens sur les nœuds : types de lien du type de nœud, retirés si le nœud change de type', async () => {
  await call({ method: 'POST', url: '/document-types', body: { code: 'rayon', kind: 'category', linkTypes: [
    { code: 'banniere', target: 'asset', maxItems: 1 }, { code: 'vitrine', target: 'product' }
  ] } })
  await call({ method: 'POST', url: '/document-types', body: { code: 'autre_rayon', kind: 'category' } })
  assert.equal((await call({ method: 'POST', url: '/categories', body: { code: 'catalogue', type: 'rayon' } })).status, 201)
  const patched = await call({ method: 'PATCH', url: '/categories/catalogue', body: { links: { banniere: ['fiche'], vitrine: ['P1', 'SAC-1'] } } })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.deepEqual(patched.body.links, { banniere: ['fiche'], vitrine: ['P1', 'SAC-1'] })
  assert.equal((await call({ method: 'PATCH', url: '/categories/catalogue', body: { links: { banniere: ['fiche', 'visuel-ete-2027'] } } })).status, 422, 'une bannière au plus')
  assert.equal((await call({ method: 'PATCH', url: '/categories/catalogue', body: { links: { vitrine: ['INCONNU'] } } })).status, 422)
  // Le média supprimé quitte aussi les nœuds.
  assert.equal((await call({ method: 'POST', url: '/media?name=bandeau.png', raw: await png(30, 10), type: 'image/png' })).status, 201)
  await call({ method: 'PATCH', url: '/categories/catalogue', body: { links: { banniere: ['bandeau'] } } })
  await call({ method: 'DELETE', url: '/media/bandeau' })
  assert.deepEqual((await call({ url: '/categories/catalogue' })).body.links, { vitrine: ['P1', 'SAC-1'] })
  await call({ method: 'PATCH', url: '/categories/catalogue', body: { type: 'autre_rayon' } })
  assert.deepEqual((await call({ url: '/categories/catalogue' })).body.links, {}, 'nouveau type, sans ces types de lien')
  await call({ method: 'PATCH', url: '/categories/catalogue', body: { type: 'rayon' } })
})

test('liens sur les valeurs de liste : types de lien du type de valeur de l’attribut', async () => {
  // Un type de valeur ne porte que des types de lien.
  assert.equal((await call({ method: 'POST', url: '/document-types', body: { code: 'teinte', kind: 'value', attributes: ['name'] } })).status, 422)
  const created = await call({ method: 'POST', url: '/document-types', body: { code: 'teinte', kind: 'value', linkTypes: [
    { code: 'echantillon', target: 'asset', maxItems: 1 }, { code: 'phares', target: 'product' }
  ] } })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  assert.equal((await call({ method: 'PATCH', url: '/document-types/teinte', body: { completeness: [{ code: 'web', attributes: [] }] } })).status, 422)
  assert.equal((await call({ method: 'POST', url: '/attributes', body: { code: 'ean_x', dataType: 'text', valueType: 'teinte' } })).status, 422, 'listes seulement')
  assert.equal((await call({ method: 'POST', url: '/attributes', body: { code: 'ean_x', dataType: 'text', types: ['teinte'] } })).status, 422, 'pas d’attribut sur un type de valeur')
  // Sans type de valeur, une valeur ne porte pas de liens.
  const color = await call({ method: 'POST', url: '/attributes', body: { code: 'coloris', dataType: 'option', options: [{ code: 'rouge' }, { code: 'bleu' }] } })
  assert.equal(color.status, 201, JSON.stringify(color.body))
  assert.equal(color.body.valueType, null)
  assert.equal((await call({ method: 'PATCH', url: '/attributes/coloris/options/rouge', body: { links: { echantillon: ['fiche'] } } })).status, 422)
  const typed = await call({ method: 'PATCH', url: '/attributes/coloris', body: { valueType: 'teinte' } })
  assert.equal(typed.status, 200, JSON.stringify(typed.body))
  assert.equal(typed.body.valueType, 'teinte')
  const rouge = await call({ method: 'PATCH', url: '/attributes/coloris/options/rouge', body: { links: { echantillon: ['fiche'], phares: ['SAC-1', 'P1'] } } })
  assert.equal(rouge.status, 200, JSON.stringify(rouge.body))
  assert.deepEqual(rouge.body.links, { echantillon: ['fiche'], phares: ['SAC-1', 'P1'] })
  // Mêmes contrôles que sur les fiches.
  assert.equal((await call({ method: 'PATCH', url: '/attributes/coloris/options/bleu', body: { links: { echantillon: ['fiche', 'visuel-ete-2027'] } } })).status, 422)
  assert.equal((await call({ method: 'PATCH', url: '/attributes/coloris/options/bleu', body: { links: { phares: ['INCONNU'] } } })).status, 422)
  assert.equal((await call({ method: 'PATCH', url: '/attributes/coloris/options/bleu', body: { links: { inconnu: [] } } })).status, 422)
  const vert = await call({ method: 'POST', url: '/attributes/coloris/options', body: { code: 'vert', links: { phares: ['P1'] } } })
  assert.equal(vert.status, 201, JSON.stringify(vert.body))
  assert.deepEqual(vert.body.links, { phares: ['P1'] })
  const list = (await call({ url: '/attributes/coloris/options' })).body
  assert.deepEqual(list.map((o: any) => [o.code, o.links]), [['rouge', { echantillon: ['fiche'], phares: ['SAC-1', 'P1'] }], ['bleu', {}], ['vert', { phares: ['P1'] }]])
  // Un média ou un produit supprimé quitte les valeurs ; un type de lien supprimé aussi.
  assert.equal((await call({ method: 'POST', url: '/media?name=pastille.png', raw: await png(8, 8, '#00f'), type: 'image/png' })).status, 201)
  await call({ method: 'PATCH', url: '/attributes/coloris/options/bleu', body: { links: { echantillon: ['pastille'] } } })
  await call({ method: 'DELETE', url: '/media/pastille' })
  assert.deepEqual((await call({ url: '/attributes/coloris/options' })).body[1].links, {})
  assert.equal((await call({ method: 'PATCH', url: '/document-types/teinte', body: { linkTypes: [{ code: 'echantillon', target: 'asset', maxItems: 1 }] } })).status, 200)
  assert.deepEqual((await call({ url: '/attributes/coloris/options' })).body[0].links, { echantillon: ['fiche'] })
  // La cible d'un type de lien qui a des liens sur des valeurs ne change plus.
  assert.equal((await call({ method: 'PATCH', url: '/document-types/teinte', body: { linkTypes: [{ code: 'echantillon', target: 'product' }] } })).status, 409)
  // Un type de valeur utilisé ne se supprime pas ; changer de type de valeur retire les liens.
  assert.equal((await call({ method: 'DELETE', url: '/document-types/teinte' })).status, 409)
  assert.equal((await call({ method: 'PATCH', url: '/attributes/coloris', body: { valueType: null } })).status, 200)
  assert.deepEqual((await call({ url: '/attributes/coloris/options' })).body.map((o: any) => o.links), [{}, {}, {}])
  // Supprimer une valeur supprime ses liens.
  await call({ method: 'PATCH', url: '/attributes/coloris', body: { valueType: 'teinte' } })
  await call({ method: 'PATCH', url: '/attributes/coloris/options/vert', body: { links: { echantillon: ['fiche'] } } })
  assert.equal((await call({ method: 'DELETE', url: '/attributes/coloris/options/vert' })).status, 204)
  await withTenant(t, async (c) => assert.equal((await c.query('SELECT count(*)::int AS n FROM option_link')).rows[0].n, 0))
  // Un type de valeur n'est pas un type de produit.
  assert.equal((await call({ method: 'POST', url: '/products', body: { code: 'TEINTE-1', type: 'teinte' } })).status, 422)
  assert.equal((await call({ method: 'PATCH', url: '/document-types/teinte', body: { linkTypes: [{ code: 'echantillon', target: 'product', targetType: 'teinte' }] } })).status, 422)
})

/** Dépose un CSV, lance l'import et attend la fin du worker ; rend l'import. */
async function importCsv(name: string, csv: string, kind = 'products', options: object = {}) {
  const draft = await call({ method: 'POST', url: `/imports?kind=${kind}&name=${name}`, raw: Buffer.from(csv), type: 'text/csv' })
  assert.equal(draft.status, 201, JSON.stringify(draft.body))
  if (Object.keys(options).length) await call({ method: 'PATCH', url: `/imports/${draft.body.id}`, body: { options } })
  assert.equal((await call({ method: 'POST', url: `/imports/${draft.body.id}/run`, body: {} })).status, 202)
  for (let i = 0; i < 200; i++) {
    const r = (await call({ url: `/imports/${draft.body.id}` })).body
    if (r.status !== 'queued' && r.status !== 'running') return r
    await new Promise((res) => setTimeout(res, 25))
  }
  assert.fail('import jamais terminé')
}

test('import des liens de produits : colonnes link[…], codes séparés par « | », contrôlés ligne par ligne', async () => {
  await call({ method: 'PATCH', url: '/document-types/shoes', body: { linkTypes: [
    { code: 'visuels', target: 'asset', maxItems: 3 }, { code: 'accessoires', target: 'product', targetType: 'bags' }
  ] } })
  const r = await importCsv('liens.csv', [
    'code,type,link[visuels],link[accessoires]',
    'L1,shoes,fiche | visuel-ete-2027,SAC-1|NOUVEAU-SAC',
    'NOUVEAU-SAC,bags,,',
    'L2,shoes,inconnu,',
    'L3,shoes,,AUTRE',
    'L4,shoes,fiche|fiche,',
    'P1,shoes,visuel-ete-2027,'
  ].join('\n'))
  assert.deepEqual(r.counts, { rows: 6, created: 2, updated: 1, unchanged: 0, failed: 3 }, JSON.stringify(r.errors))
  assert.deepEqual(r.errors.map((e: any) => [e.line, e.column]).sort((x: any, y: any) => x[0] - y[0]),
    [[4, 'link[visuels]'], [5, 'link[accessoires]'], [6, 'link[visuels]']])
  assert.deepEqual((await call({ url: '/products/L1' })).body.links, { visuels: ['fiche', 'visuel-ete-2027'], accessoires: ['SAC-1', 'NOUVEAU-SAC'] },
    'un produit créé dans le même lot peut être lié')
  assert.deepEqual((await call({ url: '/products/P1' })).body.links, { visuels: ['visuel-ete-2027'] })
  // Le même fichier, réimporté : rien ne change (les liens identiques ne comptent pas).
  const again = await importCsv('liens.csv', 'code,link[visuels]\nL1,fiche|visuel-ete-2027\n')
  assert.deepEqual(again.counts, { rows: 1, created: 0, updated: 0, unchanged: 1, failed: 0 })
  // Cellule vide : ignorée, sauf avec l'option « effacer ».
  const erased = await importCsv('effacer.csv', 'code,link[visuels]\nL1,\n', 'products', { emptyValues: 'erase' })
  assert.equal(erased.counts.updated, 1)
  assert.deepEqual((await call({ url: '/products/L1' })).body.links, { accessoires: ['SAC-1', 'NOUVEAU-SAC'] })
})

test('import des liens de nœuds, et l’export se réimporte avec ses liens', async () => {
  const r = await importCsv('noeuds.csv', 'code,type,link[vitrine],link[banniere]\ncatalogue,rayon,L1|P1,fiche\n', 'categories')
  assert.deepEqual(r.counts, { rows: 1, created: 0, updated: 1, unchanged: 0, failed: 0 }, JSON.stringify(r.errors))
  assert.deepEqual((await call({ url: '/categories/catalogue' })).body.links, { banniere: ['fiche'], vitrine: ['L1', 'P1'] })
  // Un export CSV de canal contient les colonnes link[…] : le réimporter ne change rien.
  const started = await call({ method: 'POST', url: '/channels/web/exports', body: { format: 'csv' } })
  let run: any
  for (let i = 0; i < 200 && run?.status !== 'done'; i++) {
    run = (await call({ url: `/exports/${started.body.id}` })).body
    await new Promise((res) => setTimeout(res, 25))
  }
  const zip = await yauzl.fromBufferPromise((await call({ url: `/exports/${started.body.id}/file` })).raw)
  let shoes = ''
  for await (const entry of zip.eachEntry()) {
    if (entry.fileName !== 'produits_shoes.csv') continue
    const chunks: Buffer[] = []
    for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk as Buffer)
    shoes = Buffer.concat(chunks).toString('utf8')
  }
  assert.match(shoes, /link\[visuels\]/)
  const again = await importCsv('produits_shoes.csv', shoes)
  assert.equal(again.counts.updated, 0, JSON.stringify(again.errors))
  assert.equal(again.counts.failed, 0)
})
