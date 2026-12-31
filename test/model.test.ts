import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

// Préfixe propre à ce fichier : node lance les fichiers de test en parallèle.
process.env.PIM_PREFIX = 'pimmod'
const { withTenant } = await import('../src/db.ts')
type Tenant = import('../src/db.ts').Tenant
const { ConflictError, InvalidError, NotFoundError } = await import('../src/errors.ts')
const M = await import('../src/datamodel.ts')
const { drainOutbox } = await import('../src/indexer.ts')
const { loadModel } = await import('../src/model.ts')
const { resolveFilter } = await import('../src/filter.ts')
const { createProduct, getProduct, patchProduct } = await import('../src/products.ts')
const { createCategory, getCategory, patchCategory } = await import('../src/categories.ts')
const { listPurges, runPurges } = await import('../src/purge.ts')
const { searchProducts } = await import('../src/search.ts')
const { closeTenants, createTenant, dropTenant } = await import('../src/tenants.ts')

let t: Tenant

before(async () => {
  await dropTenant('mod')
  await createTenant('mod')
  const { openTenant } = await import('../src/tenants.ts')
  t = await openTenant('mod')
  await M.createLocale(t, { code: 'fr_FR' })
  await M.createLocale(t, { code: 'en_US' })
  await M.createLocale(t, { code: 'fr_BE', fallback: 'fr_FR' })
  await M.createAttribute(t, { code: 'name', dataType: 'text', localizable: true, labels: { fr_FR: 'Nom', en_US: 'Name' } })
  await M.createAttribute(t, { code: 'color', dataType: 'option', filterable: true, labels: { fr_FR: 'Couleur' },
    options: ['red', 'blue', 'green'].map((code) => ({ code })) })
  await M.createAttribute(t, { code: 'weight', dataType: 'number' })
  await M.createDocumentType(t, { code: 'shoes', labels: { fr_FR: 'Chaussures' }, attributes: ['name', 'color', 'weight'] })
})
after(async () => {
  await closeTenants()
})

const sql = <T = any>(text: string, params: unknown[] = []) => withTenant(t, async (c) => (await c.query(text, params)).rows as T[])
const product = (code: string, extra: object = {}) => createProduct(t, {
  code, type: 'shoes', values: { color: 'red', weight: 1.5 }, translations: { fr_FR: { name: `Chaussure ${code}` }, fr_BE: { name: `Godasse ${code}` } }, ...extra
}, 'test')

test('langues : une seule langue de repli, sans chaîne', async () => {
  assert.deepEqual(await M.listLocales(t), [
    { code: 'fr_FR', fallback: null }, { code: 'en_US', fallback: null }, { code: 'fr_BE', fallback: 'fr_FR' }
  ])
  await assert.rejects(M.createLocale(t, { code: 'fr_LU', fallback: 'fr_BE' }), InvalidError, 'repli vers une langue qui a déjà un repli')
  await assert.rejects(M.patchLocale(t, 'fr_FR', { fallback: 'en_US' }), InvalidError, 'une langue de repli ne prend pas de repli')
  await assert.rejects(M.patchLocale(t, 'en_US', { fallback: 'en_US' }), InvalidError)
  await assert.rejects(M.createLocale(t, { code: 'français' }), InvalidError)
  await assert.rejects(M.createLocale(t, { code: 'fr_FR' }), ConflictError)
  await assert.rejects(M.patchLocale(t, 'xx_XX', { fallback: null }), NotFoundError)
  assert.deepEqual(await M.patchLocale(t, 'en_US', { fallback: 'fr_FR' }), { code: 'en_US', fallback: 'fr_FR' })
  assert.deepEqual(await M.patchLocale(t, 'en_US', { fallback: null }), { code: 'en_US', fallback: null })
})

