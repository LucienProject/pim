import { readFile } from 'node:fs/promises'
import pg from 'pg'

const base = { host: '127.0.0.1', port: Number(process.env.PG_PORT ?? 54329), database: process.env.PG_DATABASE ?? 'pim' }
const options = '-c search_path=pim'

/** Compte propriétaire : réservé au schéma et au chargement en masse, il contourne la RLS. */
export const adminConfig: pg.ClientConfig = { ...base, options, user: 'pim_admin', password: 'pim_admin' }

// Les bigint restent sous 2^53 ici : on les lit comme des nombres.
pg.types.setTypeParser(pg.types.builtins.INT8, Number)

export const pool = new pg.Pool({ ...base, options, user: 'pim_app', password: 'pim_app', max: 6 })

/** Exécute `work` dans une transaction limitée à un client. */
export async function withTenant<T>(
  tenantId: number,
  work: (c: pg.PoolClient) => Promise<T>,
  isolation: 'READ COMMITTED' | 'REPEATABLE READ' = 'READ COMMITTED'
): Promise<T> {
  const c = await pool.connect()
  let broken: Error | undefined
  try {
    await c.query(`BEGIN ISOLATION LEVEL ${isolation}`)
    await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [String(tenantId)])
    const result = await work(c)
    await c.query('COMMIT')
    return result
  } catch (e) {
    await c.query('ROLLBACK').catch((r: Error) => { broken = r })
    throw e
  } finally {
    c.release(broken)
  }
}

export async function withAdmin<T>(work: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client(adminConfig)
  await c.connect()
  try {
    return await work(c)
  } finally {
    await c.end()
  }
}

export async function resetSchema(): Promise<void> {
  const sql = await readFile(new URL('../db/schema.sql', import.meta.url), 'utf8')
  await withAdmin((c) => c.query(sql))
}
