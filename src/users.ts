// Utilisateurs : inscription (qui crée le client), connexion, sessions, invitations, réinitialisation du mot
// de passe, et gestion des membres d'un client. Comptes et sessions vivent dans l'annuaire ; les profils
// d'accès (branches) dans la base du client.
import { createHash, randomBytes } from 'node:crypto'
import type pg from 'pg'
import { withTenant, type Tenant } from './db.ts'
import { ConflictError, ForbiddenError, InvalidError, NotFoundError, UnauthorizedError } from './errors.ts'
import { RateLimit } from './limits.ts'
import { APP_URL, queueMail } from './mail.ts'
import { checkPasswordRules, hashPassword, verifyPassword } from './passwords.ts'
import { createTenant, directoryQuery, dropTenant, openTenant, withDirectory } from './tenants.ts'

export type Role = 'admin' | 'editor' | 'reader'
export const ROLES: Role[] = ['admin', 'editor', 'reader']

/** Session résolue : qui, dans quel client, avec quels droits. */
export type Session = { id: number; userId: number; email: string; name: string; tenant: string; role: Role; profile: string | null }

const SESSION_DAYS = 14
const INVITATION_DAYS = 7
const RESET_MINUTES = 60
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const hash = (token: string) => createHash('sha256').update(token).digest('hex')
const newToken = (prefix: string) => `${prefix}_${randomBytes(32).toString('base64url')}`
const normalizeEmail = (email: string) => {
  const e = email.trim()
  if (!EMAIL.test(e) || e.length > 254) throw new InvalidError(`adresse email invalide : « ${email} »`)
  return e
}
const cleanName = (name: string, what = 'nom') => {
  const n = name.trim()
  if (!n || n.length > 100) throw new InvalidError(`${what} requis, 100 caractères au plus`)
  return n
}

// Tentatives de connexion par email, inscriptions par adresse IP.
const logins = new RateLimit(10, 15 * 60_000, 'trop de tentatives de connexion : réessayez dans quelques minutes')
const signups = new RateLimit(5, 60 * 60_000, "trop d'inscriptions depuis cette adresse : réessayez plus tard")
const resets = new RateLimit(5, 60 * 60_000, 'trop de demandes de réinitialisation : réessayez plus tard')

// ---- Inscription et connexion ----

export type SignupInput = { company: string; email: string; name: string; password: string }

/**
 * Crée un client (sa base, son index) et son premier administrateur, puis ouvre sa session.
 * Le code technique du client est tiré du nom de la société.
 */
export async function signup(input: SignupInput, ip = ''): Promise<{ token: string; tenant: string }> {
  signups.check(ip)
  const company = cleanName(input.company, 'nom de la société')
  const email = normalizeEmail(input.email)
  const name = cleanName(input.name)
  checkPasswordRules(input.password)
  if (await accountId(email)) throw new ConflictError('un compte existe déjà pour cet email : connectez-vous, puis demandez une invitation')
  const passwordHash = await hashPassword(input.password)
  signups.hit(ip)

  const code = await freeTenantCode(company)
  await createTenant(code, undefined, company)
  try {
    const userId = await withDirectory(async (c) => {
      const { rows: [u] } = await c.query<{ id: number }>(
        'INSERT INTO catalog.user_account (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id', [email, name, passwordHash])
      await c.query(`INSERT INTO catalog.membership (user_id, tenant_code, role) VALUES ($1, $2, 'admin')`, [u!.id, code])
      return u!.id
    })
    return { token: await openSession(userId, code), tenant: code }
  } catch (e) {
    // Compte refusé (inscription simultanée avec le même email) : le client créé pour lui disparaît.
    await dropTenant(code)
    if ((e as { code?: string }).code === '23505') throw new ConflictError('un compte existe déjà pour cet email')
    throw e
  }
}

/** Code client libre dérivé d'un nom : « Maison Dupont & Fils » -> maison_dupont_fils, puis _2, _3… */
async function freeTenantCode(company: string): Promise<string> {
  const base = company.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+/, '').replace(/_+$/, '').slice(0, 24) || 'client'
  const taken = new Set((await directoryQuery<{ code: string }>(
    `SELECT code FROM catalog.tenant WHERE code = $1 OR code LIKE $1 || '\\_%'`, [base])).map((r) => r.code))
  for (let i = 1; ; i++) {
    const code = i === 1 ? base : `${base}_${i}`
    if (!taken.has(code)) return code
  }
}

