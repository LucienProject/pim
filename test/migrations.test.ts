import assert from 'node:assert/strict'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

// Préfixe propre à ce fichier : node lance les fichiers de test en parallèle.
process.env.PIM_PREFIX = 'pimmig'
const { withAdmin, withTenant } = await import('../src/db.ts')
const { loadMigrations, migrateAll, migrateDatabase, migrateTenant, migrationStatus, MIGRATIONS_DIR } = await import('../src/migrations.ts')
const { closeTenants, createTenant, dropTenant, openTenant } = await import('../src/tenants.ts')

// Copie des vraies migrations, à laquelle chaque test ajoute les siennes.
let dir: string
const add = (file: string, sql: string) => writeFile(join(dir, file), sql)
const versions = async () => Object.fromEntries((await migrationStatus(dir)).tenants.map((t) => [t.code, t.schema_version]))
const byCode = <T extends { code: string }>(list: T[]) => Object.fromEntries(list.map((x) => [x.code, x]))

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pim-migrations-'))
  await copyFile(join(MIGRATIONS_DIR, '0001_initial.sql'), join(dir, '0001_initial.sql'))
  for (const code of ['a', 'b', 'c']) await dropTenant(code)
})
after(async () => {
  await closeTenants()
  await rm(dir, { recursive: true })
})

test('un nouveau client est créé à la dernière version', async () => {
  const t = await createTenant('a', dir)
  assert.deepEqual(await versions(), { a: 1 })
  const { rows } = await withAdmin(t.database, (c) => c.query('SELECT version, name, checksum FROM migration.applied'))
  assert.deepEqual(rows, [{ version: 1, name: 'initial', checksum: (await loadMigrations(dir))[0]!.checksum }])
})

test('une nouvelle migration est appliquée à tous les clients, une seule fois', async () => {
  await createTenant('b', dir)
  await add('0002_brand.sql', 'CREATE TABLE pim.brand (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, code text NOT NULL UNIQUE);')
  const first = byCode(await migrateAll({ dir }))
  assert.deepEqual([first.a!.applied, first.b!.applied], [[2], [2]])
  const second = byCode(await migrateAll({ dir }))
  assert.deepEqual([second.a!.applied, second.b!.applied], [[], []])
  assert.deepEqual(await versions(), { a: 2, b: 2 })

  // Droits par défaut : l'application se sert de la nouvelle table sans GRANT écrit à la main.
  const { rows } = await withTenant(await openTenant('a'), (c) => c.query(`INSERT INTO brand (code) VALUES ('acme') RETURNING id`))
  assert.equal(rows[0].id, 1)
})

test('une migration en erreur est annulée en entier, sans bloquer les autres clients', async () => {
  const b = await openTenant('b')
  await withAdmin(b.database, (c) => c.query('CREATE TABLE pim.collision (id int)'))
  await add('0003_label.sql', 'ALTER TABLE pim.brand ADD COLUMN label text;\nCREATE TABLE pim.collision (id int);')

  const r = byCode(await migrateAll({ dir }))
  assert.deepEqual(r.a!.applied, [3])
  assert.match(r.b!.error!, /0003_label : .*collision.* already exists/)
  assert.deepEqual(await versions(), { a: 3, b: 2 })
  // La première instruction de la migration n'a pas survécu à l'échec de la seconde.
  const label = await withAdmin(b.database, (c) => c.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name = 'brand' AND column_name = 'label'`))
  assert.equal(label.rowCount, 0)

  await withAdmin(b.database, (c) => c.query('DROP TABLE pim.collision'))
  assert.deepEqual((await migrateTenant('b', await loadMigrations(dir))).applied, [3])
  assert.deepEqual(await versions(), { a: 3, b: 3 })
})

test('une migration déjà appliquée puis modifiée est refusée', async () => {
  await add('0002_brand.sql', 'CREATE TABLE pim.brand (id bigint PRIMARY KEY);')
  try {
    await assert.rejects(migrateTenant('a', await loadMigrations(dir)), /0002_brand modifiée après avoir été appliquée/)
  } finally {
    await add('0002_brand.sql', 'CREATE TABLE pim.brand (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, code text NOT NULL UNIQUE);')
  }
  assert.deepEqual((await migrateTenant('a', await loadMigrations(dir))).applied, [])
})

test('une base plus récente que le code est refusée', async () => {
  const a = await openTenant('a')
  await assert.rejects(migrateDatabase(a.database, (await loadMigrations(dir)).slice(0, 2)), /version 3, plus récente que le code \(2\)/)
})

test('deux migrations simultanées appliquent chaque fichier une seule fois', async () => {
  await add('0004_supplier.sql', 'CREATE TABLE pim.supplier (id int PRIMARY KEY);')
  const list = await loadMigrations(dir)
  const results = await Promise.all([migrateTenant('a', list), migrateTenant('a', list)])
  assert.deepEqual(results.map((r) => r.applied).sort(), [[], [4]])
  await migrateAll({ dir })
})

test('une migration hors transaction peut créer un index sans bloquer les écritures', async () => {
  await add('0005_brand_label.sql', '-- pim:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS brand_label ON pim.brand (label);\n')
  const r = await migrateAll({ dir })
  assert.ok(r.every((x) => !x.error && x.to === 5), JSON.stringify(r))
  for (const code of ['a', 'b']) {
    const t = await openTenant(code)
    assert.equal((await withAdmin(t.database, (c) => c.query(`SELECT 1 FROM pg_indexes WHERE indexname = 'brand_label'`))).rowCount, 1)
  }
})

test('un fichier mal nommé ou un numéro manquant est refusé avant de créer quoi que ce soit', async () => {
  const other = await mkdtemp(join(tmpdir(), 'pim-migrations-'))
  try {
    await copyFile(join(MIGRATIONS_DIR, '0001_initial.sql'), join(other, '0001_initial.sql'))
    await writeFile(join(other, '0003_trou.sql'), 'SELECT 1;')
    await assert.rejects(createTenant('c', other), /0003_trou.sql : numéro 2 attendu/)
    assert.ok(!('c' in await versions()), 'aucune entrée créée')
    await rm(join(other, '0003_trou.sql'))
    await writeFile(join(other, 'ajout.sql'), 'SELECT 1;')
    await assert.rejects(loadMigrations(other), /mal nommée : ajout.sql/)
  } finally {
    await rm(other, { recursive: true })
  }
})