test('attributs : codes, libellés et types', async () => {
  const a = await M.createAttribute(t, {
    code: 'height', dataType: 'number', labels: { fr_FR: ' Hauteur ', en_US: '' }, types: ['shoes']
  })
  assert.deepEqual(a, { code: 'height', dataType: 'number', localizable: false, filterable: false, labels: { fr_FR: 'Hauteur' }, rules: {}, valueType: null, types: ['shoes'] })
  assert.deepEqual((await M.getDocumentType(t, 'shoes')).attributes.map((x) => x.code), ['name', 'color', 'weight', 'height'])
  await assert.rejects(M.createAttribute(t, { code: 'Color', dataType: 'text' }), ConflictError, 'codes comparés sans la casse')
  await assert.rejects(M.createAttribute(t, { code: 'category', dataType: 'text' }), InvalidError, 'réservé par l’import')
  await assert.rejects(M.createAttribute(t, { code: 'a b', dataType: 'text' }), InvalidError)
  await assert.rejects(M.createAttribute(t, { code: 'x', dataType: 'text', labels: { xx_XX: 'X' } }), InvalidError)
  await assert.rejects(M.createAttribute(t, { code: 'x', dataType: 'text', types: ['inconnu'] }), InvalidError)
  assert.deepEqual((await M.patchAttribute(t, 'height', { labels: { en_US: 'Height' } })).attribute.labels, { en_US: 'Height' })
  // Rien n'a été créé par les appels refusés.
  assert.equal((await M.listAttributes(t)).items.length, 4)
})

test('types : ordre des attributs, et un nouvel attribut est aussitôt utilisable', async () => {
  await M.createAttribute(t, { code: 'sole', dataType: 'text' })
  const type = await M.patchDocumentType(t, 'shoes', { attributes: ['color', 'name', 'sole', 'weight', 'height'], labels: { fr_FR: 'Souliers' } })
  assert.deepEqual(type.attributes.map((x) => x.code), ['color', 'name', 'sole', 'weight', 'height'])
  assert.deepEqual(type.labels, { fr_FR: 'Souliers' })
  const p = await product('S1', { values: { color: 'red', sole: 'gomme' } })
  assert.equal(p.values.sole, 'gomme')
  await assert.rejects(M.patchDocumentType(t, 'shoes', { attributes: ['color', 'color'] }), InvalidError)
  await assert.rejects(M.patchDocumentType(t, 'shoes', { attributes: ['inconnu'] }), InvalidError)
  await assert.rejects(M.createDocumentType(t, { code: 'shoes' }), ConflictError)
})

test('retirer un attribut d’un type efface ses valeurs en arrière-plan', async () => {
  for (const code of ['P1', 'P2', 'P3']) await product(code, { values: { color: 'blue', weight: 2, height: 10 } })
  await M.patchDocumentType(t, 'shoes', { attributes: ['color', 'name', 'sole', 'height'] })

  // Le modèle change tout de suite : la valeur n'est plus lue ni écrite...
  const p = await getProduct(t, 'P1')
  assert.equal(p.values.weight, undefined)
  await assert.rejects(patchProduct(t, 'P1', { values: { weight: 3 } }, 'test'), InvalidError)
  // ... mais reste en base jusqu'à la purge, et ne peut pas être rattachée entre-temps.
  assert.equal((await sql(`SELECT count(*)::int AS n FROM product_values WHERE values ? (SELECT id::text FROM attribute WHERE code = 'weight')`))[0].n, 3)
  await assert.rejects(M.patchDocumentType(t, 'shoes', { attributes: ['color', 'name', 'sole', 'height', 'weight'] }), ConflictError)

  assert.equal(await runPurges(t), 3)
  assert.equal((await sql(`SELECT count(*)::int AS n FROM product_values WHERE values ? (SELECT id::text FROM attribute WHERE code = 'weight')`))[0].n, 0)
  const after = await getProduct(t, 'P1')
  assert.equal(after.version, p.version + 1, 'nouvelle version : l’export différentiel reprend le produit')
  const [log] = await sql(`SELECT author, changes FROM change_log c JOIN product p ON p.id = c.product_id WHERE p.code = 'P1' ORDER BY c.id DESC LIMIT 1`)
  assert.equal(log.author, 'modèle')
  assert.match(log.changes[0].purge, /« weight » retiré de « shoes »/)
  assert.equal(log.changes[1].before, 2)
  const [purge] = await listPurges(t)
  assert.equal(purge!.status, 'done')
  assert.equal(purge!.touched, 3)
  // Une fois la purge finie, l'attribut peut revenir, sans ses anciennes valeurs.
  await M.patchDocumentType(t, 'shoes', { attributes: ['color', 'name', 'sole', 'height', 'weight'] })
  assert.equal((await getProduct(t, 'P1')).values.weight, undefined)
})