/**
 * Ouvre une session. Sans client précisé : celui de la dernière session, sinon le premier rattachement.
 * Un email inconnu et un mot de passe faux donnent la même réponse, dans le même temps.
 */
export async function login(input: { email: string; password: string; tenant?: string }): Promise<{ token: string; tenant: string }> {
  const key = input.email.trim().toLowerCase()
  logins.check(key)
  const [u] = await directoryQuery<{ id: number; password_hash: string }>(
    'SELECT id, password_hash FROM catalog.user_account WHERE lower(email) = $1', [key])
  if (!(await verifyPassword(input.password, u?.password_hash ?? null)) || !u) {
    logins.hit(key)
    throw new UnauthorizedError('email ou mot de passe incorrect')
  }
  logins.reset(key)
  const tenants = await directoryQuery<{ tenant_code: string }>(
    `SELECT m.tenant_code FROM catalog.membership m JOIN catalog.tenant t ON t.code = m.tenant_code AND t.status = 'active'
     LEFT JOIN LATERAL (SELECT max(s.last_seen_at) AS seen FROM catalog.session s WHERE s.user_id = m.user_id AND s.tenant_code = m.tenant_code) s ON true
     WHERE m.user_id = $1 ORDER BY s.seen DESC NULLS LAST, m.created_at`, [u.id])
  if (!tenants.length) throw new ForbiddenError("ce compte n'est rattaché à aucun espace : demandez une invitation")
  const tenant = input.tenant ?? tenants[0]!.tenant_code
  if (!tenants.some((t) => t.tenant_code === tenant)) throw new ForbiddenError(`pas d'accès à l'espace « ${tenant} »`)
  return { token: await openSession(u.id, tenant), tenant }
}

async function openSession(userId: number, tenant: string): Promise<string> {
  const token = newToken('pims')
  await directoryQuery(
    `INSERT INTO catalog.session (token_hash, user_id, tenant_code, expires_at) VALUES ($1, $2, $3, now() + make_interval(days => $4))`,
    [hash(token), userId, tenant, SESSION_DAYS])
  return token
}

/** Session valide pour ce jeton, ou null. Elle se prolonge à l'usage (au plus une écriture par heure). */
export async function resolveSession(token: string): Promise<Session | null> {
  if (!token.startsWith('pims_')) return null
  const [s] = await directoryQuery<{ id: number; user_id: number; email: string; name: string; tenant_code: string; role: Role; profile: string | null; stale: boolean }>(
    `SELECT s.id, s.user_id, u.email, u.name, s.tenant_code, m.role, m.profile, s.last_seen_at < now() - interval '1 hour' AS stale
     FROM catalog.session s
     JOIN catalog.user_account u ON u.id = s.user_id
     JOIN catalog.membership m ON m.user_id = s.user_id AND m.tenant_code = s.tenant_code
     JOIN catalog.tenant t ON t.code = s.tenant_code AND t.status = 'active'
     WHERE s.token_hash = $1 AND s.expires_at > now()`, [hash(token)])
  if (!s) return null
  if (s.stale) {
    await directoryQuery(`UPDATE catalog.session SET last_seen_at = now(), expires_at = now() + make_interval(days => $2) WHERE id = $1`,
      [s.id, SESSION_DAYS])
  }
  return { id: Number(s.id), userId: s.user_id, email: s.email, name: s.name, tenant: s.tenant_code, role: s.role, profile: s.profile }
}

export async function logout(token: string): Promise<void> {
  await directoryQuery('DELETE FROM catalog.session WHERE token_hash = $1', [hash(token)])
}

/** Change d'espace : la session est remplacée par une nouvelle, ouverte sur l'autre client. */
export async function switchTenant(session: Session, token: string, tenant: string): Promise<string> {
  const [m] = await directoryQuery(
    `SELECT 1 FROM catalog.membership m JOIN catalog.tenant t ON t.code = m.tenant_code AND t.status = 'active'
     WHERE m.user_id = $1 AND m.tenant_code = $2`, [session.userId, tenant])
  if (!m) throw new ForbiddenError(`pas d'accès à l'espace « ${tenant} »`)
  await logout(token)
  return openSession(session.userId, tenant)
}

