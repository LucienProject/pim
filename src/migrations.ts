// Migrations des bases clients : fichiers db/migrations/NNNN_nom.sql, appliqués dans l'ordre à chaque base.
// La référence est la table migration.applied de chaque base ; l'annuaire en garde une copie (schema_version).
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { PREFIX, withAdmin } from './db.ts'
import { syncMapping } from './es.ts'

export const MIGRATIONS_DIR = fileURLToPath(new URL('../db/migrations', import.meta.url))
const FILE = /^(\d{4})_([a-z0-9_]+)\.sql$/
/** En première ligne : la migration s'exécute hors transaction (CREATE INDEX CONCURRENTLY…). Elle doit alors être rejouable. */
const NO_TRANSACTION = /^-- pim:no-transaction\b/

export type Migration = { version: number; name: string; sql: string; checksum: string; transactional: boolean }
export type Outcome = { code: string; from: number; to: number; applied: number[]; error?: string }

/** Lit et vérifie les fichiers : noms conformes, numéros 1, 2, 3… sans trou ni doublon. */
export async function loadMigrations(dir = MIGRATIONS_DIR): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()
  const migrations: Migration[] = []
  for (const file of files) {
    const m = FILE.exec(file)
    if (!m) throw new Error(`migration mal nommée : ${file} (attendu : 0001_nom.sql)`)
    const version = Number(m[1])
    if (version !== migrations.length + 1) throw new Error(`migration ${file} : numéro ${migrations.length + 1} attendu`)
    const sql = await readFile(join(dir, file), 'utf8')
    migrations.push({
      version, name: m[2]!, sql, transactional: !NO_TRANSACTION.test(sql),
      checksum: createHash('sha256').update(sql).digest('hex')
    })
  }
  if (!migrations.length) throw new Error(`aucune migration dans ${dir}`)
  return migrations
}

/** Crée la base d'annuaire et la met à jour (db/catalog.sql, idempotent). */
export async function ensureCatalog(): Promise<void> {
  await withAdmin('postgres', async (c) => {
    if (!(await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [PREFIX])).rowCount) {
      await c.query(`CREATE DATABASE ${pg.escapeIdentifier(PREFIX)}`)
    }
  })
  const catalog = await readFile(new URL('../db/catalog.sql', import.meta.url), 'utf8')
  await withAdmin(PREFIX, (c) => c.query(catalog))
}

const label = (m: Migration) => `${String(m.version).padStart(4, '0')}_${m.name}`

/** Amène une base à la dernière migration. Chaque migration est appliquée en entier ou pas du tout. */
export async function migrateDatabase(database: string, migrations: Migration[]): Promise<Omit<Outcome, 'code'>> {
  return withAdmin(database, async (c) => {
    // Verrou de session : deux déploiements simultanés appliquent chaque migration une seule fois.
    await c.query(`SELECT pg_advisory_lock(hashtext('pim.migrate'))`)
    await c.query(`CREATE SCHEMA IF NOT EXISTS migration;
      CREATE TABLE IF NOT EXISTS migration.applied (
        version     int PRIMARY KEY,
        name        text NOT NULL,
        checksum    text NOT NULL,
        applied_at  timestamptz NOT NULL DEFAULT now(),
        duration_ms int NOT NULL
      )`)
    const done = (await c.query<{ version: number; checksum: string }>(
      'SELECT version, checksum FROM migration.applied ORDER BY version')).rows
    for (const row of done) {
      const m = migrations[row.version - 1]
      if (!m) throw new Error(`base en version ${row.version}, plus récente que le code (${migrations.length})`)
      if (m.checksum !== row.checksum) throw new Error(`migration ${label(m)} modifiée après avoir été appliquée`)
    }
    const from = done.length
    const applied: number[] = []
    for (const m of migrations.slice(from)) {
      await apply(c, m)
      applied.push(m.version)
    }
    return { from, to: from + applied.length, applied }
  })
}

