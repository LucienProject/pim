// Annuaire des clients : création, ouverture et suppression d'un client (base PostgreSQL + index Elasticsearch).
import { readFile } from 'node:fs/promises'
import pg from 'pg'
import { app, SEARCH_PATH, server, withAdmin, type Tenant } from './db.ts'
import { createIndex, deleteIndex } from './es.ts'

/** Préfixe de toutes les ressources : la base d'annuaire s'appelle ainsi. Les tests en utilisent un autre. */
export const PREFIX = process.env.PIM_PREFIX ?? 'pim'
if (!/^[a-z][a-z0-9_]{0,15}$/.test(PREFIX)) throw new Error(`PIM_PREFIX invalide : ${PREFIX}`)
const CODE = /^[a-z][a-z0-9_]{0,30}$/
/** Connexions par client et par processus. Au-delà de quelques dizaines de clients actifs, passer par PgBouncer. */
const POOL_SIZE = 6

const names = (code: string) => ({ database: `${PREFIX}_t_${code}`, index: `${PREFIX}_${code}_products` })
const sql = (file: string) => readFile(new URL(`../db/${file}`, import.meta.url), 'utf8')
const ident = (name: string) => pg.escapeIdentifier(name)

let directory: pg.Pool | undefined
const open = new Map<string, Promise<Tenant>>()

/** Crée la base d'annuaire et ses tables si besoin. Idempotent. */
export async function ensureCatalog(): Promise<void> {
  await withAdmin('postgres', async (c) => {
    if (!(await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [PREFIX])).rowCount) {
      await c.query(`CREATE DATABASE ${ident(PREFIX)}`)
    }
  })
  const catalog = await sql('catalog.sql')
  await withAdmin(PREFIX, (c) => c.query(catalog))
}

/** Crée un client : ligne d'annuaire, base, schéma et index. Le client n'est servi qu'une fois tout créé. */
export async function createTenant(code: string): Promise<Tenant> {
  if (!CODE.test(code)) throw new Error(`code client invalide : « ${code} » (minuscules, chiffres et _)`)
  await ensureCatalog()
  const { database, index } = names(code)
  await withAdmin(PREFIX, (c) => c.query(
    'INSERT INTO catalog.tenant (code, database, search_index) VALUES ($1, $2, $3)', [code, database, index]))
  await withAdmin('postgres', async (c) => {
    await c.query(`CREATE DATABASE ${ident(database)}`)
    // Seul pim_app peut s'y connecter, en plus du propriétaire.
    await c.query(`REVOKE ALL ON DATABASE ${ident(database)} FROM PUBLIC`)
    await c.query(`GRANT CONNECT ON DATABASE ${ident(database)} TO pim_app`)
  })
  const schema = await sql('schema.sql')
  await withAdmin(database, (c) => c.query(schema))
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
  directory ??= new pg.Pool({ ...server, ...app, database: PREFIX, max: 2 })
  const row = (await directory.query<{ id: number; database: string; search_index: string }>(
    `SELECT id, database, search_index FROM catalog.tenant WHERE code = $1 AND status = 'active'`, [code])).rows[0]
  if (!row) throw new Error(`client « ${code} » introuvable`)
  const pool = new pg.Pool({ ...server, ...app, database: row.database, options: SEARCH_PATH, max: POOL_SIZE })
  return { id: row.id, code, database: row.database, index: row.search_index, pool }
}

/** Ferme tous les pools ouverts par ce processus. */
export async function closeTenants(): Promise<void> {
  const tenants = await Promise.allSettled(open.values())
  open.clear()
  await Promise.all(tenants.map((t) => (t.status === 'fulfilled' ? t.value.pool.end() : undefined)))
  await directory?.end()
  directory = undefined
}