export type Me = {
  user: { email: string; name: string } | null
  tenant: { code: string; name: string | null }
  role: Role; profile: string | null
  tenants: { code: string; name: string | null; role: Role }[]
}

/** Qui appelle : utilisateur et espaces, ou jeton d'API (user: null). */
export async function me(tenant: string, role: Role, profile: string | null, userId?: number, user?: { email: string; name: string }): Promise<Me> {
  const [t] = await directoryQuery<{ name: string | null }>('SELECT name FROM catalog.tenant WHERE code = $1', [tenant])
  const tenants = userId === undefined ? [] : await directoryQuery<{ code: string; name: string | null; role: Role }>(
    `SELECT t.code, t.name, m.role FROM catalog.membership m JOIN catalog.tenant t ON t.code = m.tenant_code AND t.status = 'active'
     WHERE m.user_id = $1 ORDER BY coalesce(t.name, t.code)`, [userId])
  return { user: user ?? null, tenant: { code: tenant, name: t?.name ?? null }, role, profile, tenants }
}

// ---- Mot de passe ----

/** Change le mot de passe ; les autres sessions du compte sont fermées. */
export async function changePassword(session: Session, current: string, next: string): Promise<void> {
  const [u] = await directoryQuery<{ password_hash: string }>('SELECT password_hash FROM catalog.user_account WHERE id = $1', [session.userId])
  if (!(await verifyPassword(current, u?.password_hash ?? null))) throw new InvalidError('mot de passe actuel incorrect')
  const passwordHash = await hashPassword(next)
  await withDirectory(async (c) => {
    await c.query('UPDATE catalog.user_account SET password_hash = $2, password_changed_at = now() WHERE id = $1', [session.userId, passwordHash])
    await c.query('DELETE FROM catalog.session WHERE user_id = $1 AND id <> $2', [session.userId, session.id])
  })
}

/** Envoie un lien de réinitialisation si le compte existe. La réponse est la même dans tous les cas. */
export async function requestPasswordReset(email: string, ip = ''): Promise<void> {
  resets.check(ip)
  resets.hit(ip)
  const [u] = await directoryQuery<{ id: number; email: string }>('SELECT id, email FROM catalog.user_account WHERE lower(email) = lower($1)', [email.trim()])
  if (!u) return
  const token = newToken('pimr')
  await withDirectory(async (c) => {
    await c.query(`INSERT INTO catalog.password_reset (token_hash, user_id, expires_at) VALUES ($1, $2, now() + make_interval(mins => $3))`,
      [hash(token), u.id, RESET_MINUTES])
    await queueMail(c, u.email, 'Réinitialiser votre mot de passe',
      `Pour choisir un nouveau mot de passe, ouvrez ce lien dans l'heure :\n${APP_URL}/reset?token=${token}\n\nSi vous n'êtes pas à l'origine de cette demande, ignorez ce message.`)
  })
}

/** Nouveau mot de passe par lien : le lien ne sert qu'une fois, et toutes les sessions du compte sont fermées. */
export async function confirmPasswordReset(token: string, password: string): Promise<void> {
  const passwordHash = await hashPassword(password)
  await withDirectory(async (c) => {
    const { rows: [r] } = await c.query<{ user_id: number }>(
      `UPDATE catalog.password_reset SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`, [hash(token)])
    if (!r) throw new InvalidError('lien de réinitialisation invalide ou expiré : faites une nouvelle demande')
    await c.query('UPDATE catalog.user_account SET password_hash = $2, password_changed_at = now() WHERE id = $1', [r.user_id, passwordHash])
    await c.query('DELETE FROM catalog.session WHERE user_id = $1', [r.user_id])
  })
}

// ---- Invitations ----

export type InvitationInput = { email: string; role: Role; profile?: string | null }
export type InvitationView = { id: number; email: string; role: Role; profile: string | null; expiresAt: Date; link?: string }