test('supprimer un attribut : retiré des types, valeurs effacées, identifiant jamais réutilisé', async () => {
  const [{ id }] = await sql(`SELECT id FROM attribute WHERE code = 'height'`)
  await M.deleteAttribute(t, 'height')
  await assert.rejects(M.getAttribute(t, 'height'), NotFoundError)
  assert.ok(!(await M.getDocumentType(t, 'shoes')).attributes.some((a) => a.code === 'height'))
  assert.equal(await runPurges(t), 3)
  assert.equal((await sql(`SELECT count(*)::int AS n FROM product_values WHERE values ? $1`, [String(id)]))[0].n, 0)
  await M.createAttribute(t, { code: 'height', dataType: 'number' })
  const [fresh] = await sql(`SELECT id FROM attribute WHERE code = 'height'`)
  assert.ok(fresh.id > id)
})

test('supprimer une langue : valeurs, libellés et replis', async () => {
  await M.createLocale(t, { code: 'de_DE' })
  await M.createLocale(t, { code: 'de_AT', fallback: 'de_DE' })
  await M.patchAttribute(t, 'name', { labels: { fr_FR: 'Nom', de_DE: 'Name' } })
  await createCategory(t, { code: 'racine', labels: { de_DE: 'Wurzel', fr_FR: 'Racine' } })
  await patchProduct(t, 'P2', { translations: { de_DE: { name: 'Schuh' } } }, 'test')
  const before = await getProduct(t, 'P2')

  await M.deleteLocale(t, 'de_DE')
  assert.deepEqual((await M.listLocales(t)).find((l) => l.code === 'de_AT'), { code: 'de_AT', fallback: null })
  assert.deepEqual((await M.getAttribute(t, 'name')).labels, { fr_FR: 'Nom' })
  assert.deepEqual((await getCategory(t, 'racine')).labels, { fr_FR: 'Racine' })
  assert.equal((await getProduct(t, 'P2')).translations.de_DE, undefined)

  assert.equal(await runPurges(t), 1)
  const p = await getProduct(t, 'P2')
  assert.equal(p.version, before.version + 1)
  assert.deepEqual(p.translations.fr_FR, before.translations.fr_FR)
  assert.equal((await sql(`SELECT count(*)::int AS n FROM product_values WHERE locale_id NOT IN (0, 1, 2, 3, 5)`))[0].n, 0)
})

test('nœuds : retirer un attribut du type de nœud efface ses valeurs', async () => {
  await M.createAttribute(t, { code: 'banner', dataType: 'text' })
  await M.createDocumentType(t, { code: 'rayon', kind: 'category', attributes: ['banner'] })
  await createCategory(t, { code: 'promo', parent: 'racine', type: 'rayon' })
  await patchCategory(t, 'promo', { values: { banner: 'Soldes' } })
  assert.equal((await getCategory(t, 'promo')).values?.banner, 'Soldes')
  await M.patchDocumentType(t, 'rayon', { attributes: [] })
  await runPurges(t)
  assert.equal((await sql(`SELECT count(*)::int AS n FROM category_values WHERE values ? (SELECT id::text FROM attribute WHERE code = 'banner')`))[0].n, 0)
  await assert.rejects(M.deleteDocumentType(t, 'rayon'), ConflictError, 'type encore porté par un nœud')
})

test('un filtre de canal protège ce qu’il utilise', async () => {
  const [{ id }] = await sql(`SELECT id FROM attribute WHERE code = 'color'`)
  await sql(`INSERT INTO channel (code) VALUES ('web')`)
  await sql(`INSERT INTO channel_node (channel_id, code, mode, filter)
             SELECT id, 'rouges', 'dynamic', $1 FROM channel WHERE code = 'web'`, [{ all: [{ attr: id, op: 'eq', value: 'red' }] }])
  await assert.rejects(M.deleteAttribute(t, 'color'), /web\/rouges/)
  await assert.rejects(M.deleteDocumentType(t, 'shoes'), ConflictError, 'type utilisé par des produits')
  await M.createDocumentType(t, { code: 'vide' })
  await M.deleteDocumentType(t, 'vide')
  await assert.rejects(M.getDocumentType(t, 'vide'), NotFoundError)
})

test('rendre un attribut filtrable réindexe les produits du type', async () => {
  await product('F1', { values: { color: 'green', sole: 'cuir' } })
  await drainOutbox(t)
  const model = await withTenant(t, loadModel)
  await assert.rejects(async () => resolveFilter(model, { attr: 'sole', op: 'eq', value: 'cuir' }) && searchProducts(t, model, {
    filter: resolveFilter(model, { attr: 'sole', op: 'eq', value: 'cuir' })
  }), InvalidError)
  const { reindexed } = await M.patchAttribute(t, 'sole', { filterable: true })
  assert.ok(reindexed >= 5)
  await drainOutbox(t)
  const fresh = await withTenant(t, loadModel)
  const found = await searchProducts(t, fresh, { filter: resolveFilter(fresh, { attr: 'sole', op: 'eq', value: 'cuir' }) })
  assert.equal(found.total, 1)
})

