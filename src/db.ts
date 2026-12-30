import pg from 'pg'

export const server = { host: '127.0.0.1', port: Number(process.env.PG_PORT ?? 54329) }
/** Compte propriétaire : réservé à la création des bases, au schéma et au chargement en masse. */
export const admin = { user: 'pim_admin', password: 'pim_admin' }
/** Compte de l'application : ne possède rien, lit l'annuaire et travaille dans les bases clients. */
export const app = { user: 'pim_app', password: 'pim_app' }
export const SEARCH_PATH = '-c search_path=pim'
/** Préfixe de toutes les ressources : la base d'annuaire s'appelle ainsi. Les tests en utilisent un autre. */
export const PREFIX = process.env.PIM_PREFIX ?? 'pim'
if (!/^[a-z][a-z0-9_]{0,15}$/.test(PREFIX)) throw new Error(`PIM_PREFIX invalide : ${PREFIX}`)

// Les bigint restent sous 2^53 ici : on les lit comme des nombres.
pg.types.setTypeParser(pg.types.builtins.INT8, Number)

/** Un client ouvert : sa base, son index et son pool de connexions. */
export type Tenant = { id: number; code: string; database: string; index: string; pool: pg.Pool }

/** Exécute `work` dans une transaction sur la base du client. */
export async function withTenant<T>(
  tenant: Tenant,
  work: (c: pg.PoolClient) => Promise<T>,
  isolation: 'READ COMMITTED' | 'REPEATABLE READ' = 'READ COMMITTED'
): Promise<T> {
  const c = await tenant.pool.connect()
  let broken: Error | undefined
  try {
    await c.query(`BEGIN ISOLATION LEVEL ${isolation}`)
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

/** Connexion propriétaire à une base donnée, hors pool. */
export async function withAdmin<T>(database: string, work: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ ...server, ...admin, database, options: SEARCH_PATH })
  await c.connect()
  try {
    return await work(c)
  } finally {
    await c.end()
  }
}
