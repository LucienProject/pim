import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import ExcelJS from 'exceljs'
import yauzl from 'yauzl'
import { buffer } from 'node:stream/consumers'

// Préfixe propre à ce fichier : node lance les fichiers de test en parallèle.
process.env.PIM_PREFIX = 'pimimp'
const dir = await mkdtemp(join(tmpdir(), 'pim-import-'))
process.env.PIM_IMPORTS = join(dir, 'stockage')
const { withTenant } = await import('../src/db.ts')
type Tenant = import('../src/db.ts').Tenant
const { exportChannel } = await import('../src/exporter.ts')
const { drainOutbox, reindex } = await import('../src/indexer.ts')
const { createImport, getImport, importErrors, runImport, updateImport } = await import('../src/import/runs.ts')
const { A, categoryOf, productOf, seed } = await import('../src/seed.ts')
const { closeTenants } = await import('../src/tenants.ts')

const N = 1500 // 600 chaussures : plus d'un lot de 500
let t: Tenant

before(async () => {
  t = await seed({ tenant: 'imp', products: N, locales: 2, extremes: 0 })
  await reindex(t)
})
after(async () => {
  await closeTenants()
  await rm(dir, { recursive: true })
})

const sql = <T = any>(text: string, params: unknown[] = []) => withTenant(t, async (c) => (await c.query(text, params)).rows as T[])
let files = 0
/** Dépose un fichier et lance l'import ; renvoie compteurs et erreurs. */
async function load(name: string, content: string | Buffer, o: { kind?: 'products' | 'categories'; dryRun?: boolean; options?: object; mapping?: object } = {}) {
  const source = join(dir, `${++files}-${name}`)
  await writeFile(source, content)
  const draft = await createImport(t, { source, fileName: name, kind: o.kind ?? 'products' })
  if (o.options || o.mapping) await updateImport(t, draft.id, { options: o.options, mapping: o.mapping as any })
  const counts = await runImport(t, draft.id, o.dryRun)
  const errors = []
  for await (const e of importErrors(t, draft.id)) errors.push(e)
  return { id: draft.id, draft, counts, errors }
}
const csv = (rows: unknown[][]) => rows.map((r) => r.join(',')).join('\r\n') + '\r\n'
const product = async (code: string) => (await sql('SELECT id, version, category_id FROM product WHERE code = $1', [code]))[0]
const values = async (code: string, locale = 0) =>
  (await sql('SELECT v.values FROM product_values v JOIN product p ON p.id = v.product_id WHERE p.code = $1 AND v.locale_id = $2', [code, locale]))[0]?.values ?? {}
const shoe = (k: number) => productOf(Array.from({ length: N }, (_, n) => n).filter((n) => categoryOf(n, N)?.startsWith('shoes_'))[k]!, 2, false).code

test('réimporter un export ne change rien, langues de repli comprises', async () => {
  const out = join(dir, 'export.zip')
  await exportChannel(t, { channel: 'web', out, format: 'csv' })
  const zip = await yauzl.openPromise(out)
  let shoes = ''
  for await (const entry of zip.eachEntry()) if (entry.fileName === 'produits_shoes.csv') shoes = (await buffer(await zip.openReadStreamPromise(entry))).toString('utf8')
  const versions = await sql('SELECT sum(version)::int AS v FROM product')
  const r = await load('produits_shoes.csv', shoes)
  assert.equal(r.counts.failed, 0, JSON.stringify(r.errors.slice(0, 3)))
  assert.ok(r.counts.unchanged > 500, 'plusieurs lots')
  assert.deepEqual(r.counts, { rows: r.counts.unchanged, created: 0, updated: 0, unchanged: r.counts.unchanged, failed: 0 })
  assert.deepEqual(await sql('SELECT sum(version)::int AS v FROM product'), versions)
  assert.deepEqual(r.draft.analysis.unknown, [])
})

