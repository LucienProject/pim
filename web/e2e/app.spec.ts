import { expect, test, type Page } from '@playwright/test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'

const state = fileURLToPath(new URL('./.state', import.meta.url))
const token = () => readFileSync(`${state}/token`, 'utf8')
const password = () => readFileSync(`${state}/password`, 'utf8')
const shot = (page: Page, name: string) => { mkdirSync(`${state}/shots`, { recursive: true }); return page.screenshot({ path: `${state}/shots/${name}.png`, fullPage: true }) }
const api = async (page: Page, method: string, path: string, body?: unknown) =>
  page.request.fetch(`/v1${path}`, { method, headers: { Authorization: `Bearer ${token()}` }, data: body })

async function login(page: Page, email = 'admin@e2e.test', secret = password()) {
  await page.goto('/')
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Mot de passe').fill(secret)
  await page.getByRole('button', { name: 'Se connecter' }).click()
  await expect(page.getByRole('heading', { name: 'Produits' })).toBeVisible()
}

/** Choix dans un Select Mantine : on tape pour filtrer, puis on clique l'option. */
async function choose(page: Page, label: string | RegExp, search: string, option: string | RegExp) {
  const box = page.getByRole('combobox', { name: label })
  await box.click()
  if (await box.isEditable()) await box.fill(search) // sélecteur avec recherche
  await page.getByRole('option', { name: option }).first().click()
}

test('connexion : mot de passe refusé, puis accepté ; déconnexion', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Email').fill('admin@e2e.test')
  await page.getByLabel('Mot de passe').fill('pas le bon mot de passe')
  await page.getByRole('button', { name: 'Se connecter' }).click()
  await expect(page.getByText('email ou mot de passe incorrect')).toBeVisible()
  await shot(page, '01-connexion')
  await login(page)
  // La session survit au rechargement (cookie HttpOnly), puis se ferme.
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Produits' })).toBeVisible()
  await page.getByRole('button', { name: 'Admin E2E' }).click()
  await page.getByRole('menuitem', { name: 'Se déconnecter' }).click()
  await expect(page.getByRole('heading', { name: 'Connexion' })).toBeVisible()
})

test('recherche par branche, fiche produit, modification enregistrée', async ({ page }) => {
  await login(page)
  await expect(page.getByText('3 000 produits')).toBeVisible()
  await choose(page, 'Branche', 'pim/textile', /^pim\/textile — /)
  await expect(page.getByText(/^[0-9 ]+ produits$/)).not.toHaveText('3 000 produits')
  await shot(page, '02-recherche')
  await page.getByRole('link', { name: /^SKU-/ }).first().click()
  await expect(page.getByRole('heading', { name: /^SKU-/ })).toBeVisible()
  await shot(page, '03-fiche')
  const price = page.getByRole('textbox', { name: 'price' })
  await price.fill('123,45')
  await page.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(page.getByText('Enregistré (version 2)')).toBeVisible()
  await page.reload()
  await expect(page.getByRole('textbox', { name: 'price' })).toHaveValue('123,45')
})

test("conflit : la fiche a changé entre la lecture et l'enregistrement", async ({ page }) => {
  await login(page)
  await page.goto('/products/SKU-00000010')
  await choose(page, 'color', 'purple', 'purple') // liste de valeurs : choix dans la liste
  // Quelqu'un d'autre enregistre entre-temps.
  expect((await api(page, 'PATCH', '/products/SKU-00000010', { values: { color: 'orange' } })).ok()).toBe(true)
  await page.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(page.getByText(/modifié entre-temps/)).toBeVisible()
})

