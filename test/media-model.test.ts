import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import sharp from 'sharp'

// Préfixe propre à ce fichier ; l'API vient de dist/ (décorateurs), un worker intégré fabrique les vignettes.
process.env.PIM_PREFIX = 'pimmm'
const dir = await mkdtemp(join(tmpdir(), 'pim-media-model-'))
process.env.PIM_MEDIA = join(dir, 'media')
process.env.PIM_WORKER = 'inline'
process.env.PIM_SWEEP_MS = '200'
const dist = (path: string) => import(new URL(`../dist/${path}`, import.meta.url).href)
const { createApp } = await dist('api/app.js') as typeof import('../src/api/app.ts')
const { withTenant } = await dist('db.js') as typeof import('../src/db.ts')
const M = await dist('datamodel.js') as typeof import('../src/datamodel.ts')
const media = await dist('media.js') as typeof import('../src/media.ts')
const { closeTenants, createTenant, dropTenant } = await dist('tenants.js') as typeof import('../src/tenants.ts')
const { createToken } = await dist('tokens.js') as typeof import('../src/tokens.ts')

let app: Awaited<ReturnType<typeof createApp>>
let admin: string
let editor: string

before(async () => {
  await dropTenant('mm')
  const t = await createTenant('mm')
  await M.createLocale(t, { code: 'fr_FR' })
  await M.createLocale(t, { code: 'en_GB' })
  await M.createAttribute(t, { code: 'credit', dataType: 'text' })
  await M.createAttribute(t, { code: 'alt', dataType: 'text', localizable: true })
  await M.createAttribute(t, { code: 'usage', dataType: 'option', options: [{ code: 'web' }, { code: 'print' }] })
  await M.createAttribute(t, { code: 'pages', dataType: 'number' })
  admin = await createToken('mm', 'admin')
  // Un jeton limité à un profil (une branche de l'arborescence) n'a pas l'accès complet.
  await withTenant(t, (c) => c.query(`INSERT INTO access_profile (code, all_categories) VALUES ('rayon', false)`))
  editor = await createToken('mm', 'vendeur', 'rayon')
  app = await createApp()
})
after(async () => {
  media.setAssetTagger(null)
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
  return { status: r.statusCode, body: r.headers['content-type']?.includes('json') ? r.json() : undefined }
}
const png = (color: string) => sharp({ create: { width: 8, height: 8, channels: 3, background: color } }).png().toBuffer()
const upload = async (query: string, file?: Buffer) => call({ method: 'POST', url: `/media?${query}`, raw: file ?? await png('#c00'), type: 'image/png' })
const codes = async (query = '') => (await call({ url: `/media?limit=500${query}` })).body.items.map((a: any) => a.code).sort()
async function ready(code: string) {
  for (let i = 0; i < 200; i++) {
    const a = (await call({ url: `/media/${code}` })).body
    if (a.status !== 'processing') return a
    await new Promise((r) => setTimeout(r, 25))
  }
  assert.fail('vignettes jamais prêtes')
}

test('types de média : des attributs et des groupes, rien d’autre', async () => {
  const created = await call({ method: 'POST', url: '/document-types', body: {
    code: 'visuel', kind: 'asset', labels: { fr_FR: 'Visuel' }, groups: [{ code: 'infos' }, { code: 'legal', parent: 'infos' }, { code: 'droits', parent: 'legal' }],
    attributes: [{ code: 'credit', group: 'droits' }, 'alt', 'usage']
  } })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  assert.deepEqual(created.body.attributes.map((a: any) => [a.code, a.group]), [['credit', 'droits'], ['alt', null], ['usage', null]])
  assert.equal((await call({ method: 'POST', url: '/document-types', body: { code: 'fiche', kind: 'asset', attributes: ['pages'] } })).status, 201)
  assert.equal((await call({ method: 'POST', url: '/document-types', body: { code: 'x', kind: 'asset', linkTypes: [{ code: 'l', target: 'asset' }] } })).status, 422)
  assert.equal((await call({ method: 'PATCH', url: '/document-types/visuel', body: { completeness: [{ code: 'web', attributes: ['credit'] }] } })).status, 422)
  // Un type de média n'est ni un type de produit, ni une cible de lien produit.
  assert.equal((await call({ method: 'POST', url: '/products', body: { code: 'P', type: 'visuel' } })).status, 422)
  await call({ method: 'POST', url: '/document-types', body: { code: 'bags' } })
  assert.equal((await call({ method: 'PATCH', url: '/document-types/bags', body: { linkTypes: [{ code: 'l', target: 'product', targetType: 'visuel' }] } })).status, 422)
})

test('arbre des médias : nœuds, chemins, boucles refusées, nœud vide seul supprimable', async () => {
  for (const [code, parent] of [['marques', null], ['acme', 'marques'], ['acme_2027', 'acme'], ['packshots', null]] as const) {
    const r = await call({ method: 'POST', url: '/media-folders', body: { code, parent, labels: { fr_FR: code.toUpperCase() } } })
    assert.equal(r.status, 201, JSON.stringify(r.body))
  }
  assert.equal((await call({ method: 'POST', url: '/media-folders', body: { code: 'acme' } })).status, 409)
  assert.equal((await call({ method: 'POST', url: '/media-folders', body: { code: 'x', parent: 'inconnu' } })).status, 422)
  assert.equal((await call({ method: 'POST', url: '/media-folders', body: { code: 'x' }, token: editor })).status, 403)
  const tree = (await call({ url: '/media-folders' })).body
  assert.deepEqual(tree.map((f: any) => f.path), ['marques', 'marques/acme', 'marques/acme/acme_2027', 'packshots'])
  assert.equal((await call({ method: 'PATCH', url: '/media-folders/marques', body: { parent: 'acme_2027' } })).status, 422, 'boucle')
  const moved = await call({ method: 'PATCH', url: '/media-folders/acme_2027', body: { parent: 'packshots', position: 2 } })
  assert.equal(moved.body.path, 'packshots/acme_2027')
  await call({ method: 'PATCH', url: '/media-folders/acme_2027', body: { parent: 'acme' } })
  assert.equal((await call({ method: 'DELETE', url: '/media-folders/marques' })).status, 409, 'a des sous-nœuds')
})

test('médias : type, nœud, valeurs d’attributs et étiquettes', async () => {
  const up = await upload('name=tee.png&type=visuel&folder=acme_2027')
  assert.equal(up.status, 201, JSON.stringify(up.body))
  assert.deepEqual([up.body.type, up.body.folder, up.body.tags, up.body.autoTags], ['visuel', 'acme_2027', [], []])
  assert.equal((await upload('name=x.png&type=inconnu')).status, 422)

  const patched = await call({ method: 'PATCH', url: '/media/tee', token: editor, body: {
    values: { credit: 'Studio Nord', usage: 'web' }, translations: { fr_FR: { alt: 'Tee-shirt rouge' }, en_GB: { alt: 'Red tee' } },
    tags: ['  Tee-Shirt ', 'rouge', 'ROUGE', 'Été  2027']
  } })
  assert.equal(patched.status, 200, JSON.stringify(patched.body))
  assert.deepEqual(patched.body.tags, ['été 2027', 'rouge', 'tee-shirt'])
  const detail = (await call({ url: '/media/tee' })).body
  assert.deepEqual([detail.values, detail.translations], [{ credit: 'Studio Nord', usage: 'web' }, { fr_FR: { alt: 'Tee-shirt rouge' }, en_GB: { alt: 'Red tee' } }])
  // Mêmes contrôles que sur une fiche.
  assert.equal((await call({ method: 'PATCH', url: '/media/tee', body: { values: { usage: 'radio' } } })).status, 422)
  assert.equal((await call({ method: 'PATCH', url: '/media/tee', body: { values: { pages: 3 } } })).status, 422, 'absent du type')
  assert.equal((await call({ method: 'PATCH', url: '/media/tee', body: { folder: 'inconnu' } })).status, 422)
  // Changer de type retire les valeurs que le nouveau type ne porte pas.
  await call({ method: 'PATCH', url: '/media/tee', body: { type: 'fiche', values: {} } })
  const asSheet = (await call({ url: '/media/tee' })).body
  assert.deepEqual([asSheet.type, asSheet.values, asSheet.translations], ['fiche', {}, {}])
  await call({ method: 'PATCH', url: '/media/tee', body: { type: 'visuel', values: { credit: 'Studio Nord' } } })
  // Sans type, pas d'attributs.
  const other = await upload('name=logo.png&folder=acme')
  assert.equal((await call({ method: 'PATCH', url: `/media/${other.body.code}`, body: { values: { credit: 'x' } } })).status, 422)
  await call({ method: 'PATCH', url: `/media/${other.body.code}`, body: { tags: ['logo', 'rouge'] } })
  await upload('name=vrac.png')
  // Un nœud qui range des médias ne se supprime pas.
  assert.equal((await call({ method: 'DELETE', url: '/media-folders/acme_2027' })).status, 409)
})

test('recherche des médias : branche de l’arbre, non rangés, étiquettes, type', async () => {
  assert.deepEqual(await codes('&folder=marques'), ['logo', 'tee'], 'sous-nœuds compris')
  assert.deepEqual(await codes('&folder=acme_2027'), ['tee'])
  assert.deepEqual(await codes('&folder=-'), ['vrac'])
  assert.deepEqual(await codes('&tags=rouge'), ['logo', 'tee'])
  assert.deepEqual(await codes('&tags=rouge,logo'), ['logo'], 'toutes requises')
  assert.deepEqual(await codes('&tags=Rouge'), ['logo', 'tee'], 'sans tenir compte de la casse')
  assert.deepEqual(await codes('&type=visuel'), ['tee'])
  assert.deepEqual(await codes('&type=-'), ['logo', 'vrac'])
  assert.deepEqual(await codes('&search=tee-shirt'), ['tee'], 'la recherche trouve une étiquette')
  assert.equal((await call({ url: '/media?folder=inconnu' })).status, 422)
  assert.deepEqual((await call({ url: '/media-folders' })).body.map((f: any) => [f.code, f.media]), [['marques', 0], ['acme', 1], ['acme_2027', 1], ['packshots', 0]])
})

test('étiqueteur automatique : étiquettes avec taux de confiance, une étiquette saisie l’emporte', async () => {
  const seen: string[] = []
  media.setAssetTagger(async (file) => {
    seen.push(file.mimeType)
    return [{ tag: 'Rouge', confidence: 0.97 }, { tag: 'carré', confidence: 0.6 }, { tag: 'carré', confidence: 0.8 }, { tag: 'logo', confidence: 0.4 }]
  })
  try {
    const up = await upload('name=pastille.png', await png('#e00'))
    await call({ method: 'PATCH', url: `/media/${up.body.code}`, body: { tags: ['logo'] } })
    const a = await ready(up.body.code)
    assert.deepEqual(seen, ['image/png'])
    assert.deepEqual(a.tags, ['logo'])
    assert.deepEqual(a.autoTags, [{ tag: 'rouge', confidence: 0.97 }, { tag: 'carré', confidence: 0.8 }])
    assert.ok((await codes('&tags=carré')).includes(up.body.code), 'les étiquettes automatiques se cherchent aussi')
    // Saisir une étiquette déjà posée automatiquement la rend « saisie ».
    const r = await call({ method: 'PATCH', url: `/media/${up.body.code}`, body: { tags: ['logo', 'rouge'] } })
    assert.deepEqual([r.body.tags, r.body.autoTags], [['logo', 'rouge'], [{ tag: 'carré', confidence: 0.8 }]])
  } finally {
    media.setAssetTagger(null)
  }
})

test('modèle : un attribut retiré d’un type de média quitte ses médias ; un type utilisé ne se supprime pas', async () => {
  assert.equal((await call({ method: 'DELETE', url: '/document-types/visuel' })).status, 409)
  await call({ method: 'PATCH', url: '/media/tee', body: { translations: { fr_FR: { alt: 'Tee-shirt rouge' } } } })
  assert.equal((await call({ method: 'PATCH', url: '/document-types/visuel', body: { attributes: ['alt', 'usage'] } })).status, 200)
  for (let i = 0; i < 200; i++) {
    const purges = (await call({ url: '/purges' })).body
    if (purges.every((p: any) => p.status !== 'pending')) break
    await new Promise((r) => setTimeout(r, 25))
  }
  const detail = (await call({ url: '/media/tee' })).body
  assert.deepEqual(detail.values, {})
  assert.deepEqual(detail.translations, { fr_FR: { alt: 'Tee-shirt rouge' } }, 'les attributs gardés ne changent pas')
})