test('création, mise à jour et erreurs ligne par ligne, sans bloquer les bonnes lignes', async () => {
  const [a, b, c] = [shoe(0), shoe(1), shoe(2)]
  const r = await load('produits.csv', csv([
    ['code', 'type', 'category', 'color', 'price', 'attr_2001', 'name[fr_FR]'],
    ['NOUVEAU-1', 'shoes', 'shoes_1', 'red', '12.5', '', 'Bottines'], // ligne 2 : créé
    [a, '', '', 'blue', '99', '', ''], // 3 : modifié
    [b, '', '', '', 'cher', '', ''], // 4 : prix invalide
    ['NOUVEAU-2', 'inconnu', '', '', '', '', ''], // 5 : type inconnu
    [c, '', '', '', '', '5', ''], // 6 : attribut du textile (valeur valide) sur une chaussure
    [a, '', '', 'green', '', '', ''], // 7 : doublon
    ['NOUVEAU-3', '', '', 'red', '', '', ''], // 8 : création sans type
    ['NOUVEAU-4', 'shoes', 'shoes', '', '', '', ''] // 9 : nœud qui n'est pas une feuille (refusé par la base)
  ]))
  assert.deepEqual(r.counts, { rows: 8, created: 1, updated: 1, unchanged: 0, failed: 6 })
  assert.deepEqual(r.errors.map((e) => e.line).sort((x, y) => x - y), [4, 5, 6, 7, 8, 9])
  assert.deepEqual(r.errors.filter((e) => e.column).map((e) => [e.line, e.column]).sort(), [[4, 'price'], [5, 'type']])
  const byLine = Object.fromEntries(r.errors.map((e) => [e.line, e.message]))
  assert.match(byLine[4]!, /nombre attendu : « cher »/)
  assert.match(byLine[5]!, /type de produit ou de variante « inconnu » inconnu/)
  assert.match(byLine[6]!, /attribut « attr_2001 » absent du type « shoes »/)
  assert.match(byLine[7]!, /code en double \(déjà ligne 3\)/)
  assert.match(byLine[8]!, /type obligatoire pour créer un produit/)
  assert.match(byLine[9]!, /seules les feuilles reçoivent des produits/)

  assert.deepEqual(await values('NOUVEAU-1'), { [A.color]: 'red', [A.price]: 12.5 })
  assert.deepEqual(await values('NOUVEAU-1', 2), { [A.name]: 'Bottines' })
  assert.equal((await values(a))[A.color], 'blue')
  assert.equal(await product('NOUVEAU-4'), undefined)
  // Historique et indexation suivent, comme pour toute écriture.
  const [log] = await sql(`SELECT author, changes FROM change_log WHERE product_id = $1 ORDER BY id DESC LIMIT 1`, [(await product(a)).id])
  assert.equal(log.author, `import:${r.id}`)
  assert.ok(log.changes.some((x: any) => x.attributeId === A.color && x.after === 'blue'))
  await drainOutbox(t)
})

test("« vérifier seulement » applique toutes les règles, base comprise, sans rien écrire", async () => {
  const count = await sql('SELECT count(*)::int AS n FROM product')
  const r = await load('essai.csv', csv([
    ['code', 'type', 'category', 'price'], ['ESSAI-1', 'shoes', 'shoes_1', '5'], ['ESSAI-2', 'shoes', 'shoes', '5'], [shoe(3), '', '', '7']
  ]), { dryRun: true })
  assert.deepEqual(r.counts, { rows: 3, created: 1, updated: 1, unchanged: 0, failed: 1 })
  assert.match(r.errors[0]!.message, /seules les feuilles/)
  assert.deepEqual(await sql('SELECT count(*)::int AS n FROM product'), count)
  assert.notEqual((await values(shoe(3)))[A.price], 7)
  assert.equal((await getImport(t, r.id)).dryRun, true)
})

test('cellules vides : ignorées par défaut, effacent la valeur sur demande', async () => {
  const code = shoe(4)
  const before = (await values(code))[A.color]
  assert.equal((await load('vide.csv', csv([['code', 'color'], [code, '']]))).counts.unchanged, 1)
  assert.equal((await values(code))[A.color], before)
  const r = await load('efface.csv', csv([['code', 'color'], [code, '']]), { options: { emptyValues: 'erase' } })
  assert.equal(r.counts.updated, 1)
  assert.equal((await values(code))[A.color], undefined)
})