/**
 * Invite une personne dans le client. Le lien est envoyé par email et rendu à l'administrateur, qui peut le
 * transmettre lui-même (prototype : aucun email ne part). Une invitation en attente pour le même email est remplacée.
 */
export async function invite(t: Tenant, invitedBy: number | null, input: InvitationInput): Promise<InvitationView> {
  const email = normalizeEmail(input.email)
  const profile = await checkProfile(t, input.role, input.profile ?? null)
  const [member] = await directoryQuery(
    `SELECT 1 FROM catalog.membership m JOIN catalog.user_account u ON u.id = m.user_id WHERE m.tenant_code = $1 AND lower(u.email) = lower($2)`,
    [t.code, email])
  if (member) throw new ConflictError(`${email} fait déjà partie de cet espace`)
  const token = newToken('pimi')
  return withDirectory(async (c) => {
    await c.query(`UPDATE catalog.invitation SET revoked_at = now()
                   WHERE tenant_code = $1 AND lower(email) = lower($2) AND accepted_at IS NULL AND revoked_at IS NULL`, [t.code, email])
    const { rows: [i] } = await c.query<{ id: number; expires_at: Date; name: string | null }>(
      `INSERT INTO catalog.invitation (tenant_code, email, role, profile, token_hash, invited_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7))
       RETURNING id, expires_at, (SELECT name FROM catalog.tenant WHERE code = $1) AS name`,
      [t.code, email, input.role, profile, hash(token), invitedBy, INVITATION_DAYS])
    const link = `${APP_URL}/invitation?token=${token}`
    await queueMail(c, email, `Invitation à rejoindre ${i!.name ?? t.code}`,
      `Vous êtes invité(e) à rejoindre l'espace « ${i!.name ?? t.code} » du PIM.\nPour accepter, ouvrez ce lien dans les ${INVITATION_DAYS} jours :\n${link}`)
    return { id: i!.id, email, role: input.role, profile, expiresAt: i!.expires_at, link }
  })
}

export async function revokeInvitation(t: Tenant, id: number): Promise<void> {
  const r = await directoryQuery<{ id: number }>(
    `UPDATE catalog.invitation SET revoked_at = now() WHERE id = $1 AND tenant_code = $2 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id`,
    [id, t.code])
  if (!r.length) throw new NotFoundError(`invitation ${id} introuvable ou déjà utilisée`)
}

/** Ce que montre la page d'invitation, avant acceptation. */
export async function getInvitation(token: string): Promise<{ tenant: string; email: string; role: Role; accountExists: boolean }> {
  const [i] = await directoryQuery<{ name: string | null; tenant_code: string; email: string; role: Role; exists: boolean }>(
    `SELECT t.name, i.tenant_code, i.email, i.role,
            EXISTS (SELECT 1 FROM catalog.user_account u WHERE lower(u.email) = lower(i.email)) AS exists
     FROM catalog.invitation i JOIN catalog.tenant t ON t.code = i.tenant_code
     WHERE i.token_hash = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now()`, [hash(token)])
  if (!i) throw new NotFoundError('invitation invalide, expirée ou déjà utilisée')
  return { tenant: i.name ?? i.tenant_code, email: i.email, role: i.role, accountExists: i.exists }
}

/**
 * Accepte une invitation. Sans compte pour cet email, il est créé (nom et mot de passe) ; avec un compte, son
 * mot de passe le prouve. Ouvre la session dans le client de l'invitation.
 */