async function apply(c: pg.Client, m: Migration): Promise<void> {
  const start = performance.now()
  const record = () => c.query('INSERT INTO migration.applied (version, name, checksum, duration_ms) VALUES ($1, $2, $3, $4)',
    [m.version, m.name, m.checksum, Math.round(performance.now() - start)])
  try {
    if (!m.transactional) {
      await c.query(m.sql)
      await record()
      return
    }
    await c.query('BEGIN')
    try {
      await c.query(m.sql)
      await record()
      await c.query('COMMIT')
    } catch (e) {
      await c.query('ROLLBACK')
      throw e
    }
  } catch (e) {
    throw new Error(`migration ${label(m)} : ${(e as Error).message}`, { cause: e })
  }
}

/** Migre un client et recopie sa version dans l'annuaire, même après un échec partiel. */
export async function migrateTenant(code: string, migrations?: Migration[]): Promise<Outcome> {
  const list = migrations ?? await loadMigrations()
  const row = (await withAdmin(PREFIX, (c) => c.query<{ database: string; search_index: string }>(
    'SELECT database, search_index FROM catalog.tenant WHERE code = $1', [code]))).rows[0]
  if (!row) throw new Error(`client « ${code} » introuvable`)
  try {
    const outcome = { code, ...await migrateDatabase(row.database, list) }
    // L'index suit le code : les champs nouveaux sont ajoutés (Elasticsearch n'accepte que des ajouts).
    await syncMapping(row.search_index)
    return outcome
  } finally {
    await withAdmin(row.database, async (c) => {
      const exists = (await c.query(`SELECT to_regclass('migration.applied') AS t`)).rows[0].t
      const version = exists ? (await c.query<{ v: number }>('SELECT coalesce(max(version), 0) AS v FROM migration.applied')).rows[0]!.v : 0
      await withAdmin(PREFIX, (d) => d.query('UPDATE catalog.tenant SET schema_version = $2 WHERE code = $1', [code, version]))
    }).catch(() => {}) // la copie n'est qu'un reflet : l'erreur de migration reste celle à signaler
  }
}

/** Migre tous les clients actifs, quelques-uns à la fois. Un échec n'arrête pas les autres clients. */
export async function migrateAll(o: { dir?: string; concurrency?: number; log?: (m: string) => void } = {}): Promise<Outcome[]> {
  const migrations = await loadMigrations(o.dir)
  await ensureCatalog()
  const log = o.log ?? (() => {})
  const codes = (await withAdmin(PREFIX, (c) => c.query<{ code: string }>(
    `SELECT code FROM catalog.tenant WHERE status = 'active' ORDER BY code`))).rows.map((r) => r.code)
  const outcomes: Outcome[] = []
  let next = 0
  await Promise.all(Array.from({ length: Math.min(o.concurrency ?? 4, codes.length) }, async () => {
    while (next < codes.length) {
      const code = codes[next++]!
      try {
        const r = await migrateTenant(code, migrations)
        log(`${code} : ${r.applied.length ? `${r.from} → ${r.to}` : `à jour (${r.to})`}`)
        outcomes.push(r)
      } catch (e) {
        const version = (await withAdmin(PREFIX, (c) => c.query<{ v: number }>(
          'SELECT schema_version AS v FROM catalog.tenant WHERE code = $1', [code]))).rows[0]?.v ?? 0
        log(`${code} : ÉCHEC en version ${version} : ${(e as Error).message}`)
        outcomes.push({ code, from: version, to: version, applied: [], error: (e as Error).message })
      }
    }
  }))
  return outcomes.sort((a, b) => a.code.localeCompare(b.code))
}

/** Version de chaque client d'après l'annuaire, comparée à la dernière migration disponible. */
export async function migrationStatus(dir?: string) {
  const latest = (await loadMigrations(dir)).length
  await ensureCatalog()
  const rows = (await withAdmin(PREFIX, (c) => c.query<{ code: string; status: string; schema_version: number }>(
    'SELECT code, status, schema_version FROM catalog.tenant ORDER BY code'))).rows
  return { latest, tenants: rows.map((r) => ({ ...r, pending: latest - r.schema_version })) }
}