// ---- Modèle enrichi : listes, règles, groupes, complétudes ----

const search = async (filter: Parameters<typeof resolveFilter>[1]) => {
  await drainOutbox(t)
  const model = await withTenant(t, loadModel)
  return (await searchProducts(t, model, { filter: resolveFilter(model, filter) })).total
}

test('liste de valeurs : seuls ses codes sont acceptés ; libellés et ordre se modifient', async () => {
  await M.createAttribute(t, {
    code: 'season', dataType: 'option', filterable: true, types: ['shoes'],
    options: [{ code: 'summer', labels: { fr_FR: 'Été' } }, { code: 'winter', labels: { fr_FR: 'Hiver' } }]
  })
  await assert.rejects(M.createAttribute(t, { code: 'x', dataType: 'option', localizable: true }), /ne se traduit pas/)
  await assert.rejects(product('O1', { values: { season: 'autumn' } }), /« autumn » absent\(e\) de la liste/)
  await product('O1', { values: { season: 'summer' } })
  await M.createOption(t, 'season', { code: 'autumn', labels: { fr_FR: 'Automne' }, position: 2 })
  await assert.rejects(M.createOption(t, 'season', { code: 'autumn' }), ConflictError)
  await assert.rejects(M.createOption(t, 'season', { code: 'a|b' }), InvalidError)
  await M.patchOption(t, 'season', 'winter', { labels: { fr_FR: 'Hiver', en_US: 'Winter' }, position: 1 })
  assert.deepEqual((await M.listOptions(t, 'season')).map((o) => o.code), ['winter', 'summer', 'autumn'])
  assert.equal((await patchProduct(t, 'O1', { values: { season: 'autumn' } }, 'test')).values.season, 'autumn')
  await assert.rejects(M.listOptions(t, 'weight'), /n'est pas une liste/)
})

test('choix multiple : une liste de codes, filtrable valeur par valeur, vidée par une liste vide', async () => {
  await M.createAttribute(t, {
    code: 'tags', dataType: 'options', filterable: true, types: ['shoes'], options: ['eco', 'promo', 'new'].map((code) => ({ code }))
  })
  await product('M1', { values: { tags: ['eco', 'promo'] } })
  await product('M2', { values: { tags: ['promo'] } })
  await assert.rejects(product('M3', { values: { tags: ['eco', 'eco'] } }), /deux fois/)
  await assert.rejects(product('M3', { values: { tags: 'eco' } }), InvalidError)
  assert.equal(await search({ attr: 'tags', op: 'eq', value: 'promo' }), 2)
  assert.equal(await search({ attr: 'tags', op: 'eq', value: 'eco' }), 1)
  assert.equal(await search({ attr: 'tags', op: 'in', value: ['eco', 'new'] }), 1)
  assert.equal((await patchProduct(t, 'M2', { values: { tags: [] } }, 'test')).values.tags, undefined)
})

test('supprimer une valeur de liste l’efface des fiches, en choix simple comme multiple', async () => {
  await patchProduct(t, 'M2', { values: { tags: ['promo'] } }, 'test')
  await M.deleteOption(t, 'tags', 'promo')
  await M.deleteOption(t, 'season', 'autumn')
  await assert.rejects(M.createOption(t, 'tags', { code: 'promo' }), /effacement/, 'pas de retour tant que l’effacement n’est pas fini')
  assert.equal(await runPurges(t), 3)
  assert.deepEqual((await getProduct(t, 'M1')).values.tags, ['eco'], 'la valeur sort de la liste')
  assert.equal((await getProduct(t, 'M2')).values.tags, undefined, 'liste vidée : valeur effacée')
  assert.equal((await getProduct(t, 'O1')).values.season, undefined)
  const [log] = await sql(`SELECT changes FROM change_log c JOIN product p ON p.id = c.product_id WHERE p.code = 'M1' ORDER BY c.id DESC LIMIT 1`)
  assert.deepEqual([log.changes[1].before, log.changes[1].after], [['eco', 'promo'], ['eco']])
  await M.createOption(t, 'tags', { code: 'promo' })
})

test('règles de validation : longueur, bornes, décimales, dates', async () => {
  await M.patchAttribute(t, 'sole', { rules: { maxLength: 5 } })
  await M.patchAttribute(t, 'weight', { rules: { min: 0, max: 10, decimals: 1 } })
  await assert.rejects(patchProduct(t, 'M1', { values: { sole: 'caoutchouc' } }, 'test'), /10 caractères pour 5 au plus/)
  await assert.rejects(patchProduct(t, 'M1', { values: { weight: 12 } }, 'test'), /supérieur au maximum 10/)
  await assert.rejects(patchProduct(t, 'M1', { values: { weight: -1 } }, 'test'), /inférieur au minimum 0/)
  await assert.rejects(patchProduct(t, 'M1', { values: { weight: 1.25 } }, 'test'), /plus de 1 décimale/)
  assert.equal((await patchProduct(t, 'M1', { values: { weight: 1.5, sole: 'cuir' } }, 'test')).values.weight, 1.5)
  await assert.rejects(M.patchAttribute(t, 'weight', { rules: { maxLength: 3 } }), /sans objet/)
  await assert.rejects(M.patchAttribute(t, 'weight', { rules: { min: 5, max: 1 } }), /minimum dépasse/)
  await M.createAttribute(t, { code: 'launch', dataType: 'date', types: ['shoes'], rules: { min: '2020-01-01' } })
  await assert.rejects(patchProduct(t, 'M1', { values: { launch: '2019-12-31' } }, 'test'), /antérieure au 2020-01-01/)
  await M.patchAttribute(t, 'weight', { rules: { min: null, max: null, decimals: null } })
  assert.deepEqual((await M.getAttribute(t, 'weight')).rules, {})
})

// Comme dans l'ancien PIM, un attribut se range dans un groupe de niveau 3 (onglet › section › bloc), ou sans groupe.
const SECTIONS = [{ code: 'fiche' }, { code: 'contenu', parent: 'fiche' }]
test('groupes : sections ordonnées du type ; un code seul garde son groupe', async () => {
  const type = await M.patchDocumentType(t, 'shoes', {
    groups: [...SECTIONS, { code: 'marketing', labels: { fr_FR: 'Marketing' }, parent: 'contenu' }, { code: 'logistique', parent: 'contenu' }],
    attributes: [{ code: 'name', group: 'marketing' }, { code: 'color', group: 'marketing' }, { code: 'weight', group: 'logistique' },
      'sole', 'height', 'season', 'tags', 'launch']
  })
  assert.deepEqual(type.groups.map((g) => g.code), ['fiche', 'contenu', 'marketing', 'logistique'])
  assert.deepEqual(type.attributes.slice(0, 4).map((a) => [a.code, a.group]), [['name', 'marketing'], ['color', 'marketing'], ['weight', 'logistique'], ['sole', null]])
  const reordered = await M.patchDocumentType(t, 'shoes', { attributes: ['weight', 'name', 'color', 'sole', 'height', 'season', 'tags', 'launch'] })
  assert.equal(reordered.attributes[0]!.group, 'logistique', 'groupe gardé')
  const removed = await M.patchDocumentType(t, 'shoes', { groups: [...SECTIONS, { code: 'marketing', labels: { fr_FR: 'Marketing' }, parent: 'contenu' }] })
  assert.equal(removed.attributes.find((a) => a.code === 'weight')!.group, null, 'groupe supprimé : attribut sans groupe')
  await assert.rejects(M.patchDocumentType(t, 'shoes', { attributes: [{ code: 'name', group: 'inconnu' }] }), /groupe « inconnu » inconnu/)
  // Ni au niveau 1, ni au niveau 2.
  await assert.rejects(M.patchDocumentType(t, 'shoes', { attributes: [{ code: 'name', group: 'contenu' }] }),
    /un attribut ne se range que dans un groupe de niveau 3, ou sans groupe : « name » \(groupe « contenu », niveau 2\)/)
  await assert.rejects(M.patchDocumentType(t, 'shoes', { attributes: [{ code: 'name', group: 'fiche' }] }), /niveau 1/)
  // La base le garantit aussi, à la validation, quel que soit le chemin.
  await assert.rejects(sql(`UPDATE document_type_attribute SET group_id = (SELECT id FROM attribute_group WHERE code = 'contenu')
                            WHERE attribute_id = (SELECT id FROM attribute WHERE code = 'name')`), /groupe « contenu » est au niveau 2/)
})

test('complétudes : taux par langue avec la langue de repli, et filtre de recherche', async () => {
  const type = await M.patchDocumentType(t, 'shoes', { completeness: [{ code: 'web', labels: { fr_FR: 'Web' }, attributes: ['name', 'color'] }] })
  assert.deepEqual(type.completeness, [{ code: 'web', labels: { fr_FR: 'Web' }, attributes: ['name', 'color'], links: [] }])
  await assert.rejects(M.patchDocumentType(t, 'shoes', { completeness: [{ code: 'web', attributes: ['banner'] }] }), /absent du type/)
  await product('C1', { values: { color: 'red' }, translations: { fr_FR: { name: 'Botte' } } })
  await product('C2', { values: {}, translations: { fr_FR: { name: 'Sandale' } } })
  const c1 = (await getProduct(t, 'C1')).completeness.web!
  assert.deepEqual(c1.fr_FR, { percent: 100, missing: [], missingLinks: [] })
  assert.deepEqual(c1.fr_BE, { percent: 100, missing: [], missingLinks: [] }, 'fr_BE reprend le nom de fr_FR')
  assert.deepEqual(c1.en_US, { percent: 50, missing: ['name'], missingLinks: [] })
  assert.deepEqual((await getProduct(t, 'C2')).completeness.web!.fr_FR, { percent: 50, missing: ['color'], missingLinks: [] })
  const complete = await search({ completeness: 'web', type: 'shoes', locale: 'fr_FR', min: 100 })
  const all = await search({ type: 'shoes' } as never)
  assert.ok(complete >= 1 && complete < all, `${complete} complets sur ${all}`)
  assert.equal(await search({ all: [{ completeness: 'web', type: 'shoes', locale: 'fr_FR', min: 100 }, { attr: 'color', op: 'eq', value: 'red' }] } as never) >= 1, true)
  // Retirer un attribut de la complétude change le taux de tous les produits du type.
  await M.patchDocumentType(t, 'shoes', { completeness: [{ code: 'web', attributes: ['name'] }] })
  assert.deepEqual((await getProduct(t, 'C2')).completeness.web!.fr_FR, { percent: 100, missing: [], missingLinks: [] })
  assert.equal(await search({ completeness: 'web', type: 'shoes', locale: 'fr_FR', max: 99 }), await search({ completeness: 'web', type: 'shoes', locale: 'fr_FR', max: 0 }))
})

test('groupes imbriqués : trois niveaux au plus sous le type, sans boucle', async () => {
  const type = await M.patchDocumentType(t, 'shoes', {
    groups: [{ code: 'textes', parent: 'marketing' }, { code: 'marketing' }, { code: 'courts', parent: 'textes' }],
    attributes: [{ code: 'name', group: 'courts' }, { code: 'color', group: null }, 'weight', 'sole', 'height', 'season', 'tags', 'launch']
  })
  assert.deepEqual(type.groups.map((g) => [g.code, g.parent]), [['textes', 'marketing'], ['marketing', null], ['courts', 'textes']])
  assert.equal(type.attributes.find((a) => a.code === 'name')!.group, 'courts', 'un attribut peut aller dans un sous-groupe')
  await assert.rejects(M.patchDocumentType(t, 'shoes', { groups: [{ code: 'marketing' }, { code: 'textes', parent: 'marketing' },
    { code: 'courts', parent: 'textes' }, { code: 'trop', parent: 'courts' }] }), /3 niveaux au plus/)
  await assert.rejects(M.patchDocumentType(t, 'shoes', { groups: [{ code: 'a', parent: 'b' }, { code: 'b', parent: 'a' }] }), /boucle/)
  await assert.rejects(M.patchDocumentType(t, 'shoes', { groups: [{ code: 'a', parent: 'inconnu' }] }), /absent de la liste/)
  // Un groupe qui range des attributs ne quitte pas le niveau 3 : ni en le déplaçant, ni en supprimant son parent.
  await assert.rejects(M.patchDocumentType(t, 'shoes', { groups: [{ code: 'marketing' }, { code: 'courts' }] }), /« name » \(groupe « courts », niveau 1\)/)
  await assert.rejects(M.patchDocumentType(t, 'shoes', { groups: [{ code: 'textes' }, { code: 'courts', parent: 'textes' }] }), /niveau 2/)
  // Vidé d'abord, il se déplace librement.
  const moved = await M.patchDocumentType(t, 'shoes', { groups: [{ code: 'marketing' }, { code: 'courts' }], attributes: [{ code: 'name', group: null }] })
  assert.deepEqual(moved.groups.map((g) => [g.code, g.parent]), [['marketing', null], ['courts', null]])
  assert.equal(moved.attributes.find((a) => a.code === 'name')!.group, null)
})
