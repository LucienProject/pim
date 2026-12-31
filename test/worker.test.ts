import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'

// Préfixe propre à ce fichier : node lance les fichiers de test en parallèle.
process.env.PIM_PREFIX = 'pimwrk'
const dir = await mkdtemp(join(tmpdir(), 'pim-worker-'))
process.env.PIM_EXPORTS = join(dir, 'exports')
process.env.PIM_IMPORTS = join(dir, 'imports')
const { PREFIX, withAdmin, withTenant } = await import('../src/db.ts')
type Tenant = import('../src/db.ts').Tenant
const { createExportRun, exportFile } = await import('../src/exporter.ts')
const { reindex } = await import('../src/indexer.ts')
const { beginImport, createImport, executeImport, getImport } = await import('../src/import/runs.ts')
const { claim, enqueue, recentJobs } = await import('../src/queue.ts')
const { seed } = await import('../src/seed.ts')
const { closeTenants } = await import('../src/tenants.ts')
const { startWorker } = await import('../src/worker.ts')

let t: Tenant
const quiet = () => {}

before(async () => {
  t = await seed({ tenant: 'wrk', products: 300, locales: 2, extremes: 0 })
  await reindex(t)
})
beforeEach(async () => { await withAdmin(PREFIX, (c) => c.query('DELETE FROM catalog.job')) })
after(async () => {
  await closeTenants()
  await rm(dir, { recursive: true, force: true })
})

const exportRun = async (id: number) => (await withTenant(t, (c) => c.query<{ status: string; report: any }>(
  'SELECT status, report FROM export_run WHERE id = $1', [id]))).rows[0]!
const job = async (id: number) => (await withAdmin(PREFIX, (c) => c.query<{ status: string; attempts: number; error: string | null }>(
  'SELECT status, attempts, error FROM catalog.job WHERE id = $1', [id]))).rows[0]!

test("un export déposé dans la file est traité par le worker", async () => {
  const runId = await createExportRun(t, 'web')
  assert.equal((await exportRun(runId)).status, 'queued')
  const jobId = (await enqueue('export', 'wrk', { runId, format: 'csv' }))!
  const worker = await startWorker({ log: quiet })
  await worker.idle()
  await worker.stop()
  assert.equal((await exportRun(runId)).status, 'done')
  assert.ok((await stat(exportFile(t, runId))).size > 0)
  assert.deepEqual(await job(jobId), { status: 'done', attempts: 1, error: null })
})

test('une tâche dont le worker a disparu est reprise à l’expiration de son bail', async () => {
  const runId = await createExportRun(t, 'web')
  const jobId = (await enqueue('export', 'wrk', { runId }))!
  // Un worker prend la tâche puis meurt : son bail n'est jamais renouvelé.
  assert.equal((await claim('worker-mort'))!.id, jobId)
  await withTenant(t, (c) => c.query(`UPDATE export_run SET status = 'running' WHERE id = $1`, [runId]))
  const worker = await startWorker({ log: quiet })
  await new Promise((r) => setTimeout(r, 300))
  assert.equal((await job(jobId)).status, 'running', 'bail encore valide : personne ne la reprend')
  await withAdmin(PREFIX, (c) => c.query(`UPDATE catalog.job SET locked_until = now() - interval '1 second' WHERE id = $1`, [jobId]))
  await enqueue('purge', 'wrk', {}, 'purge:wrk') // réveille le worker
  await worker.idle()
  await worker.stop()
  assert.deepEqual(await job(jobId), { status: 'done', attempts: 2, error: null })
  assert.equal((await exportRun(runId)).status, 'done', 'l’export repart de zéro sous le même numéro')
})