export async function acceptInvitation(token: string, input: { name?: string; password: string }): Promise<{ token: string; tenant: string }> {
  const passwordHash = await hashPassword(input.password)
  const { userId, tenant } = await withDirectory(async (c) => {
    const { rows: [i] } = await c.query<{ id: number; tenant_code: string; email: string; role: Role; profile: string | null }>(
      `SELECT id, tenant_code, email, role, profile FROM catalog.invitation
       WHERE token_hash = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() FOR UPDATE`, [hash(token)])
    if (!i) throw new NotFoundError('invitation invalide, expirée ou déjà utilisée')
    const { rows: [u] } = await c.query<{ id: number; password_hash: string }>(
      'SELECT id, password_hash FROM catalog.user_account WHERE lower(email) = lower($1)', [i.email])
    let userId: number
    if (u) {
      if (!(await verifyPassword(input.password, u.password_hash))) throw new UnauthorizedError('mot de passe incorrect pour ce compte')
      userId = u.id
    } else {
      const { rows: [created] } = await c.query<{ id: number }>(
        'INSERT INTO catalog.user_account (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id',
        [i.email, cleanName(input.name ?? ''), passwordHash])
      userId = created!.id
    }
    await c.query(
      `INSERT INTO catalog.membership (user_id, tenant_code, role, profile) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, tenant_code) DO UPDATE SET role = excluded.role, profile = excluded.profile`, [userId, i.tenant_code, i.role, i.profile])
    await c.query('UPDATE catalog.invitation SET accepted_at = now() WHERE id = $1', [i.id])
    return { userId, tenant: i.tenant_code }
  })
  return { token: await openSession(userId, tenant), tenant }
}

// ---- Membres d'un client ----

export type MemberView = { email: string; name: string; role: Role; profile: string | null; since: Date }

export async function listMembers(t: Tenant): Promise<{ members: MemberView[]; invitations: InvitationView[] }> {
  const members = await directoryQuery<MemberView>(
    `SELECT u.email, u.name, m.role, m.profile, m.created_at AS since FROM catalog.membership m
     JOIN catalog.user_account u ON u.id = m.user_id WHERE m.tenant_code = $1 ORDER BY lower(u.email)`, [t.code])
  const invitations = await directoryQuery<InvitationView>(
    `SELECT id, email, role, profile, expires_at AS "expiresAt" FROM catalog.invitation
     WHERE tenant_code = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now() ORDER BY id DESC`, [t.code])
  return { members, invitations }
}

/** Change le rôle ou le profil d'un membre. Il reste toujours au moins un administrateur. */
export async function updateMember(t: Tenant, email: string, patch: { role?: Role; profile?: string | null }): Promise<MemberView> {
  return withDirectory(async (c) => {
    const m = await lockMember(c, t, email)
    const role = patch.role ?? m.role
    const profile = await checkProfile(t, role, patch.profile !== undefined ? patch.profile : role === 'admin' ? null : m.profile)
    if (m.role === 'admin' && role !== 'admin') await assertAnotherAdmin(c, t, m.user_id)
    await c.query('UPDATE catalog.membership SET role = $3, profile = $4 WHERE user_id = $1 AND tenant_code = $2', [m.user_id, t.code, role, profile])
    return { email: m.email, name: m.name, role, profile, since: m.created_at }
  })
}

/** Retire un membre du client ; ses sessions sur ce client se ferment. */
export async function removeMember(t: Tenant, email: string): Promise<void> {
  await withDirectory(async (c) => {
    const m = await lockMember(c, t, email)
    if (m.role === 'admin') await assertAnotherAdmin(c, t, m.user_id)
    await c.query('DELETE FROM catalog.membership WHERE user_id = $1 AND tenant_code = $2', [m.user_id, t.code])
    await c.query('DELETE FROM catalog.session WHERE user_id = $1 AND tenant_code = $2', [m.user_id, t.code])
  })
}

async function lockMember(c: pg.ClientBase, t: Tenant, email: string) {
  // Les administrateurs du client sont verrouillés ensemble : deux retraits simultanés ne peuvent pas laisser l'espace sans admin.
  await c.query(`SELECT 1 FROM catalog.membership WHERE tenant_code = $1 AND role = 'admin' FOR UPDATE`, [t.code])
  const { rows: [m] } = await c.query<{ user_id: number; email: string; name: string; role: Role; profile: string | null; created_at: Date }>(
    `SELECT m.user_id, u.email, u.name, m.role, m.profile, m.created_at FROM catalog.membership m
     JOIN catalog.user_account u ON u.id = m.user_id WHERE m.tenant_code = $1 AND lower(u.email) = lower($2) FOR UPDATE OF m`, [t.code, email])
  if (!m) throw new NotFoundError(`${email} ne fait pas partie de cet espace`)
  return m
}

