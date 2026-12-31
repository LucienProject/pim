import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'

// Préfixe propre à ce fichier : node lance les fichiers de test en parallèle. L'API vient de dist/ (décorateurs).
process.env.PIM_PREFIX = 'pimusr'
process.env.PIM_LOG_MAILS = '0'
const dist = (path: string) => import(new URL(`../dist/${path}`, import.meta.url).href)
const { createApp } = await dist('api/app.js') as typeof import('../src/api/app.ts')
const { PREFIX, withAdmin } = await dist('db.js') as typeof import('../src/db.ts')
const { ensureCatalog } = await dist('migrations.js') as typeof import('../src/migrations.ts')
const { dropTenant } = await dist('tenants.js') as typeof import('../src/tenants.ts')

let app: Awaited<ReturnType<typeof createApp>>

before(async () => {
  await ensureCatalog()
  // Repart d'un annuaire vide : comptes et espaces des passages précédents.
  const codes = (await withAdmin(PREFIX, (c) => c.query<{ code: string }>('SELECT code FROM catalog.tenant'))).rows
  for (const { code } of codes) await dropTenant(code)
  await withAdmin(PREFIX, (c) => c.query('TRUNCATE catalog.user_account, catalog.mail_outbox CASCADE'))
  app = await createApp()
})
after(async () => { await app?.close() })

/** Un navigateur : garde son cookie de session, et pose l'en-tête anti-CSRF comme l'interface. */
class Browser {
  cookie: string | null = null
  csrf = true
  async call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
    const r = await app.inject({
      method: method as 'GET', url: `/v1${url}`,
      headers: {
        ...(this.cookie ? { cookie: this.cookie } : {}), ...(this.csrf && method !== 'GET' ? { 'x-pim-csrf': '1' } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers
      },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {})
    })
    const set = r.headers['set-cookie']
    if (set) {
      const value = String(set).split(';')[0]!
      this.cookie = value.endsWith('=') ? null : value
    }
    return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : undefined, setCookie: set ? String(set) : undefined }
  }
  get = (url: string) => this.call('GET', url)
  post = (url: string, body?: unknown) => this.call('POST', url, body ?? {})
}

const lastMail = async (to: string) => (await withAdmin(PREFIX, (c) => c.query<{ body: string }>(
  'SELECT body FROM catalog.mail_outbox WHERE recipient = $1 ORDER BY id DESC LIMIT 1', [to]))).rows[0]?.body ?? ''
const tokenIn = (text: string) => /token=([\w-]+)/.exec(text)![1]!

const alice = new Browser()
const PASSWORD = 'correct horse battery'

test('inscription : crée l’espace et son administrateur, puis ouvre la session', async () => {
  const r = await alice.post('/auth/signup', { company: 'Maison Dupont & Fils', name: 'Alice', email: 'alice@dupont.test', password: PASSWORD })
  assert.equal(r.status, 201)
  assert.match(r.setCookie!, /^pim_session=pims_[\w-]+; Max-Age=1209600; Path=\/; HttpOnly; SameSite=Lax$/)
  assert.deepEqual(r.body, {
    user: { email: 'alice@dupont.test', name: 'Alice' }, tenant: { code: 'maison_dupont_fils', name: 'Maison Dupont & Fils' },
    role: 'admin', profile: null, tenants: [{ code: 'maison_dupont_fils', name: 'Maison Dupont & Fils', role: 'admin' }]
  })
  assert.equal((await new Browser().post('/auth/signup', { company: 'X', name: 'A', email: 'ALICE@dupont.test', password: PASSWORD })).status, 409)
  assert.equal((await new Browser().post('/auth/signup', { company: 'X', name: 'A', email: 'b@dupont.test', password: 'court' })).status, 422)
  // L'espace est prêt : base, index, et l'administrateur écrit dans son modèle.
  assert.equal((await alice.post('/locales', { code: 'fr_FR' })).status, 201)
  assert.equal((await alice.post('/attributes', { code: 'name', dataType: 'text', localizable: true })).status, 201)
  assert.equal((await alice.post('/document-types', { code: 'shoes', attributes: ['name'] })).status, 201)
})