test('après trois tentatives interrompues, la tâche est abandonnée et l’échec inscrit sur l’export', async () => {
  const runId = await createExportRun(t, 'web')
  const jobId = (await enqueue('export', 'wrk', { runId }))!
  await withAdmin(PREFIX, (c) => c.query(
    `UPDATE catalog.job SET status = 'running', attempts = 3, locked_by = 'mort', locked_until = now() - interval '1 second' WHERE id = $1`, [jobId]))
  const worker = await startWorker({ log: quiet })
  await worker.idle()
  await worker.stop()
  const j = await job(jobId)
  assert.equal(j.status, 'failed')
  assert.match(j.error!, /abandonné après 3 tentatives/)
  const run = await exportRun(runId)
  assert.equal(run.status, 'failed')
  assert.match(run.report.error, /abandonné/)
})

test('une erreur du traitement est définitive : pas de nouvelle tentative', async () => {
  const runId = await createExportRun(t, 'web')
  const jobId = (await enqueue('export', 'wrk', { runId, locales: ['xx_XX'] }))!
  const worker = await startWorker({ log: quiet })
  await worker.idle()
  await worker.stop()
  const j = await job(jobId)
  assert.deepEqual([j.status, j.attempts], ['failed', 1])
  assert.match(j.error!, /xx_XX/)
  assert.equal((await exportRun(runId)).status, 'failed')
})

test('deux demandes identiques en attente n’en font qu’une', async () => {
  assert.ok(await enqueue('purge', 'wrk', {}, 'purge:wrk'))
  assert.equal(await enqueue('purge', 'wrk', {}, 'purge:wrk'), null)
  assert.equal((await recentJobs('wrk')).filter((j) => j.status === 'queued').length, 1)
})

test('un client ne fait tourner qu’une tâche de chaque sorte à la fois', async () => {
  const first = (await enqueue('export', 'wrk', { runId: 0 }))!
  await enqueue('export', 'wrk', { runId: 0 })
  const imported = (await enqueue('import', 'wrk', { id: 0 }))!
  assert.equal((await claim('a'))!.id, first)
  // Le second export attend la fin du premier ; l'import, lui, peut partir.
  assert.equal((await claim('b'))!.id, imported)
  assert.equal(await claim('c'), null)
})

test('arrêt propre : le worker termine la tâche en cours avant de rendre la main', async () => {
  const runId = await createExportRun(t, 'web')
  const jobId = (await enqueue('export', 'wrk', { runId }))!
  const worker = await startWorker({ log: quiet })
  for (let i = 0; i < 100 && (await job(jobId)).status === 'queued'; i++) await new Promise((r) => setTimeout(r, 10))
  await worker.stop()
  assert.equal((await job(jobId)).status, 'done')
})

test('un import interrompu repart de zéro : rapport remis à zéro, lignes déjà écrites inchangées', async () => {
  const file = join(dir, 'p.csv')
  const { writeFile } = await import('node:fs/promises')
  await writeFile(file, 'code,price\nREPRISE-1,10\nREPRISE-2,abc\n')
  const draft = await createImport(t, { source: file, fileName: 'p.csv', kind: 'products' })
  await (await import('../src/import/runs.ts')).updateImport(t, draft.id, { options: { type: 'shoes' } })
  await beginImport(t, draft.id, false)
  assert.equal((await getImport(t, draft.id)).status, 'queued')
  assert.deepEqual(await executeImport(t, draft.id), { rows: 2, created: 1, updated: 0, unchanged: 0, failed: 1 })
  // Comme si le worker s'était arrêté en plein import : statut resté « running », rapport partiel.
  await withTenant(t, (c) => c.query(`UPDATE import_run SET status = 'running' WHERE id = $1`, [draft.id]))
  assert.deepEqual(await executeImport(t, draft.id), { rows: 2, created: 0, updated: 0, unchanged: 1, failed: 1 })
  const r = await getImport(t, draft.id)
  assert.equal(r.status, 'done')
  assert.equal(r.errors!.length, 1, 'les erreurs du premier passage ne sont pas doublées')
  assert.equal(await executeImport(t, draft.id), null, 'un import terminé n’est pas refait')
})