async function assertAnotherAdmin(c: pg.ClientBase, t: Tenant, userId: number) {
  const { rows: [r] } = await c.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM catalog.membership WHERE tenant_code = $1 AND role = 'admin' AND user_id <> $2`, [t.code, userId])
  if (!r!.n) throw new ConflictError("l'espace doit garder au moins un administrateur")
}

/** Un admin voit tout ; un éditeur ou un lecteur peut être limité par un profil existant du client. */
async function checkProfile(t: Tenant, role: Role, profile: string | null): Promise<string | null> {
  if (!ROLES.includes(role)) throw new InvalidError(`rôle « ${role} » inconnu`)
  if (profile === null) return null
  if (role === 'admin') throw new InvalidError("un administrateur a accès à tout : pas de profil d'accès")
  const exists = await withTenant(t, async (c) => (await c.query('SELECT 1 FROM access_profile WHERE code = $1', [profile])).rowCount)
  if (!exists) throw new InvalidError(`profil d'accès « ${profile} » inconnu`)
  return profile
}

async function accountId(email: string): Promise<number | null> {
  const [u] = await directoryQuery<{ id: number }>('SELECT id FROM catalog.user_account WHERE lower(email) = lower($1)', [email])
  return u?.id ?? null
}

// ---- Profils d'accès (base du client) ----

export type ProfileView = { code: string; allCategories: boolean; categories: string[] }
const PROFILE_CODE = /^[A-Za-z0-9_-]{1,100}$/

export async function listProfiles(t: Tenant): Promise<ProfileView[]> {
  return withTenant(t, async (c) => (await c.query<ProfileView>(
    `SELECT p.code, p.all_categories AS "allCategories",
            array(SELECT c.code FROM access_profile_category pc JOIN category c ON c.id = pc.category_id
                  WHERE pc.profile_id = p.id ORDER BY c.code) AS categories
     FROM access_profile p ORDER BY p.code`)).rows)
}

export type ProfileInput = { code: string; allCategories?: boolean; categories?: string[] }

export async function createProfile(t: Tenant, input: ProfileInput): Promise<ProfileView> {
  if (!PROFILE_CODE.test(input.code)) throw new InvalidError(`code de profil « ${input.code} » invalide`)
  return withTenant(t, async (c) => {
    const { rows: [p] } = await c.query<{ id: number }>(
      'INSERT INTO access_profile (code, all_categories) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING RETURNING id', [input.code, input.allCategories ?? false])
    if (!p) throw new ConflictError(`le profil « ${input.code} » existe déjà`)
    await setProfileCategories(c, p.id, input.categories ?? [])
    return readProfile(c, input.code)
  })
}

export async function patchProfile(t: Tenant, code: string, patch: { allCategories?: boolean; categories?: string[] }): Promise<ProfileView> {
  return withTenant(t, async (c) => {
    const { rows: [p] } = await c.query<{ id: number }>('SELECT id FROM access_profile WHERE code = $1 FOR UPDATE', [code])
    if (!p) throw new NotFoundError(`profil « ${code} » introuvable`)
    if (patch.allCategories !== undefined) await c.query('UPDATE access_profile SET all_categories = $2 WHERE id = $1', [p.id, patch.allCategories])
    if (patch.categories) {
      await c.query('DELETE FROM access_profile_category WHERE profile_id = $1', [p.id])
      await setProfileCategories(c, p.id, patch.categories)
    }
    return readProfile(c, code)
  })
}

/** Un profil encore porté par un membre, une invitation ou un jeton ne se supprime pas. */
export async function deleteProfile(t: Tenant, code: string): Promise<void> {
  const [used] = await directoryQuery<{ n: number }>(
    `SELECT (SELECT count(*) FROM catalog.membership WHERE tenant_code = $1 AND profile = $2)
          + (SELECT count(*) FROM catalog.invitation WHERE tenant_code = $1 AND profile = $2 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now())
          + (SELECT count(*) FROM catalog.api_token WHERE tenant_code = $1 AND profile = $2 AND revoked_at IS NULL) AS n`, [t.code, code])
  if (Number(used!.n) > 0) throw new ConflictError(`le profil « ${code} » est utilisé par ${used!.n} membre(s), invitation(s) ou jeton(s)`)
  const r = await withTenant(t, (c) => c.query('DELETE FROM access_profile WHERE code = $1', [code]))
  if (!r.rowCount) throw new NotFoundError(`profil « ${code} » introuvable`)
}