test('CSV « à la française » : point-virgule, Windows-1252, virgule décimale, dates JJ/MM/AAAA', async () => {
  const code = shoe(5)
  const content = Buffer.from(`code;price;launch;material[fr_FR]\r\n${code};1 234,5;31/12/2025;liège\r\n`, 'latin1')
  const r = await load('francais.csv', content, { options: { decimalSeparator: ',', dateFormat: 'DD/MM/YYYY' } })
  assert.equal(r.draft.analysis.separator, ';')
  assert.equal(r.draft.analysis.encoding, 'windows-1252')
  assert.equal(r.counts.updated, 1, JSON.stringify(r.errors))
  assert.equal((await values(code))[A.price], 1234.5)
  assert.equal((await values(code))[A.launch], '2025-12-31')
  assert.equal((await values(code, 2))[A.material], 'liège')
})

test('fichier Excel : nombres, booléens et dates natifs', async () => {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Produits')
  ws.addRow(['code', 'type', 'category', 'price', 'inStock', 'launch'])
  ws.addRow(['XLSX-1', 'shoes', 'shoes_1', 42.25, true, new Date(Date.UTC(2026, 5, 1))])
  ws.addRow(['XLSX-2', 'shoes', 'shoes_1', { formula: '2*21', result: 42 }, 'non', '2026-06-02'])
  const path = join(dir, 'produits.xlsx')
  await wb.xlsx.writeFile(path)
  const r = await load('produits.xlsx', await import('node:fs/promises').then((f) => f.readFile(path)))
  assert.equal(r.draft.format, 'xlsx')
  assert.deepEqual(r.counts, { rows: 2, created: 2, updated: 0, unchanged: 0, failed: 0 }, JSON.stringify(r.errors))
  assert.deepEqual(await values('XLSX-1'), { [A.price]: 42.25, [A.inStock]: true, [A.launch]: '2026-06-01' })
  assert.deepEqual(await values('XLSX-2'), { [A.price]: 42, [A.inStock]: false, [A.launch]: '2026-06-02' })
})

test('correspondance : proposée depuis les en-têtes, corrigeable, vérifiée', async () => {
  const source = join(dir, 'corr.csv')
  await writeFile(source, csv([['Code', 'Couleur', 'name[fr_FR]', 'name[xx_XX]', 'divers'], [shoe(6), 'pink', 'Nom', 'x', 'y']]))
  const draft = await createImport(t, { source, fileName: 'corr.csv', kind: 'products' })
  const proposal: import('../src/import/mapping.ts').Mapping = draft.mapping // avant deepEqual, qui en réduit le type
  assert.deepEqual(draft.mapping, {
    Code: { field: 'code' }, Couleur: { field: 'ignore' }, 'name[fr_FR]': { attribute: 'name', locale: 'fr_FR' },
    'name[xx_XX]': { field: 'ignore' }, divers: { field: 'ignore' }
  })
  assert.deepEqual(draft.analysis.unknown, ['Couleur', 'name[xx_XX]', 'divers'])
  await assert.rejects(updateImport(t, draft.id, { mapping: { Couleur: { attribute: 'color' } } }), /aucune colonne ne donne le code/)
  await assert.rejects(updateImport(t, draft.id, { mapping: { Code: { field: 'code' }, Couleur: { attribute: 'name' } } }), /demande une langue/)
  await assert.rejects(updateImport(t, draft.id, { mapping: { Code: { field: 'code' }, Couleur: { attribute: 'color' }, divers: { attribute: 'color' } } }),
    /visent la même cible/)
  await updateImport(t, draft.id, { mapping: { ...proposal, Couleur: { attribute: 'color' } } })
  assert.equal((await runImport(t, draft.id)).updated, 1)
  assert.equal((await values(shoe(6)))[A.color], 'pink')
})