test('session : cookie HttpOnly, en-tête anti-CSRF exigé pour écrire, déconnexion', async () => {
  const csrfless = new Browser()
  csrfless.cookie = alice.cookie
  csrfless.csrf = false
  assert.equal((await csrfless.get('/locales')).status, 200)
  const refused = await csrfless.post('/locales', { code: 'en_US' })
  assert.equal(refused.status, 403)
  assert.match(refused.body.error.message, /x-pim-csrf/)

  const bob = new Browser()
  assert.equal((await bob.post('/auth/login', { email: 'alice@dupont.test', password: 'mauvais mot de passe' })).status, 401)
  assert.equal((await bob.post('/auth/login', { email: 'inconnu@dupont.test', password: PASSWORD })).status, 401)
  const ok = await bob.post('/auth/login', { email: 'Alice@Dupont.test', password: PASSWORD })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.tenant.code, 'maison_dupont_fils')
  const cookie = bob.cookie
  assert.equal((await bob.post('/auth/logout')).status, 204)
  assert.equal(bob.cookie, null)
  const stale = new Browser()
  stale.cookie = cookie
  assert.equal((await stale.get('/auth/me')).status, 401, 'la session fermée ne sert plus')
  assert.equal((await new Browser().get('/locales')).status, 401)
})

test('trop de mots de passe faux : 429', async () => {
  const b = new Browser()
  for (let i = 0; i < 10; i++) assert.equal((await b.post('/auth/login', { email: 'cible@dupont.test', password: 'faux faux faux' })).status, 401)
  assert.equal((await b.post('/auth/login', { email: 'cible@dupont.test', password: 'faux faux faux' })).status, 429)
})

const editor = new Browser()
const reader = new Browser()

test('invitations : un éditeur et un lecteur rejoignent l’espace', async () => {
  const sent = await alice.post('/users/invitations', { email: 'eve@dupont.test', role: 'editor' })
  assert.equal(sent.status, 201)
  const token = tokenIn(sent.body.link)
  assert.equal(token, tokenIn(await lastMail('eve@dupont.test')), "l'email contient le même lien")
  assert.deepEqual((await new Browser().get(`/auth/invitations/${token}`)).body,
    { tenant: 'Maison Dupont & Fils', email: 'eve@dupont.test', role: 'editor', accountExists: false })
  const joined = await editor.post(`/auth/invitations/${token}/accept`, { name: 'Eve', password: PASSWORD })
  assert.equal(joined.status, 200)
  assert.equal(joined.body.role, 'editor')
  assert.equal((await new Browser().get(`/auth/invitations/${token}`)).status, 404, 'une invitation ne sert qu’une fois')

  const forReader = await alice.post('/users/invitations', { email: 'rob@dupont.test', role: 'reader' })
  assert.equal((await reader.post(`/auth/invitations/${tokenIn(forReader.body.link)}/accept`, { name: 'Rob', password: PASSWORD })).status, 200)
  assert.equal((await alice.post('/users/invitations', { email: 'eve@dupont.test', role: 'reader' })).status, 409, 'déjà membre')

  const { members, invitations } = (await alice.get('/users')).body
  assert.deepEqual(members.map((m: any) => [m.email, m.role]), [['alice@dupont.test', 'admin'], ['eve@dupont.test', 'editor'], ['rob@dupont.test', 'reader']])
  assert.equal(invitations.length, 0)
})

test('rôles : l’éditeur modifie les fiches, le lecteur ne fait que lire, seul l’admin administre', async () => {
  const product = { code: 'P-1', type: 'shoes', translations: { fr_FR: { name: 'Botte' } } }
  assert.equal((await editor.post('/products', product)).status, 201)
  assert.equal((await editor.call('PATCH', '/products/P-1', { translations: { fr_FR: { name: 'Bottine' } } })).status, 200)
  assert.equal((await editor.post('/locales', { code: 'de_DE' })).status, 403, 'modèle : admin seulement')
  assert.equal((await editor.get('/users')).status, 403)

  assert.equal((await reader.get('/products/P-1')).body.translations.fr_FR.name, 'Bottine')
  const refused = await reader.call('PATCH', '/products/P-1', { translations: { fr_FR: { name: 'X' } } })
  assert.equal(refused.status, 403)
  assert.match(refused.body.error.message, /lecture seule/)
  // Le lecteur gère quand même son propre compte.
  assert.equal((await reader.post('/auth/password', { current: PASSWORD, password: 'un autre mot de passe' })).status, 204)
  assert.equal((await reader.post('/auth/password', { current: 'faux', password: 'encore un autre mot' })).status, 422)

  const history = await withAdmin('pimusr_t_maison_dupont_fils', (c) => c.query<{ author: string }>(
    'SELECT author FROM pim.change_log ORDER BY id'))
  assert.deepEqual(history.rows.map((r) => r.author), ['eve@dupont.test', 'eve@dupont.test'], 'l’historique nomme l’utilisateur')
})