async function setProfileCategories(c: pg.ClientBase, profileId: number, codes: string[]) {
  if (!codes.length) return
  const { rows } = await c.query<{ id: number; code: string }>('SELECT id, code FROM category WHERE code = ANY($1)', [codes])
  const missing = codes.filter((x) => !rows.some((r) => r.code === x))
  if (missing.length) throw new InvalidError(`nœud(s) inconnu(s) : ${missing.join(', ')}`)
  await c.query('INSERT INTO access_profile_category SELECT $1, unnest($2::int[]) ON CONFLICT DO NOTHING', [profileId, rows.map((r) => r.id)])
}

async function readProfile(c: pg.ClientBase, code: string): Promise<ProfileView> {
  const { rows: [p] } = await c.query<ProfileView>(
    `SELECT p.code, p.all_categories AS "allCategories",
            array(SELECT c.code FROM access_profile_category pc JOIN category c ON c.id = pc.category_id
                  WHERE pc.profile_id = p.id ORDER BY c.code) AS categories
     FROM access_profile p WHERE p.code = $1`, [code])
  return p!
}

// ---- Jetons d'API, vus par un administrateur ----

export async function listTokens(t: Tenant) {
  return directoryQuery<{ name: string; profile: string | null; createdAt: Date; revokedAt: Date | null }>(
    `SELECT name, profile, created_at AS "createdAt", revoked_at AS "revokedAt" FROM catalog.api_token
     WHERE tenant_code = $1 ORDER BY revoked_at IS NOT NULL, created_at DESC LIMIT 200`, [t.code])
}

/** Crée un jeton d'API depuis l'interface ; il n'est montré qu'une fois. Le nom identifie le jeton parmi les actifs. */
export async function createApiToken(t: Tenant, name: string, profile: string | null): Promise<string> {
  const n = cleanName(name, 'nom du jeton')
  if (profile !== null) await checkProfile(t, 'editor', profile)
  const [active] = await directoryQuery('SELECT 1 FROM catalog.api_token WHERE tenant_code = $1 AND name = $2 AND revoked_at IS NULL', [t.code, n])
  if (active) throw new ConflictError(`un jeton actif s'appelle déjà « ${n} »`)
  const token = `pim_${randomBytes(32).toString('base64url')}`
  await directoryQuery('INSERT INTO catalog.api_token (tenant_code, name, token_hash, profile) VALUES ($1, $2, $3, $4)', [t.code, n, hash(token), profile])
  return token
}

export async function revokeApiToken(t: Tenant, name: string): Promise<void> {
  const r = await directoryQuery<{ id: number }>(
    'UPDATE catalog.api_token SET revoked_at = now() WHERE tenant_code = $1 AND name = $2 AND revoked_at IS NULL RETURNING id', [t.code, name])
  if (!r.length) throw new NotFoundError(`aucun jeton actif « ${name} »`)
}

/** Pour la ligne de commande : premier administrateur d'un client existant (créé par `create`). */
export async function createAdmin(tenant: string, email: string, name: string, password: string, resetPassword = false): Promise<void> {
  const e = normalizeEmail(email)
  const passwordHash = await hashPassword(password)
  await openTenant(tenant)
  await withDirectory(async (c) => {
    const { rows: [u] } = await c.query<{ id: number }>(
      `INSERT INTO catalog.user_account (email, name, password_hash) VALUES ($1, $2, $3)
       ON CONFLICT (lower(email)) DO UPDATE SET name = excluded.name,
         password_hash = CASE WHEN $4 THEN excluded.password_hash ELSE catalog.user_account.password_hash END
       RETURNING id`, [e, cleanName(name), passwordHash, resetPassword])
    await c.query(`INSERT INTO catalog.membership (user_id, tenant_code, role) VALUES ($1, $2, 'admin')
                   ON CONFLICT (user_id, tenant_code) DO UPDATE SET role = 'admin', profile = NULL`, [u!.id, tenant])
  })
}