test("arborescence : parents après enfants dans le fichier, libellés, et erreurs isolées", async () => {
  const r = await load('arbre.csv', csv([
    ['code', 'parent', 'position', 'label[fr_FR]', 'type', 'name[fr_FR]'],
    ['bottes', 'saisons', '1', 'Bottes', 'rayon', 'Bottes et bottines'], // 2 : parent créé plus bas
    ['saisons', 'pim', '9', 'Saisons', '', ''], // 3
    ['boucle_a', 'boucle_b', '', '', '', ''], // 4 : boucle
    ['boucle_b', 'boucle_a', '', '', '', ''], // 5 : boucle
    ['orphelin', 'absent', '', '', '', ''], // 6 : parent inconnu
    ['sous_feuille', 'shoes_1', '', '', '', ''], // 7 : sous une feuille qui a des produits (refusé par la base)
    ['shoes', '', '3', 'Chaussures', '', ''], // 8 : nœud existant mis à jour (parent vide = racine)
    ['textile', 'pim', '', '', '', ''] // 9 : inchangé
  ]), { kind: 'categories' })
  assert.deepEqual(r.counts, { rows: 8, created: 2, updated: 1, unchanged: 1, failed: 4 }, JSON.stringify(r.errors))
  const byLine = Object.fromEntries(r.errors.map((e) => [e.line, e.message]))
  assert.match(byLine[4] ?? byLine[5]!, /boucle/)
  assert.match(byLine[6]!, /parent « absent » introuvable/)
  assert.match(byLine[7]!, /contient des produits/)
  const nodes = Object.fromEntries((await sql(`SELECT c.code, p.code AS parent, c.position, c.labels FROM category c
    LEFT JOIN category p ON p.id = c.parent_id WHERE c.code IN ('bottes', 'saisons', 'shoes')`)).map((x) => [x.code, x]))
  assert.deepEqual(nodes.bottes, { code: 'bottes', parent: 'saisons', position: 1, labels: { fr_FR: 'Bottes' } })
  assert.equal(nodes.saisons.parent, 'pim')
  assert.deepEqual([nodes.shoes.parent, nodes.shoes.position, nodes.shoes.labels.fr_FR], [null, 3, 'Chaussures'])
  const [named] = await sql(`SELECT values FROM category_values v JOIN category c ON c.id = v.category_id WHERE c.code = 'bottes' AND locale_id = 2`)
  assert.deepEqual(named.values, { [A.name]: 'Bottes et bottines' })
  assert.ok(!(await readdir(join(dir, 'stockage', 'imp'))).some((f) => f.includes('partial')))
})

test('listes de valeurs : code ou libellé, et choix multiple séparé par « | »', async () => {
  const { createAttribute, deleteAttribute, patchDocumentType, getDocumentType, patchOption } = await import('../src/datamodel.ts')
  await deleteAttribute(t, 'attr_10000') // le client de démonstration est à ses 10 000 attributs
  await createAttribute(t, { code: 'labels_multi', dataType: 'options', options: [{ code: 'bio', labels: { fr_FR: 'Biologique' } }, { code: 'vegan' }] })
  const shoes = await getDocumentType(t, 'shoes')
  // shoes porte déjà 2 000 attributs : le dernier cède sa place.
  await patchDocumentType(t, 'shoes', { attributes: [...shoes.attributes.slice(0, -1).map((a) => a.code), 'labels_multi'] })
  await patchOption(t, 'color', 'red', { labels: { fr_FR: 'Rouge' } })
  const r = await load('listes.csv', csv([
    ['code', 'color', 'labels_multi'],
    [shoe(0), 'Rouge', 'biologique | vegan'],
    [shoe(1), 'blue', 'vegan'],
    [shoe(2), 'pourpre', 'bio|inconnu']
  ]), { options: { type: 'shoes' } })
  assert.deepEqual(r.counts, { rows: 3, created: 0, updated: 2, unchanged: 0, failed: 1 })
  assert.deepEqual(r.errors.map((e) => e.column).sort(), ['color', 'labels_multi'], 'toutes les erreurs de la ligne sont relevées')
  const v = await values(shoe(0))
  assert.equal(v[A.color], 'red', 'le libellé « Rouge » devient le code red')
  const id = (await sql(`SELECT id FROM attribute WHERE code = 'labels_multi'`))[0].id
  assert.deepEqual(v[id], ['bio', 'vegan'])

  // L'export écrit le choix multiple avec le même séparateur : le réimporter ne change rien.
  const out = join(dir, 'listes.zip')
  await exportChannel(t, { channel: 'web', out, format: 'csv' })
  const zip = await yauzl.openPromise(out)
  let file = ''
  for await (const entry of zip.eachEntry()) if (entry.fileName === 'produits_shoes.csv') file = (await buffer(await zip.openReadStreamPromise(entry))).toString('utf8')
  assert.match(file, /bio\|vegan/)
  const again = await load('produits_shoes.csv', file)
  assert.equal(again.counts.updated, 0)
})
