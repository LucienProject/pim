// Worker : traite les tâches de fond déposées par l'API (exports, imports, effacements de valeurs), et
// balaie les clients pour rattraper l'indexation et les effacements en attente. Plusieurs workers peuvent
// tourner en même temps : la file (src/queue.ts) distribue les tâches et reprend celles d'un worker disparu.
import pg from 'pg'
import { app, PREFIX, server, withTenant, type Tenant } from './db.ts'
import { exportFile, runExport } from './exporter.ts'
import { executeImport } from './import/runs.ts'
import { hasPendingIndexing, scheduleIndexing } from './indexer.ts'
import { processAsset } from './media.ts'
import { runPurges } from './purge.ts'
import { claim, enqueue, finish, LEASE_SECONDS, listen, renew, workerId, type Job, type JobKind } from './queue.ts'
import { directoryQuery, openTenant } from './tenants.ts'

type Handler = {
  run: (t: Tenant, payload: any) => Promise<unknown>
  /** Après la dernière tentative (worker arrêté chaque fois) : l'échec est inscrit là où l'utilisateur le voit. */
  abandon: (t: Tenant, payload: any, message: string) => Promise<unknown>
}

const HANDLERS: Record<JobKind, Handler> = {
  export: {
    run: (t, p: { runId: number; format?: 'jsonl' | 'csv'; locales?: string[]; attributes?: string[] }) =>
      runExport(t, p.runId, { out: exportFile(t, p.runId), format: p.format, locales: p.locales, attributes: p.attributes }),
    abandon: (t, p: { runId: number }, message) => withTenant(t, (c) => c.query(
      `UPDATE export_run SET status = 'failed', finished_at = now(), report = $2 WHERE id = $1 AND status IN ('queued', 'running')`,
      [p.runId, { error: message }]))
  },
  import: {
    run: (t, p: { id: number }) => executeImport(t, p.id),
    abandon: (t, p: { id: number }, message) => withTenant(t, (c) => c.query(
      `UPDATE import_run SET status = 'failed', error = $2, finished_at = now() WHERE id = $1 AND status IN ('queued', 'running')`, [p.id, message]))
  },
  media: {
    run: (t, p: { code: string }) => processAsset(t, p.code),
    abandon: (t, p: { code: string }, message) => withTenant(t, (c) => c.query(
      `UPDATE asset SET status = 'failed', error = $2 WHERE code = $1 AND status = 'processing'`, [p.code, message]))
  },
  purge: {
    run: (t) => runPurges(t),
    // La purge garde son curseur : la prochaine demande (ou le balayage) la reprendra.
    abandon: async () => {}
  }
}

export type WorkerOptions = {
  /** Tâches traitées en même temps par ce worker. */
  concurrency?: number
  /** Intervalle du balayage des clients (outbox, effacements en attente), et de la relève de la file. */
  sweepMs?: number
  log?: (message: string) => void
}

export type Worker = { id: string; stop: (graceMs?: number) => Promise<void>; idle: () => Promise<void> }

/** Démarre un worker dans ce processus. stop() cesse de prendre des tâches et attend celles en cours. */
export async function startWorker(o: WorkerOptions = {}): Promise<Worker> {
  const id = workerId()
  const log = o.log ?? ((m: string) => console.log(`[worker ${id}] ${m}`))
  const concurrency = o.concurrency ?? Number(process.env.PIM_WORKER_CONCURRENCY ?? 2)
  const running = new Set<Promise<void>>()
  let stopping = false
  let wakeUp: () => void = () => {}

  const process1 = async (job: Job) => {
    const t = await openTenant(job.tenant_code)
    const handler = HANDLERS[job.kind]
    if (job.attempts > job.max_attempts) {
      const message = `abandonné après ${job.max_attempts} tentatives interrompues`
      await handler.abandon(t, job.payload, message)
      await finish(job, message)
      log(`${job.kind} ${job.id} (${job.tenant_code}) : ${message}`)
      return
    }
    // Le bail est renouvelé tant que la tâche tourne ; perdu, un autre worker a pu la reprendre.
    const heartbeat = setInterval(() => {
      renew(job).then((ok) => { if (!ok) log(`${job.kind} ${job.id} : bail perdu`) }, (e: Error) => log(`bail de ${job.id} : ${e.message}`))
    }, (LEASE_SECONDS * 1000) / 3)
    try {
      await handler.run(t, job.payload)
      await finish(job)
      log(`${job.kind} ${job.id} (${job.tenant_code}) terminé${job.attempts > 1 ? ` à la tentative ${job.attempts}` : ''}`)
    } catch (e) {
      // Une erreur du traitement est définitive (filtre invalide, fichier illisible…) : pas de nouvelle tentative.
      // Elle est déjà inscrite sur l'export ou l'import ; on la garde aussi sur la tâche.
      await finish(job, (e as Error).message).catch(() => {})
      log(`${job.kind} ${job.id} (${job.tenant_code}) en échec : ${(e as Error).message}`)
    } finally {
      clearInterval(heartbeat)
    }
  }

  // Boucle principale : prend des tâches tant qu'il y a de la place, sinon attend un réveil (NOTIFY) ou la relève.
  const loop = (async () => {
    while (!stopping) {
      if (running.size < concurrency) {
        const job = await claim(id).catch((e: Error) => { log(`file : ${e.message}`); return null })
        if (job) {
          const p: Promise<void> = process1(job).catch((e: Error) => log(`${job.kind} ${job.id} : ${e.message}`)).finally(() => {
            running.delete(p)
            wakeUp()
          })
          running.add(p)
          continue
        }
      }
      if (stopping) break
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, o.sweepMs ?? 5000)
        wakeUp = () => { clearTimeout(timer); resolve() }
      })
    }
  })()

  const listener = new pg.Client({ ...server, ...app, database: PREFIX })
  listener.on('error', (e) => log(`écoute : ${e.message}`))
  await listener.connect()
  await listen(listener, () => wakeUp())

  // Balayage : écritures faites hors de l'API (CLI, panne), effacements dont la demande s'est perdue.
  const sweep = setInterval(() => {
    sweepTenants().catch((e: Error) => log(`balayage : ${e.message}`))
  }, Math.max(o.sweepMs ?? 10_000, 1000))
  sweep.unref()

  return {
    id,
    /** Attend que la file soit vide pour ce worker (tests). */
    idle: async () => {
      for (;;) {
        await Promise.all(running)
        const [open] = await directoryQuery<{ n: number }>(`SELECT count(*)::int AS n FROM catalog.job WHERE status IN ('queued', 'running')`, [])
        if (!open!.n && !running.size) return
        wakeUp()
        await new Promise((r) => setTimeout(r, 50))
      }
    },
    stop: async (graceMs = 30_000) => {
      stopping = true
      clearInterval(sweep)
      wakeUp()
      await loop
      // Au-delà du délai, on rend la main : les tâches inachevées seront reprises à l'expiration de leur bail.
      await Promise.race([Promise.all(running), new Promise((r) => setTimeout(r, graceMs).unref())])
      await listener.end().catch(() => {})
    }
  }
}

async function sweepTenants(): Promise<void> {
  const tenants = await directoryQuery<{ code: string }>(`SELECT code FROM catalog.tenant WHERE status = 'active'`, [])
  for (const { code } of tenants) {
    const t = await openTenant(code)
    if (await hasPendingIndexing(t)) await scheduleIndexing(t)
    const pending = await withTenant(t, async (c) => (await c.query(`SELECT 1 FROM value_purge WHERE status = 'pending' LIMIT 1`)).rowCount)
    if (pending) await enqueue('purge', code, {}, `purge:${code}`)
  }
}
