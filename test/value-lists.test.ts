import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import ExcelJS from 'exceljs'
import sharp from 'sharp'
import yauzl from 'yauzl'

// Préfixe propre à ce fichier ; l'API vient de dist/ (décorateurs), un worker intégré exécute exports et imports.
process.env.PIM_PREFIX = 'pimvl'
const dir = await mkdtemp(join(tmpdir(), 'pim-value-lists-'))
process.env.PIM_MEDIA = join(dir, 'media')
process.env.PIM_EXPORTS = join(dir, 'exports')
process.env.PIM_IMPORTS = join(dir, 'imports')
process.env.PIM_WORKER = 'inline'
process.env.PIM_SWEEP_MS = '200'
const dist = (path: string) => import(new URL(`../dist/${path}`, import.meta.url).href)
const { createApp } = await dist('api/app.js') as typeof import('../src/api/app.ts')
const { withTenant } = await dist('db.js') as typeof import('../src/db.ts')
const M = await dist('datamodel.js') as typeof import('../src/datamodel.ts')
const { closeTenants, createTenant, dropTenant, openTenant } = await dist('tenants.js') as typeof import('../src/tenants.ts')
const { createToken } = await dist('tokens.js') as typeof import('../src/tokens.ts')

let app: Awaited<ReturnType<typeof createApp>>
let admin: string
let t: Awaited<ReturnType<typeof openTenant>>

before(async () => {
  await dropTenant('vl')
  t = await createTenant('vl')
  await M.createLocale(t, { code: 'fr_FR' })
  await M.createLocale(t, { code: 'en_GB' })
  await M.createDocumentType(t, { code: 'teinte', kind: 'value', linkTypes: [{ code: 'echantillon', target: 'asset', maxItems: 1 }] })
  await M.createAttribute(t, { code: 'color', dataType: 'option', valueType: 'teinte', options: [{ code: 'red', labels: { fr_FR: 'Rouge', en_GB: 'Red' } }] })
  await M.createAttribute(t, { code: 'material', dataType: 'options' })
  await M.createAttribute(t, { code: 'weight', dataType: 'number' })
  await M.createDocumentType(t, { code: 'bags', attributes: ['color', 'material', 'weight'] })
  admin = await createToken('vl', 'admin')
  app = await createApp()
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#c00' } }).png().toBuffer()
  for (const name of ['pastille-rouge', 'pastille-bleue']) {
    assert.equal((await call({ method: 'POST', url: `/media?name=${name}.png`, raw: png, type: 'image/png' })).status, 201)
  }
})
after(async () => {
  await app?.close()
  await closeTenants()
  await rm(dir, { recursive: true, force: true })
})

type Call = { method?: string; url: string; body?: unknown; raw?: Buffer; type?: string }
async function call({ method = 'GET', url, body, raw, type = 'application/json' }: Call) {
  const r = await app.inject({
    method: method as 'GET', url: `/v1${url}`,
    headers: { authorization: `Bearer ${admin}`, ...(body !== undefined || raw ? { 'content-type': type } : {}) },
    payload: raw ?? (body === undefined ? undefined : JSON.stringify(body))
  })
  return { status: r.statusCode, headers: r.headers, raw: r.rawPayload, body: r.headers['content-type']?.includes('json') ? r.json() : undefined }
}
/** Dépose un fichier de valeurs, lance l'import et attend la fin du worker ; rend l'import. */
async function importFile(name: string, file: Buffer | string, options: object = {}, dryRun = false) {
  const type = name.endsWith('.xlsx') ? 'application/octet-stream' : 'text/csv'
  const draft = await call({ method: 'POST', url: `/imports?kind=options&name=${name}`, raw: Buffer.from(file), type })
  assert.equal(draft.status, 201, JSON.stringify(draft.body))
  if (Object.keys(options).length) assert.equal((await call({ method: 'PATCH', url: `/imports/${draft.body.id}`, body: { options } })).status, 200)
  const run = await call({ method: 'POST', url: `/imports/${draft.body.id}/run`, body: { dryRun } })
  assert.equal(run.status, 202, JSON.stringify(run.body))
  for (let i = 0; i < 200; i++) {
    const r = (await call({ url: `/imports/${draft.body.id}` })).body
    if (r.status !== 'queued' && r.status !== 'running') return { ...r, draft: draft.body }
    await new Promise((res) => setTimeout(res, 25))
  }
  assert.fail('import jamais terminé')
}
const options = async (attribute: string) => (await call({ url: `/attributes/${attribute}/options` })).body as any[]