test('profils d’accès : créés par l’admin, portés par les membres, protégés tant qu’ils servent', async () => {
  assert.equal((await alice.post('/categories', { code: 'catalogue' })).status, 201)
  assert.equal((await alice.post('/profiles', { code: 'ventes', categories: ['catalogue'] })).status, 201)
  assert.equal((await alice.post('/profiles', { code: 'x', categories: ['inconnu'] })).status, 422)
  const patched = await alice.call('PATCH', '/users/eve@dupont.test', { profile: 'ventes' })
  assert.deepEqual([patched.body.role, patched.body.profile], ['editor', 'ventes'])
  assert.equal((await editor.get('/auth/me')).body.profile, 'ventes', 'le changement s’applique à la session en cours')
  // P-1 n'est pas rangé : hors des branches du profil, il devient introuvable pour Eve.
  assert.equal((await editor.get('/products/P-1')).status, 404)
  assert.equal((await alice.call('PATCH', '/users/alice@dupont.test', { profile: 'ventes' })).status, 422, 'un admin n’a pas de profil')
  assert.equal((await alice.call('DELETE', '/profiles/ventes')).status, 409)
  assert.equal((await alice.call('PATCH', '/users/eve@dupont.test', { profile: null })).status, 200)
  assert.equal((await alice.call('DELETE', '/profiles/ventes')).status, 204)
})

test('l’espace garde un administrateur ; un membre retiré perd sa session', async () => {
  assert.equal((await alice.call('PATCH', '/users/alice@dupont.test', { role: 'editor' })).status, 409)
  assert.equal((await alice.call('DELETE', '/users/alice@dupont.test')).status, 409)
  assert.equal((await alice.call('DELETE', '/users/rob@dupont.test')).status, 204)
  assert.equal((await reader.get('/auth/me')).status, 401)
  assert.equal((await reader.post('/auth/login', { email: 'rob@dupont.test', password: 'un autre mot de passe' })).status, 403, 'plus aucun espace')
})

test('mot de passe oublié : lien unique, sessions fermées', async () => {
  assert.equal((await new Browser().post('/auth/password-reset', { email: 'personne@dupont.test' })).status, 202, 'même réponse sans compte')
  assert.equal((await new Browser().post('/auth/password-reset', { email: 'eve@dupont.test' })).status, 202)
  const token = tokenIn(await lastMail('eve@dupont.test'))
  assert.equal((await new Browser().post('/auth/password-reset/confirm', { token, password: 'nouveau mot de passe' })).status, 204)
  assert.equal((await new Browser().post('/auth/password-reset/confirm', { token, password: 'encore un essai' })).status, 422)
  assert.equal((await editor.get('/auth/me')).status, 401)
  assert.equal((await editor.post('/auth/login', { email: 'eve@dupont.test', password: 'nouveau mot de passe' })).status, 200)
})

test('un compte, plusieurs espaces : invitation d’un compte existant, puis changement d’espace', async () => {
  const zoe = new Browser()
  assert.equal((await zoe.post('/auth/signup', { company: 'Atelier Zoé', name: 'Zoé', email: 'zoe@atelier.test', password: PASSWORD })).status, 201)
  const sent = await alice.post('/users/invitations', { email: 'zoe@atelier.test', role: 'reader' })
  const token = tokenIn(sent.body.link)
  assert.equal((await new Browser().get(`/auth/invitations/${token}`)).body.accountExists, true)
  assert.equal((await zoe.post(`/auth/invitations/${token}/accept`, { password: 'pas le bon mot de passe' })).status, 401)
  const joined = await zoe.post(`/auth/invitations/${token}/accept`, { password: PASSWORD })
  assert.equal(joined.body.tenant.code, 'maison_dupont_fils')
  assert.deepEqual(joined.body.tenants.map((t: any) => t.code).sort(), ['atelier_zoe', 'maison_dupont_fils'])
  const switched = await zoe.post('/auth/switch', { tenant: 'atelier_zoe' })
  assert.deepEqual([switched.body.tenant.code, switched.body.role], ['atelier_zoe', 'admin'])
  assert.equal((await zoe.post('/auth/switch', { tenant: 'inconnu' })).status, 403)
  // Chaque espace a ses données : la fiche de Maison Dupont n'existe pas chez Atelier Zoé.
  assert.equal((await zoe.get('/products/P-1')).status, 404)
})

test("jetons d'API : créés et révoqués par l'admin, jamais par un jeton limité", async () => {
  const created = await alice.post('/tokens', { name: 'erp' })
  assert.equal(created.status, 201)
  const bearer = { authorization: `Bearer ${created.body.token}` }
  const api = new Browser()
  assert.equal((await api.call('GET', '/products/P-1', undefined, bearer)).status, 200)
  assert.equal((await api.call('GET', '/auth/me', undefined, bearer)).body.user, null)
  assert.equal((await alice.post('/tokens', { name: 'erp' })).status, 409)
  assert.deepEqual((await alice.get('/tokens')).body.map((t: any) => t.name), ['erp'])
  assert.equal((await alice.call('DELETE', '/tokens/erp')).status, 204)
  assert.equal((await api.call('GET', '/products/P-1', undefined, bearer)).status, 401)
})
