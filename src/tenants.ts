// Annuaire des clients : création, ouverture et suppression d'un client (base PostgreSQL + index Elasticsearch).
import pg from 'pg'
import { app, PREFIX, SEARCH_PATH, server, withAdmin, type Tenant } from './db.ts'
import { createIndex, deleteIndex } from './es.ts'
import { ensureCatalog, loadMigrations, migrateTenant } from './migrations.ts'
import { InvalidError, NotFoundError } from './errors.ts'

const CODE = /^[a-z][a-z0-9_]{0,30}$/
/** Connexions par client et par processus. Au-delà de quelques dizaines de clients actifs, passer par PgBouncer. */
const POOL_SIZE = 6

const names = (code: string) => ({ database: `${PREFIX}_t_${code}`, index: `${PREFIX}_${code}_products` })
const ident = (name: string) => pg.escapeIdentifier(name)

let directory: pg.Pool | undefined
const open = new Map<string, Promise<Tenant>>()

/** Crée un client : ligne d'annuaire, base, migrations et index. Le client n'est servi qu'une fois tout créé. */
export async function createTenant(code: string, migrationsDir?: string, name: string | null = null): Promise<Tenant> {
  if (!CODE.test(code)) throw new InvalidError(`code client invalide : « ${code} » (minuscules, chiffres et _)`)
  const migrations = await loadMigrations(migrationsDir) // un fichier invalide arrête tout avant de créer quoi que ce soit
  await ensureCatalog()
  const { database, index } = names(code)
  await withAdmin(PREFIX, (c) => c.query(
    'INSERT INTO catalog.tenant (code, database, search_index, name) VALUES ($1, $2, $3, $4)', [code, database, index, name]))
  await withAdmin('postgres', async (c) => {
    await c.query(`CREATE DATABASE ${ident(database)}`)
    // Seul pim_app peut s'y connecter, en plus du propriétaire.
    await c.query(`REVOKE ALL ON DATABASE ${ident(database)} FROM PUBLIC`)
    await c.query(`GRANT CONNECT ON DATABASE ${ident(database)} TO pim_app`)
  })
  await migrateTenant(code, migrations)
  await createIndex(index)
  await withAdmin(PREFIX, (c) => c.query(`UPDATE catalog.tenant SET status = 'active' WHERE code = $1`, [code]))
  return openTenant(code)
}

/** Supprime un client et toutes ses données. Ne fait rien s'il n'existe pas ; termine aussi un client inachevé. */
export async function dropTenant(code: string): Promise<void> {
  await ensureCatalog()
  const row = (await withAdmin(PREFIX, (c) => c.query<{ database: string; search_index: string }>(
    'SELECT database, search_index FROM catalog.tenant WHERE code = $1', [code]))).rows[0]
  if (!row) return
  const opened = open.get(code)
  open.delete(code)
  await opened?.then((t) => t.pool.end(), () => {})
  await withAdmin('postgres', (c) => c.query(`DROP DATABASE IF EXISTS ${ident(row.database)} WITH (FORCE)`))
  await deleteIndex(row.search_index)
  await withAdmin(PREFIX, (c) => c.query('DELETE FROM catalog.tenant WHERE code = $1', [code]))
}

/** Ouvre un client actif. Le pool est créé une fois par processus, puis réutilisé. */
export function openTenant(code: string): Promise<Tenant> {
  let tenant = open.get(code)
  if (!tenant) {
    tenant = resolve(code)
    tenant.catch(() => open.delete(code))
    open.set(code, tenant)
  }
  return tenant
}

async function resolve(code: string): Promise<Tenant> {
  const [row] = await directoryQuery<{ id: number; database: string; search_index: string }>(
    `SELECT id, database, search_index FROM catalog.tenant WHERE code = $1 AND status = 'active'`, [code])
  if (!row) throw new NotFoundError(`client « ${code} » introuvable`)
  const pool = new pg.Pool({ ...server, ...app, database: row.database, options: SEARCH_PATH, max: POOL_SIZE })
  // Une connexion inactive coupée par le serveur (redémarrage, base supprimée) est retirée du pool, sans
  // arrêter le processus : sans ce gestionnaire, l'erreur émise par pg serait fatale.
  pool.on('error', (e) => console.warn(`client « ${code} » : connexion perdue (${e.message})`))
  return { id: row.id, code, database: row.database, index: row.search_index, pool }
}

function directoryPool(): pg.Pool {
  directory ??= new pg.Pool({ ...server, ...app, database: PREFIX, max: 8 })
    .on('error', (e) => console.warn(`annuaire : connexion perdue (${e.message})`))
  return directory
}

/** Requête sur l'annuaire, avec le compte de l'application. */
export async function directoryQuery<T extends pg.QueryResultRow>(text: string, params: unknown[]): Promise<T[]> {
  return (await directoryPool().query<T>(text, params)).rows
}

/** Transaction sur l'annuaire (comptes, sessions, invitations), avec le compte de l'application. */
export async function withDirectory<T>(work: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await directoryPool().connect()
  try {
    await c.query('BEGIN')
    const result = await work(c)
    await c.query('COMMIT')
    return result
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    c.release()
  }
}

/** Clients déjà ouverts par ce processus. */
export async function openTenants(): Promise<Tenant[]> {
  return (await Promise.allSettled(open.values())).flatMap((t) => (t.status === 'fulfilled' ? [t.value] : []))
}

/** Ferme tous les pools ouverts par ce processus. */
export async function closeTenants(): Promise<void> {
  const tenants = await Promise.allSettled(open.values())
  open.clear()
  await Promise.all(tenants.map((t) => (t.status === 'fulfilled' ? t.value.pool.end() : undefined)))
  await directory?.end()
  directory = undefined
}