test('descriptions : une par langue, à côté du libellé', async () => {
  const created = await call({ method: 'POST', url: '/attributes/color/options', body: { code: 'blue', labels: { fr_FR: 'Bleu' }, descriptions: { fr_FR: 'Bleu profond' } } })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  assert.deepEqual(created.body, { code: 'blue', labels: { fr_FR: 'Bleu' }, descriptions: { fr_FR: 'Bleu profond' }, links: {} })
  // Comme les libellés, les descriptions envoyées remplacent toutes les autres.
  const patched = await call({ method: 'PATCH', url: '/attributes/color/options/blue', body: { descriptions: { en_GB: 'Deep blue' } } })
  assert.deepEqual(patched.body.descriptions, { en_GB: 'Deep blue' })
  assert.deepEqual(patched.body.labels, { fr_FR: 'Bleu' })
  assert.equal((await call({ method: 'PATCH', url: '/attributes/color/options/blue', body: { descriptions: { de_DE: 'Blau' } } })).status, 422)
})

test('import des listes : création en fin de liste, mise à jour par langue, erreurs ligne par ligne', async () => {
  const csv = [
    'attribute,code,label[fr_FR],label[en_GB],description[fr_FR],link[echantillon]',
    'color,red,Rouge vif,,,pastille-rouge', // en_GB vide : gardé
    'color,green,Vert,Green,Vert prairie,',
    'material,leather,Cuir,Leather,,',
    'material,cotton,Coton,,,',
    'color,green,Vert bis,,,', // doublon
    'inconnu,x,,,,',
    'weight,heavy,,,,', // pas une liste
    'color,a|b,,,,', // séparateur interdit
    'material,linen,Lin,,,pastille-bleue', // pas de type de valeur : pas de liens
    'color,yellow,Jaune,,,introuvable'
  ].join('\n')
  const dry = await importFile('valeurs.csv', csv, {}, true)
  assert.equal(dry.status, 'done', JSON.stringify(dry))
  assert.deepEqual(dry.draft.mapping, {
    attribute: { field: 'attribute' }, code: { field: 'code' }, 'label[fr_FR]': { field: 'label', locale: 'fr_FR' }, 'label[en_GB]': { field: 'label', locale: 'en_GB' },
    'description[fr_FR]': { field: 'description', locale: 'fr_FR' }, 'link[echantillon]': { link: 'echantillon' }
  })
  assert.deepEqual((await options('material')).map((o) => o.code), [], 'vérification seulement')

  const r = await importFile('valeurs.csv', csv)
  assert.equal(r.status, 'done', JSON.stringify(r))
  assert.deepEqual(r.counts, { rows: 10, created: 3, updated: 1, unchanged: 0, failed: 6 })
  const expected: [number, RegExp][] = [
    [6, /^valeur « green » de « color » déjà présente plus haut/],
    [7, /^attribut « inconnu » inconnu/],
    [8, /^« weight » n'est pas une liste de valeurs/],
    [9, /^code de valeur « a\|b » invalide/],
    [10, /^« material » n'a pas de type de valeur/],
    [11, /^liens « echantillon » : média\(s\) introuvable/]
  ]
  assert.deepEqual(r.errors.map((e: any) => e.line), expected.map(([line]) => line))
  for (const [i, [, pattern]] of expected.entries()) assert.match(r.errors[i].message, pattern)
  const color = await options('color')
  assert.deepEqual(color.map((o) => [o.code, o.labels, o.descriptions, o.links]), [
    ['red', { fr_FR: 'Rouge vif', en_GB: 'Red' }, {}, { echantillon: ['pastille-rouge'] }],
    ['blue', { fr_FR: 'Bleu' }, { en_GB: 'Deep blue' }, {}],
    ['green', { fr_FR: 'Vert', en_GB: 'Green' }, { fr_FR: 'Vert prairie' }, {}]
  ])
  assert.deepEqual((await options('material')).map((o) => [o.code, o.labels]), [['leather', { fr_FR: 'Cuir', en_GB: 'Leather' }], ['cotton', { fr_FR: 'Coton' }]])
  // Les nouvelles valeurs servent aussitôt aux fiches.
  assert.equal((await call({ method: 'POST', url: '/products', body: { code: 'B1', type: 'bags', values: { color: 'green', material: ['leather', 'cotton'] } } })).status, 201)

  // Option « effacer » : une cellule vide retire le libellé de sa langue et les liens.
  const erased = await importFile('effacer.csv', 'attribute,code,label[en_GB],link[echantillon]\ncolor,red,,\n', { emptyValues: 'erase' })
  assert.deepEqual(erased.counts, { rows: 1, created: 0, updated: 1, unchanged: 0, failed: 0 })
  const red = (await options('color'))[0]
  assert.deepEqual([red.labels, red.links], [{ fr_FR: 'Rouge vif' }, {}])
})

test('fichier de l’ancien PIM : colonnes attribute_code, value_code, value_label-<langue>', async () => {
  const r = await importFile('ancien.csv', 'attribute_code;value_code;value_label-fr_FR;value_description-fr_FR\nmaterial;wool;Laine;Laine mérinos\n')
  assert.deepEqual(r.draft.mapping, {
    attribute_code: { field: 'attribute' }, value_code: { field: 'code' },
    'value_label-fr_FR': { field: 'label', locale: 'fr_FR' }, 'value_description-fr_FR': { field: 'description', locale: 'fr_FR' }
  })
  assert.deepEqual(r.counts, { rows: 1, created: 1, updated: 0, unchanged: 0, failed: 0 })
  assert.deepEqual((await options('material')).at(-1), { code: 'wool', labels: { fr_FR: 'Laine' }, descriptions: { fr_FR: 'Laine mérinos' }, links: {} })
  // Sans colonne d'attribut, rien ne part.
  const draft = await call({ method: 'POST', url: '/imports?kind=options&name=sans.csv', raw: Buffer.from('code,label[fr_FR]\nx,X\n'), type: 'text/csv' })
  const run = await call({ method: 'POST', url: `/imports/${draft.body.id}/run`, body: {} })
  assert.equal(run.status, 422)
  assert.match(run.body.error.message, /aucune colonne ne donne l'attribut/)
})

test('export des listes : CSV et Excel, au format de l’import, réimportables sans changement', async () => {
  await call({ method: 'PATCH', url: '/attributes/color/options/blue', body: { links: { echantillon: ['pastille-bleue'] } } })
  const csv = await call({ url: '/value-lists/export' })
  assert.equal(csv.status, 200)
  assert.match(String(csv.headers['content-disposition']), /listes-de-valeurs\.csv/)
  const lines = csv.raw.toString('utf8').replace('\uFEFF', '').trim().split('\r\n')
  assert.deepEqual(lines, [
    'attribute,code,label[fr_FR],label[en_GB],description[fr_FR],description[en_GB],link[echantillon]',
    'color,red,Rouge vif,,,,',
    'color,blue,Bleu,,,Deep blue,pastille-bleue',
    'color,green,Vert,Green,Vert prairie,,',
    'material,leather,Cuir,Leather,,,',
    'material,cotton,Coton,,,,',
    'material,wool,Laine,,Laine mérinos,,'
  ])
  const again = await importFile('reimport.csv', csv.raw)
  assert.deepEqual(again.counts, { rows: 6, created: 0, updated: 0, unchanged: 6, failed: 0 })

  // Une sélection d'attributs et de langues.
  const some = await call({ url: '/value-lists/export?attributes=material&locales=fr_FR' })
  assert.deepEqual(some.raw.toString('utf8').replace('\uFEFF', '').trim().split('\r\n')[0], 'attribute,code,label[fr_FR],description[fr_FR]')
  assert.equal((await call({ url: '/value-lists/export?attributes=weight' })).status, 422)
  assert.equal((await call({ url: '/value-lists/export?attributes=inconnu' })).status, 404)

  const xlsx = await call({ url: '/value-lists/export?format=xlsx' })
  assert.equal(xlsx.status, 200)
  const book = new ExcelJS.Workbook()
  await book.xlsx.load(xlsx.raw as unknown as ArrayBuffer)
  const sheet = book.getWorksheet('valeurs')!
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map((i) => sheet.getRow(3).getCell(i).value), ['color', 'blue', 'Bleu', null, null, 'Deep blue', 'pastille-bleue'])
  const fromExcel = await importFile('reimport.xlsx', xlsx.raw)
  assert.deepEqual(fromExcel.counts, { rows: 6, created: 0, updated: 0, unchanged: 6, failed: 0 })
})

test('export de canal : valeurs.csv décrit les valeurs des listes exportées', async () => {
  await withTenant(t, async (c) => {
    await c.query(`INSERT INTO channel (code) VALUES ('web')`)
    await c.query(`INSERT INTO channel_node (channel_id, code, mode, filter) SELECT id, 'tout', 'dynamic', '{"all": []}' FROM channel WHERE code = 'web'`)
  })
  const started = await call({ method: 'POST', url: '/channels/web/exports', body: { format: 'csv', locales: ['fr_FR'] } })
  assert.equal(started.status, 202, JSON.stringify(started.body))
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
    files[entry.fileName] = Buffer.concat(chunks).toString('utf8').replace('\uFEFF', '')
  }
  assert.deepEqual(files['valeurs.csv']!.trim().split('\r\n'), [
    'attribute,code,label[fr_FR],description[fr_FR],link[echantillon]',
    'color,red,Rouge vif,,',
    'color,blue,Bleu,,pastille-bleue',
    'color,green,Vert,Vert prairie,',
    'material,leather,Cuir,,',
    'material,cotton,Coton,,',
    'material,wool,Laine,Laine mérinos,'
  ])
})