test('arborescence : créer, renommer puis supprimer un nœud', async ({ page }) => {
  await login(page)
  await page.getByRole('link', { name: 'Arborescence' }).click()
  await page.getByText('Rayon textile', { exact: true }).click()
  await page.getByRole('button', { name: 'Nouveau nœud' }).click()
  const dialog = page.getByRole('dialog', { name: 'Nouveau nœud' })
  await dialog.getByLabel('Code').fill('promo_e2e')
  await dialog.getByLabel('Libellé (fr_FR)').fill('Promo')
  await dialog.getByRole('button', { name: 'Créer' }).click()
  await expect(dialog).toBeHidden()
  // Le nouveau nœud est affiché, comme dans le PIM Quable : son nom, son chemin, ses produits (aucun).
  await expect(page.getByRole('heading', { name: 'Promo' })).toBeVisible()
  await expect(page.getByText('pim / textile / promo_e2e', { exact: true })).toBeVisible()
  await expect(page.getByText('Aucun produit dans ce nœud')).toBeVisible()
  await shot(page, '04-arborescence')
  // Le crayon ouvre la fiche du nœud.
  await page.getByRole('button', { name: 'Modifier le nœud' }).click()
  const node = page.getByRole('dialog')
  await expect(node.getByRole('heading', { name: 'promo_e2e' })).toBeVisible()
  await expect(node.getByText('pim/textile/promo_e2e', { exact: true })).toBeVisible()
  await node.getByLabel('Libellé (fr_FR)').fill('Promotions')
  await node.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(page.getByText('Nœud enregistré')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(node).toBeHidden()
  await expect(page.getByRole('heading', { name: 'Promotions' })).toBeVisible()
  page.once('dialog', (d) => d.accept())
  await page.getByRole('button', { name: 'Supprimer le nœud' }).click()
  await expect(page.getByText('Nœud « promo_e2e » supprimé')).toBeVisible()
  await expect(page.getByText('Promotions')).toHaveCount(0)
})

test('import : dépôt, correction de la correspondance, vérification, import et rapport', async ({ page }) => {
  await login(page)
  await page.getByRole('link', { name: 'Imports' }).click()
  const file = `${state}/import-e2e.csv`
  writeFileSync(file, 'code,price,couleur\r\nE2E-1,10,red\r\nSKU-00000020,abc,blue\r\n')
  await page.locator('input[type=file]').setInputFiles(file)
  await expect(page.getByRole('heading', { name: 'import-e2e.csv' })).toBeVisible()
  await expect(page.getByText('Colonnes non reconnues')).toContainText('couleur')
  await choose(page, 'Cible de couleur', 'color', 'color')
  await choose(page, 'Type des produits créés', 'shoes', 'shoes')
  await shot(page, '05-correspondance')
  await page.getByRole('button', { name: 'Vérifier' }).click()
  await expect(page.getByText("Vérification seulement : rien n'a été enregistré.")).toBeVisible()
  await page.getByRole('button', { name: 'Importer', exact: true }).click()
  await expect(page.getByText('nombre attendu : « abc »')).toBeVisible()
  await expect(page.getByText("Vérification seulement")).toHaveCount(0)
  await shot(page, '06-rapport')
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Télécharger le rapport complet' }).click()
  expect((await download).suggestedFilename()).toMatch(/erreurs\.csv$/)
  expect((await api(page, 'GET', '/products/E2E-1')).ok()).toBe(true)
})

test('export : lancement, suivi puis téléchargement', async ({ page }) => {
  await login(page)
  await page.getByRole('link', { name: 'Exports' }).click()
  await page.getByRole('button', { name: "Lancer l'export" }).click()
  const button = page.getByRole('button', { name: 'Télécharger' }).first()
  await expect(button).toBeVisible({ timeout: 30_000 })
  await shot(page, '07-exports')
  const download = page.waitForEvent('download')
  await button.click()
  expect((await download).suggestedFilename()).toMatch(/^export-web-\d+\.zip$/)
})

test('modèle : attribut, type, langue, et effacement des valeurs d’un attribut retiré', async ({ page }) => {
  await login(page)
  await page.getByRole('link', { name: 'Modèle' }).click()
  await expect(page.getByRole('heading', { name: 'Modèle de données' })).toBeVisible()

  // Le client de démonstration a ses 10 000 attributs : on en supprime un inutilisé avant d'en créer un.
  await page.getByPlaceholder('Chercher par code ou libellé').fill('attr_10000')
  await page.getByRole('cell', { name: 'attr_10000', exact: true }).click()
  const edit = page.getByRole('dialog')
  await expect(edit.getByText('Porté par aucun type')).toBeVisible()
  page.once('dialog', (d) => d.accept())
  await edit.getByRole('button', { name: 'Supprimer' }).click()
  await expect(page.getByText('Attribut « attr_10000 » supprimé')).toBeVisible()

  await page.getByRole('button', { name: 'Nouvel attribut' }).click()
  const create = page.getByRole('dialog', { name: 'Nouvel attribut' })
  await create.getByLabel('Code').fill('eco_score')
  await create.getByLabel('Libellé (fr_FR)').fill('Éco-score')
  await choose(page, 'Type de données', 'Nombre', 'Nombre')
  await create.getByRole('button', { name: 'Créer' }).click()
  await expect(page.getByText('Attribut « eco_score » créé')).toBeVisible()

  // Un type « Sacs » qui porte la couleur et le nouvel attribut.
  await page.getByRole('tab', { name: 'Types de document' }).click()
  await page.getByRole('button', { name: 'Nouveau type' }).click()
  const newType = page.getByRole('dialog', { name: 'Nouveau type de document' })
  await newType.getByLabel('Code').fill('bags')
  await newType.getByLabel('Libellé (fr_FR)').fill('Sacs')
  await newType.getByRole('button', { name: 'Créer' }).click()
  await expect(page.getByRole('heading', { name: 'bags' })).toBeVisible()
  await choose(page, /^Attributs/, 'color', /^color$/)
  await choose(page, /^Attributs/, 'eco', 'Éco-score (eco_score)')
  await page.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(page.getByText('Type enregistré')).toBeVisible()
  await expect(page.getByText('Attributs (2 / 2 000)')).toBeVisible()
  await shot(page, '07-modele-type')

  // La fiche affiche le libellé de l'attribut.
  expect((await api(page, 'POST', '/products', { code: 'SAC-E2E', type: 'bags', values: { color: 'red', eco_score: 7 } })).status()).toBe(201)
  await page.goto('/products/SAC-E2E')
  await expect(page.getByText('Éco-score')).toBeVisible()

  // Retirer l'attribut du type : la fiche ne le montre plus, et ses valeurs sont effacées en arrière-plan.
  await page.getByRole('link', { name: 'Modèle' }).click()
  await page.getByRole('tab', { name: 'Types de document' }).click()
  await page.getByRole('button', { name: /^Sacs/ }).click()
  await page.getByRole('button', { name: 'Retirer eco_score' }).click()
  await expect(page.getByText('1 attribut(s) retiré(s) : leurs valeurs seront effacées')).toBeVisible()
  page.once('dialog', (d) => d.accept())
  await page.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(page.getByText('Type enregistré')).toBeVisible()
  await expect.poll(async () => (await (await api(page, 'GET', '/purges')).json())
    .find((p: { description: string }) => p.description.includes('eco_score'))?.status).toBe('done')
  const sac = await (await api(page, 'GET', '/products/SAC-E2E')).json()
  expect(sac.values).toEqual({ color: 'red' })
  expect(sac.version).toBe(2)

  // Langues : la 30e est atteinte, on en remplace une.
  await page.getByRole('tab', { name: 'Langues' }).click()
  page.once('dialog', (d) => d.accept())
  await page.getByRole('row', { name: /ko_KR/ }).getByRole('button', { name: 'Supprimer' }).click()
  await expect(page.getByRole('cell', { name: 'ko_KR' })).toHaveCount(0)
  await page.getByLabel('Nouvelle langue').fill('es_AR')
  await choose(page, /^Langue de repli$/, 'es_ES', 'es_ES')
  await page.getByRole('button', { name: 'Ajouter' }).click()
  await expect(page.getByRole('cell', { name: 'es_AR' })).toBeVisible()
  await shot(page, '08-modele-langues')

  expect((await api(page, 'DELETE', '/products/SAC-E2E')).status()).toBe(204)
  expect((await api(page, 'DELETE', '/document-types/bags')).status()).toBe(204)
})

test('inscription : un nouvel espace, vide, dont on est administrateur', async ({ page }) => {
  await page.goto('/signup')
  await page.getByLabel('Société').fill('Atelier E2E')
  await page.getByLabel('Votre nom').fill('Camille')
  await page.getByLabel('Email').fill(`camille.${Date.now()}@e2e.test`)
  await page.getByLabel('Mot de passe').fill('un mot de passe solide')
  await page.getByRole('button', { name: "Créer l'espace" }).click()
  await expect(page.getByRole('heading', { name: 'Produits' })).toBeVisible({ timeout: 15_000 })
  await expect(page.getByText('Atelier E2E')).toBeVisible()
  await expect(page.getByText('0 produits')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Utilisateurs' })).toBeVisible()
  await shot(page, '09-inscription')
})

test('invitation : un lecteur rejoint l’espace et ne peut que consulter', async ({ page, browser }) => {
  await login(page)
  await page.getByRole('link', { name: 'Utilisateurs' }).click()
  const email = `lecteur.${Date.now()}@e2e.test`
  await page.getByLabel('Email').fill(email)
  await choose(page, /^Rôle$/, 'Lecteur', 'Lecteur')
  await page.getByRole('button', { name: 'Inviter' }).click()
  const link = (await page.locator('code').filter({ hasText: '/invitation?token=' }).textContent())!
  await expect(page.getByText(email)).toBeVisible()
  await shot(page, '10-utilisateurs')

  // Le lien s'ouvre dans un autre navigateur, sans session.
  const other = await browser.newContext({ baseURL: 'http://127.0.0.1:4999', locale: 'fr-FR' })
  const reader = await other.newPage()
  await reader.goto(new URL(link).pathname + new URL(link).search)
  await expect(reader.getByRole('heading', { name: /^Rejoindre/ })).toBeVisible()
  await reader.getByLabel('Votre nom').fill('Lou Lecteur')
  await reader.getByLabel('Choisissez un mot de passe').fill('mot de passe du lecteur')
  await reader.getByRole('button', { name: "Rejoindre l'espace" }).click()
  await expect(reader.getByRole('heading', { name: 'Produits' })).toBeVisible()
  await expect(reader.getByRole('link', { name: 'Modèle' })).toHaveCount(0)
  await expect(reader.getByRole('link', { name: 'Utilisateurs' })).toHaveCount(0)
  await reader.goto('/products/SKU-00000005')
  await expect(reader.getByText('Lecture seule')).toBeVisible()
  await expect(reader.getByRole('button', { name: 'Enregistrer' })).toHaveCount(0)
  await shot(reader, '11-lecteur')
  await other.close()

  // L'admin le voit parmi les membres, et le retire.
  await page.reload()
  const row = page.getByRole('row', { name: new RegExp(email.replace('.', '\\.')) })
  await expect(row).toContainText('Lou Lecteur')
  page.once('dialog', (d) => d.accept())
  await row.getByRole('button', { name: 'Retirer' }).click()
  await expect(page.getByText(email)).toHaveCount(0)
})

test('modèle enrichi : liste à choix multiple, groupe, complétude jusqu’à 100 %', async ({ page }) => {
  await login(page)
  await page.getByRole('link', { name: 'Modèle' }).click()
  // Une place parmi les 10 000 attributs du client de démonstration.
  await page.getByPlaceholder('Chercher par code ou libellé').fill('attr_9999')
  await page.getByRole('cell', { name: 'attr_9999', exact: true }).click()
  page.once('dialog', (d) => d.accept())
  await page.getByRole('dialog').getByRole('button', { name: 'Supprimer' }).click()
  await expect(page.getByText('Attribut « attr_9999 » supprimé')).toBeVisible()

  await page.getByRole('button', { name: 'Nouvel attribut' }).click()
  const create = page.getByRole('dialog', { name: 'Nouvel attribut' })
  await create.getByLabel('Code').fill('matiere')
  await create.getByLabel('Libellé (fr_FR)').fill('Matière')
  await choose(page, 'Type de données', 'multiple', 'Liste (choix multiple)')
  await create.getByRole('button', { name: 'Créer' }).click()
  await expect(page.getByText('Attribut « matiere » créé')).toBeVisible()
  await page.getByPlaceholder('Chercher par code ou libellé').fill('matiere')
  await page.getByRole('cell', { name: 'matiere', exact: true }).click()
  const edit = page.getByRole('dialog')
  for (const [code, label] of [['cuir', 'Cuir'], ['coton', 'Coton']] as const) {
    await edit.getByLabel('Nouvelle valeur (code)').fill(code)
    await edit.getByLabel('Libellé (fr_FR)', { exact: true }).last().fill(label)
    await edit.getByRole('button', { name: 'Ajouter' }).click()
    await expect(edit.getByText(code, { exact: true })).toBeVisible()
  }
  await shot(page, '12-valeurs')
  await page.keyboard.press('Escape')

  // Un type « Paniers » : couleur et matière, un groupe, une complétude « Web ».
  await page.getByRole('tab', { name: 'Types de document' }).click()
  await page.getByRole('button', { name: 'Nouveau type' }).click()
  const newType = page.getByRole('dialog', { name: 'Nouveau type de document' })
  await newType.getByLabel('Code').fill('paniers')
  await newType.getByLabel('Libellé (fr_FR)').fill('Paniers')
  await newType.getByRole('button', { name: 'Créer' }).click()
  await expect(page.getByRole('heading', { name: 'paniers' })).toBeVisible()
  await choose(page, /^Attributs \(/, 'color', /^color$/)
  await choose(page, /^Attributs \(/, 'matiere', 'Matière (matiere)')
  await page.getByRole('tab', { name: /^Groupes/ }).click()
  const groupsPanel = page.getByRole('tabpanel', { name: /^Groupes/ })
  // Comme dans l'ancien PIM, un attribut se range dans un groupe de niveau 3 : Fiche › Détails › Composition.
  for (const [code, label] of [['fiche', 'Fiche'], ['details', 'Détails'], ['composition', 'Composition']] as const) {
    await groupsPanel.getByLabel('Nouveau groupe (code)').fill(code)
    await groupsPanel.getByLabel('Libellé (fr_FR)').fill(label)
    await groupsPanel.getByRole('button', { name: 'Ajouter' }).click()
  }
  await choose(page, 'Parent du groupe details', 'Fiche', /^Fiche$/)
  await choose(page, 'Parent du groupe composition', 'Détails', 'Fiche › Détails')
  await page.getByRole('tab', { name: /^Attributs \(/ }).click()
  await choose(page, 'Groupe de matiere', 'Composition', 'Fiche › Détails › Composition')
  await page.getByRole('tab', { name: /^Complétudes/ }).click()
  const completenessPanel = page.getByRole('tabpanel', { name: /^Complétudes/ })
  await completenessPanel.getByLabel('Nouvelle complétude (code)').fill('web')
  await completenessPanel.getByLabel('Libellé (fr_FR)').fill('Web')
  await completenessPanel.getByRole('button', { name: 'Ajouter' }).click()
  const attrs = page.getByRole('combobox', { name: 'Attributs de la complétude web' })
  for (const option of [/^color$/, 'Matière (matiere)']) {
    await attrs.click()
    await page.getByRole('option', { name: option }).click()
  }
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(page.getByText('Type enregistré')).toBeVisible()
  await shot(page, '13-completude')

  // Une fiche à moitié remplie, complétée dans l'interface.
  expect((await api(page, 'POST', '/products', { code: 'PAN-1', type: 'paniers', values: { color: 'red' } })).status()).toBe(201)
  await page.goto('/products/PAN-1')
  await expect(page.getByLabel('Complétude Web 50 %')).toBeVisible()
  // Les groupes du modèle font la fiche : Fiche (onglet) › Détails (sous-onglet) › Composition (section).
  await expect(page.getByRole('tab', { name: 'Fiche' })).toBeVisible()
  await expect(page.getByText('Composition', { exact: true })).toBeVisible()
  const matiere = page.getByRole('combobox', { name: 'matiere' })
  await matiere.click()
  await page.getByRole('option', { name: 'Cuir' }).click()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(page.getByLabel('Complétude Web 100 %')).toBeVisible()
  await shot(page, '14-fiche-groupes')

  // La recherche filtre sur la complétude.
  await page.goto('/products?type=paniers&completeness=web&min=100')
  await expect(page.getByRole('link', { name: 'PAN-1' })).toBeVisible()

  expect((await api(page, 'DELETE', '/products/PAN-1')).status()).toBe(204)
  expect((await api(page, 'DELETE', '/document-types/paniers')).status()).toBe(204)
})

test('médias et liens : une image envoyée, liée à une fiche, et la complétude atteint 100 %', async ({ page }) => {
  await login(page)
  // Une image (PNG d'un pixel) déposée dans la médiathèque ; le worker en fait les vignettes.
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')
  await page.getByRole('link', { name: 'Médias' }).click()
  await page.locator('input[type=file]').setInputFiles({ name: 'Lampe Néon.png', mimeType: 'image/png', buffer: pixel })
  await expect(page.getByText('1 fichier(s) ajouté(s)')).toBeVisible()
  const card = page.getByLabel('Média lampe-neon')
  await expect(card.getByRole('img', { name: 'lampe-neon' })).toBeVisible({ timeout: 15_000 })
  await shot(page, '15-medias')

  // Un type « Lampes » avec des visuels, exigés par la complétude « Web ».
  expect((await api(page, 'POST', '/document-types', { code: 'lampes', labels: { fr_FR: 'Lampes' }, attributes: ['color'] })).status()).toBe(201)
  await page.goto('/model') // le type vient d'être créé par l'API : on recharge l'écran
  await page.getByRole('tab', { name: 'Types de document' }).click()
  await page.getByRole('button', { name: /^Lampes/ }).click()
  await page.getByRole('tab', { name: /^Liens/ }).click()
  const linksPanel = page.getByRole('tabpanel', { name: /^Liens/ })
  await linksPanel.getByLabel('Nouveau type de lien (code)').fill('visuels')
  await linksPanel.getByLabel('Libellé (fr_FR)').fill('Visuels')
  await linksPanel.getByRole('button', { name: 'Ajouter' }).click()
  await page.getByRole('tab', { name: /^Complétudes/ }).click()
  const completenessPanel = page.getByRole('tabpanel', { name: /^Complétudes/ })
  await completenessPanel.getByLabel('Nouvelle complétude (code)').fill('web')
  await completenessPanel.getByLabel('Libellé (fr_FR)').fill('Web')
  await completenessPanel.getByRole('button', { name: 'Ajouter' }).click()
  await completenessPanel.getByLabel('Minimum de liens visuels pour web').fill('1')
  await page.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(page.getByText('Type enregistré')).toBeVisible()

  expect((await api(page, 'POST', '/products', { code: 'LAMPE-1', type: 'lampes' })).status()).toBe(201)
  await page.goto('/products/LAMPE-1')
  await expect(page.getByLabel('Complétude Web 0 %')).toBeVisible()
  // Chaque type de lien a son onglet dans la fiche, comme dans le PIM Quable.
  await page.getByRole('tab', { name: /^Visuels/ }).click()
  await page.getByRole('button', { name: 'Ajouter un média' }).click()
  await page.getByLabel('Choisir lampe-neon').click()
  await page.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(page.getByLabel('Complétude Web 100 %')).toBeVisible()
  await expect(page.getByRole('img', { name: 'lampe-neon' }).first()).toBeVisible()
  await shot(page, '16-fiche-liens')
  expect((await (await api(page, 'GET', '/products/LAMPE-1')).json()).links).toEqual({ visuels: ['lampe-neon'] })

  expect((await api(page, 'DELETE', '/products/LAMPE-1')).status()).toBe(204)
  expect((await api(page, 'DELETE', '/document-types/lampes')).status()).toBe(204)
  expect((await api(page, 'DELETE', '/media/lampe-neon')).status()).toBe(204)
})

test('liens sur un nœud : un produit mis en vitrine dans un rayon', async ({ page }) => {
  // Le type de nœud « rayon » reçoit un type de lien vers des produits.
  const rayon = await (await api(page, 'GET', '/document-types/rayon')).json()
  expect((await api(page, 'PATCH', '/document-types/rayon', { attributes: rayon.attributes.map((a: { code: string }) => a.code),
    linkTypes: [{ code: 'vitrine', labels: { fr_FR: 'Vitrine' }, target: 'product', maxItems: 4 }] })).status()).toBe(200)
  await login(page)
  await page.getByRole('link', { name: 'Arborescence' }).click()
  await page.getByText('Rayon textile', { exact: true }).click()
  await page.getByRole('button', { name: 'Modifier le nœud' }).click()
  await expect(page.getByText('Liens du nœud')).toBeVisible()
  await page.getByLabel('Code du produit à lier').fill('SKU-00000005')
  await page.getByRole('button', { name: 'Lier', exact: true }).click()
  await expect(page.getByRole('link', { name: 'SKU-00000005' })).toBeVisible()
  await page.getByRole('button', { name: 'Enregistrer' }).click()
  await expect(page.getByText('Nœud enregistré')).toBeVisible()
  await shot(page, '17-noeud-liens')
  expect((await (await api(page, 'GET', '/categories/textile')).json()).links).toEqual({ vitrine: ['SKU-00000005'] })
  await api(page, 'PATCH', '/document-types/rayon', { linkTypes: [] })
})

test('variantes : un type de variante, une variante créée depuis le produit, désactivée puis réordonnée', async ({ page }) => {
  // Un type de variante, accepté par le type du produit.
  const product = await (await api(page, 'GET', '/products/SKU-00000007')).json()
  // Une place parmi les 10 000 attributs du client de démonstration.
  expect((await api(page, 'DELETE', '/attributes/attr_9998')).status()).toBe(204)
  expect((await api(page, 'POST', '/attributes', { code: 'ean_e2e', dataType: 'text', localizable: false, labels: { fr_FR: 'EAN' } })).status()).toBe(201)
  expect((await api(page, 'POST', '/document-types', { code: 'declinaison', kind: 'variant', labels: { fr_FR: 'Déclinaison' }, attributes: ['ean_e2e'] })).status()).toBe(201)
  expect((await api(page, 'PATCH', `/document-types/${product.type}`, { variantType: 'declinaison' })).status()).toBe(200)
  try {
    await login(page)
    await page.goto('/products/SKU-00000007')
    await page.getByRole('tab', { name: 'Variantes (0)' }).click()
    await page.getByRole('button', { name: 'Nouvelle variante' }).click()
    await page.getByLabel('Code de la variante').fill('SKU-00000007-A')
    await page.getByRole('button', { name: 'Créer' }).click()
    // La fiche de la variante : son produit et son état à la place du nœud.
    await expect(page.getByRole('heading', { name: 'SKU-00000007-A' })).toBeVisible()
    await expect(page.getByText('variante n° 1')).toBeVisible()
    await page.getByRole('switch', { name: 'Active' }).click()
    await expect(page.getByRole('switch', { name: 'Active' })).not.toBeChecked()
    await page.getByRole('button', { name: 'Enregistrer' }).click()
    await expect(page.getByText('Enregistré (version 2)')).toBeVisible()
    await shot(page, '18-variante')

    expect((await api(page, 'POST', '/products', { code: 'SKU-00000007-B', parent: 'SKU-00000007', values: { ean_e2e: '3000000000017' } })).status()).toBe(201)
    await page.getByRole('link', { name: '← Produit SKU-00000007' }).click()
    await page.getByRole('tab', { name: 'Variantes (2)' }).click()
    const table = page.getByRole('table', { name: 'Variantes' })
    await expect(table.getByRole('cell', { name: '3000000000017' })).toBeVisible()
    await expect(page.getByRole('switch', { name: 'Variante SKU-00000007-A active' })).not.toBeChecked()
    await page.getByRole('button', { name: 'Monter SKU-00000007-B' }).click()
    await expect(table.getByRole('row').nth(1)).toContainText('SKU-00000007-B')
    await shot(page, '19-variantes')
    const variants = await (await api(page, 'GET', '/products/SKU-00000007/variants')).json()
    expect(variants.items.map((v: { code: string; active: boolean }) => [v.code, v.active])).toEqual([['SKU-00000007-B', true], ['SKU-00000007-A', false]])

    // La recherche montre les variantes à part.
    await page.getByRole('link', { name: 'Produits', exact: true }).click()
    await page.getByText('Variantes', { exact: true }).click()
    await expect(page.getByText('2 variantes')).toBeVisible()
  } finally {
    await api(page, 'DELETE', '/products/SKU-00000007-A')
    await api(page, 'DELETE', '/products/SKU-00000007-B')
    await api(page, 'PATCH', `/document-types/${product.type}`, { variantType: null })
    await api(page, 'DELETE', '/document-types/declinaison')
    await api(page, 'DELETE', '/attributes/ean_e2e')
  }
})

test('liens sur les valeurs de liste : un type de valeur, puis des produits liés à une valeur', async ({ page }) => {
  // Une place parmi les 10 000 attributs du client de démonstration.
  expect((await api(page, 'DELETE', '/attributes/attr_9997')).status()).toBe(204)
  expect((await api(page, 'POST', '/attributes', { code: 'teinte_e2e', dataType: 'option', labels: { fr_FR: 'Teinte' }, options: [{ code: 'rouge' }, { code: 'bleu' }] })).status()).toBe(201)
  try {
    await login(page)
    await page.getByRole('link', { name: 'Modèle' }).click()
    // Le type de valeur ne porte que des types de lien.
    await page.getByRole('tab', { name: 'Types de document' }).click()
    await page.getByRole('button', { name: 'Nouveau type' }).click()
    const newType = page.getByRole('dialog', { name: 'Nouveau type de document' })
    await newType.getByLabel('Code').fill('teinte')
    await newType.getByLabel('Libellé (fr_FR)').fill('Teinte')
    await choose(page, 'Nature', 'Valeurs', 'Valeurs de liste (liens seulement)')
    await newType.getByRole('button', { name: 'Créer' }).click()
    await expect(page.getByRole('heading', { name: 'teinte' })).toBeVisible()
    await expect(page.getByRole('tab', { name: /^Attributs \(/ })).toHaveCount(0)
    const linksPanel = page.getByRole('tabpanel', { name: /^Liens/ })
    await linksPanel.getByLabel('Nouveau type de lien (code)').fill('phares')
    await linksPanel.getByLabel('Libellé (fr_FR)').fill('Produits phares')
    await linksPanel.getByRole('button', { name: 'Ajouter' }).click()
    await choose(page, /^Cible du lien phares$/, 'Produits', 'Produits')
    await page.getByRole('button', { name: 'Enregistrer' }).click()
    await expect(page.getByText('Type enregistré')).toBeVisible()

    // La liste adopte ce type de valeur, puis une valeur reçoit ses liens.
    await page.getByRole('tab', { name: 'Attributs' }).click()
    await page.getByPlaceholder('Chercher par code ou libellé').fill('teinte_e2e')
    await page.getByRole('cell', { name: 'teinte_e2e', exact: true }).click()
    const edit = page.getByRole('dialog')
    await edit.getByRole('tab', { name: 'Général' }).click()
    await choose(page, 'Type de valeur', 'Teinte', 'Teinte')
    await edit.getByRole('button', { name: 'Enregistrer' }).click()
    await expect(page.getByText('Attribut enregistré')).toBeVisible()
    await page.getByRole('cell', { name: 'teinte_e2e', exact: true }).click()
    await page.getByRole('button', { name: 'Détails de rouge' }).click()
    const links = page.getByRole('dialog', { name: /^Valeur rouge/ })
    for (const code of ['SKU-00000003', 'SKU-00000004']) {
      await links.getByLabel('Code du produit à lier').fill(code)
      await links.getByRole('button', { name: 'Lier', exact: true }).click()
      await expect(links.getByRole('link', { name: code })).toBeVisible()
    }
    await shot(page, '20-liens-valeur')
    await links.getByRole('button', { name: 'Enregistrer' }).click()
    await expect(page.getByText('Valeur « rouge » enregistrée')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Détails de rouge' })).toHaveText('2')
    const options = await (await api(page, 'GET', '/attributes/teinte_e2e/options')).json()
    expect(options.map((o: { code: string; links: object }) => [o.code, o.links])).toEqual([['rouge', { phares: ['SKU-00000003', 'SKU-00000004'] }], ['bleu', {}]])
  } finally {
    await api(page, 'DELETE', '/attributes/teinte_e2e')
    await api(page, 'DELETE', '/document-types/teinte')
  }
})

test('listes de valeurs : export CSV depuis le modèle, puis import d’une nouvelle valeur avec sa description', async ({ page }) => {
  await login(page)
  await page.getByRole('link', { name: 'Modèle' }).click()
  await page.getByRole('button', { name: 'Exporter les listes' }).click()
  const download = page.waitForEvent('download')
  await page.getByRole('menuitem', { name: 'CSV' }).click()
  const exported = readFileSync(await (await download).path(), 'utf8').replace('\uFEFF', '').split('\r\n')
  expect(exported[0]).toMatch(/^attribute,code,.*label\[fr_FR\].*description\[fr_FR\]/)
  expect(exported.some((l) => l.startsWith('color,'))).toBe(true)

  try {
    await page.getByRole('link', { name: 'Imports' }).click()
    await page.getByText('Listes de valeurs', { exact: true }).click()
    const file = `${state}/valeurs-e2e.csv`
    writeFileSync(file, 'attribute_code;value_code;value_label-fr_FR;value_description-fr_FR\r\ncolor;e2e_turquoise;Turquoise;Bleu-vert lumineux\r\nprice;x;;\r\n')
    await page.locator('input[type=file]').setInputFiles(file)
    await expect(page.getByRole('heading', { name: 'valeurs-e2e.csv' })).toBeVisible()
    await expect(page.getByText('Listes de valeurs · CSV')).toBeVisible()
    await page.getByRole('button', { name: 'Importer', exact: true }).click()
    await expect(page.getByText("« price » n'est pas une liste de valeurs")).toBeVisible()
    await shot(page, '21-import-valeurs')
    const options = await (await api(page, 'GET', '/attributes/color/options')).json()
    expect(options.at(-1)).toMatchObject({ code: 'e2e_turquoise', labels: { fr_FR: 'Turquoise' }, descriptions: { fr_FR: 'Bleu-vert lumineux' } })
  } finally {
    await api(page, 'DELETE', '/attributes/color/options/e2e_turquoise')
  }
})

test('médias : un nœud de l’arbre des médias, un fichier rangé dedans, son type, une étiquette et un attribut', async ({ page }) => {
  // Une place parmi les 10 000 attributs du client de démonstration.
  expect((await api(page, 'DELETE', '/attributes/attr_9996')).status()).toBe(204)
  expect((await api(page, 'POST', '/attributes', { code: 'credit_e2e', dataType: 'text', labels: { fr_FR: 'Crédit photo' } })).status()).toBe(201)
  expect((await api(page, 'POST', '/document-types', { code: 'visuel_e2e', kind: 'asset', labels: { fr_FR: 'Visuel' }, attributes: ['credit_e2e'] })).status()).toBe(201)
  try {
    await login(page)
    await page.getByRole('link', { name: 'Médias' }).click()
    await page.getByLabel('Code du nouveau nœud').fill('e2e_campagne')
    await page.getByRole('button', { name: 'Créer le nœud' }).click()
    await expect(page.getByLabel('Nœud e2e_campagne', { exact: true })).toBeVisible()
    const file = `${state}/visuel-e2e.png`
    writeFileSync(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'))
    await page.locator('input[type=file]').setInputFiles(file)
    await expect(page.getByText('1 fichier(s) ajouté(s)')).toBeVisible()
    await expect(page.getByLabel('Nœud e2e_campagne', { exact: true })).toContainText('1')

    await page.getByLabel('Média visuel-e2e', { exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('combobox', { name: 'Type de média' }).click()
    await page.getByRole('option', { name: 'Visuel' }).click()
    await dialog.getByLabel('Étiquettes').fill('Campagne été')
    await dialog.getByLabel('Étiquettes').press('Enter')
    await dialog.getByText(/^Tous \(/).click()
    await dialog.getByLabel('credit_e2e').fill('Studio Nord')
    await dialog.getByRole('button', { name: 'Enregistrer' }).click()
    await expect(page.getByText('Média enregistré')).toBeVisible()
    await shot(page, '22-media-detail')
    const a = await (await api(page, 'GET', '/media/visuel-e2e')).json()
    expect([a.type, a.folder, a.tags, a.values]).toEqual(['visuel_e2e', 'e2e_campagne', ['campagne été'], { credit_e2e: 'Studio Nord' }])
    // Échap ferme d'abord la liste des étiquettes, puis la fenêtre.
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()

    // Filtre par étiquette, depuis tous les médias.
    await page.getByText('Tous les médias', { exact: true }).click()
    await page.getByRole('combobox', { name: 'Étiquettes' }).fill('campagne été')
    await page.getByRole('combobox', { name: 'Étiquettes' }).press('Enter')
    await expect(page.getByLabel(/^Média /)).toHaveCount(1)
    await shot(page, '23-medias-filtres')

    // Filtre sur une valeur d'attribut, puis export des médias affichés au format de leur import.
    await choose(page, 'Attribut', 'credit', /credit_e2e/)
    await page.getByLabel('Valeur de credit_e2e').fill('Studio Nord')
    await expect(page.getByLabel(/^Média /)).toHaveCount(1)
    await page.getByLabel('Valeur de credit_e2e').fill('Personne')
    await expect(page.getByText('Aucun média')).toBeVisible()
    // L'export reprend les filtres affichés, celui sur les valeurs compris.
    await page.getByLabel('Valeur de credit_e2e').fill('Studio Nord')
    await expect(page.getByLabel(/^Média /)).toHaveCount(1)
    await page.getByRole('button', { name: 'Exporter' }).click()
    const download = page.waitForEvent('download')
    await page.getByRole('menuitem', { name: 'CSV' }).click()
    const exported = readFileSync(await (await download).path(), 'utf8').replace('\uFEFF', '').split('\r\n')
    expect(exported[0]).toMatch(/^code,url,file_name,name,type,folder,tags,.*credit_e2e/)
    expect(exported.find((l) => l.startsWith('visuel-e2e,'))).toMatch(/\/v1\/media\/visuel-e2e\/file,visuel-e2e\.png,,visuel_e2e,e2e_campagne,campagne été,.*Studio Nord/)
  } finally {
    await api(page, 'DELETE', '/media/visuel-e2e')
    await api(page, 'DELETE', '/media-folders/e2e_campagne')
    await api(page, 'DELETE', '/document-types/visuel_e2e')
    await api(page, 'DELETE', '/attributes/credit_e2e')
  }
})

test('import des médias : un fichier CSV d’URL, les médias téléchargés, rangés et liés', async ({ page }) => {
  // Un serveur de fichiers local, d'où le worker télécharge.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  const server = createServer((req, res) => {
    if (req.url !== '/catalogue/ambiance.png') { res.writeHead(404); return res.end() }
    res.writeHead(200, { 'content-type': 'image/png' })
    res.end(png)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  expect((await api(page, 'POST', '/document-types', { code: 'ambiance_e2e', kind: 'asset', labels: { fr_FR: 'Ambiance' },
    linkTypes: [{ code: 'produits_e2e', target: 'product' }] })).status()).toBe(201)
  expect((await api(page, 'POST', '/media-folders', { code: 'e2e_import' })).status()).toBe(201)
  try {
    await login(page)
    await page.getByRole('link', { name: 'Imports' }).click()
    await page.getByRole('main').locator('label').filter({ hasText: /^Médias$/ }).click()
    const file = `${state}/medias-e2e.csv`
    writeFileSync(file, `code,url,name,type,folder,tags,link[produits_e2e]\r\nambiance-e2e,${base}/catalogue/ambiance.png,Ambiance été,ambiance_e2e,e2e_import,été|plage,SKU-00000005\r\n` +
      `perdu-e2e,${base}/catalogue/perdu.png,,,,,\r\n`)
    await page.locator('input[type=file]').setInputFiles(file)
    await expect(page.getByRole('heading', { name: 'medias-e2e.csv' })).toBeVisible()
    await expect(page.getByText('Médias · CSV')).toBeVisible()
    await page.getByRole('button', { name: 'Importer', exact: true }).click()
    await expect(page.getByText('réponse HTTP 404')).toBeVisible()
    await shot(page, '24-import-medias')

    const a = await (await api(page, 'GET', '/media/ambiance-e2e')).json()
    expect([a.name, a.type, a.folder, a.tags, a.links]).toEqual(['Ambiance été', 'ambiance_e2e', 'e2e_import', ['été', 'plage'], { produits_e2e: ['SKU-00000005'] }])
    // La fiche du média montre ses liens.
    await page.getByRole('link', { name: 'Médias' }).first().click()
    await page.getByLabel('Média ambiance-e2e', { exact: true }).click()
    await expect(page.getByRole('dialog').getByRole('link', { name: 'SKU-00000005' })).toBeVisible()
  } finally {
    server.close()
    await api(page, 'DELETE', '/media/ambiance-e2e')
    await api(page, 'DELETE', '/media-folders/e2e_import')
    await api(page, 'DELETE', '/document-types/ambiance_e2e')
  }
})
