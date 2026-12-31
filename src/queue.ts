// File de tâches de fond, dans l'annuaire (catalog.job). L'API y dépose les exports, imports et effacements ;
// le worker les prend avec FOR UPDATE SKIP LOCKED, sous un bail qu'il renouvelle tant qu'il travaille.
// Garantie : au moins une exécution. Une tâche interrompue (arrêt, panne) est reprise après expiration de
// son bail ; les traitements sont donc écrits pour pouvoir être rejoués.
import { hostname } from 'node:os'
import { randomBytes } from 'node:crypto'
import type pg from 'pg'
import { directoryQuery } from './tenants.ts'

export type JobKind = 'export' | 'import' | 'purge' | 'media'
export type Job = {
  id: number; kind: JobKind; tenant_code: string; payload: Record<string, unknown>
  attempts: number; max_attempts: number; locked_by: string
}

/** Canal NOTIFY : réveille les workers dès qu'une tâche arrive, sans attendre leur prochain passage. */
export const CHANNEL = 'pim_jobs'
/** Durée d'un bail ; le worker le renouvelle au tiers de cette durée. */
export const LEASE_SECONDS = Number(process.env.PIM_JOB_LEASE_SECONDS ?? 60)

export const workerId = () => `${hostname()}:${process.pid}:${randomBytes(3).toString('hex')}`

/**
 * Dépose une tâche. Avec `dedupe`, une demande identique déjà en attente suffit : rien n'est ajouté.
 * Rend l'identifiant de la tâche, ou null si elle a été fondue dans une autre.
 */
export async function enqueue(kind: JobKind, tenant: string, payload: object = {}, dedupe?: string): Promise<number | null> {
  const [row] = await directoryQuery<{ id: number }>(
    `INSERT INTO catalog.job (kind, tenant_code, payload, dedupe_key) VALUES ($1, $2, $3, $4)
     ON CONFLICT (dedupe_key) WHERE status = 'queued' DO NOTHING RETURNING id`, [kind, tenant, payload, dedupe ?? null])
  await directoryQuery(`SELECT pg_notify($1, $2)`, [CHANNEL, kind])
  return row ? Number(row.id) : null
}

/**
 * Prend la plus ancienne tâche prête : en attente, ou en cours dont le bail a expiré (worker disparu).
 * Un client ne fait tourner qu'une tâche de chaque sorte à la fois : un gros import n'en bloque pas d'autres,
 * et dix exports d'un même client ne monopolisent pas les workers.
 */
export async function claim(worker: string): Promise<Job | null> {
  const [job] = await directoryQuery<Job>(
    `UPDATE catalog.job SET status = 'running', attempts = attempts + 1, locked_by = $1,
            locked_until = now() + make_interval(secs => $2), started_at = coalesce(started_at, now())
     WHERE id = (
       SELECT j.id FROM catalog.job j
       WHERE (j.status = 'queued' OR (j.status = 'running' AND j.locked_until < now()))
         AND NOT EXISTS (SELECT 1 FROM catalog.job r WHERE r.tenant_code = j.tenant_code AND r.kind = j.kind
                         AND r.status = 'running' AND r.locked_until >= now() AND r.id <> j.id)
       ORDER BY j.id FOR UPDATE SKIP LOCKED LIMIT 1)
     RETURNING id, kind, tenant_code, payload, attempts, max_attempts, locked_by`, [worker, LEASE_SECONDS])
  return job ? { ...job, id: Number(job.id) } : null
}

/** Renouvelle le bail ; false si la tâche a été reprise par un autre (bail expiré entre-temps). */
export async function renew(job: Job): Promise<boolean> {
  const rows = await directoryQuery(
    `UPDATE catalog.job SET locked_until = now() + make_interval(secs => $3) WHERE id = $1 AND locked_by = $2 AND status = 'running' RETURNING id`,
    [job.id, job.locked_by, LEASE_SECONDS])
  return rows.length > 0
}

export async function finish(job: Job, error?: string): Promise<void> {
  await directoryQuery(
    `UPDATE catalog.job SET status = $3, error = $4, finished_at = now(), locked_until = NULL WHERE id = $1 AND locked_by = $2`,
    [job.id, job.locked_by, error === undefined ? 'done' : 'failed', error ?? null])
}

/** Écoute les dépôts de tâches sur une connexion dédiée. */
export async function listen(client: pg.Client, wake: () => void): Promise<void> {
  client.on('notification', (n) => { if (n.channel === CHANNEL) wake() })
  await client.query(`LISTEN ${CHANNEL}`)
}

export type JobView = { id: number; kind: JobKind; status: string; attempts: number; error: string | null; createdAt: Date; finishedAt: Date | null }

/** Tâches récentes d'un client (suivi, tests). */
export async function recentJobs(tenant: string, limit = 50): Promise<JobView[]> {
  return directoryQuery<JobView>(
    `SELECT id::int, kind, status, attempts, error, created_at AS "createdAt", finished_at AS "finishedAt"
     FROM catalog.job WHERE tenant_code = $1 ORDER BY id DESC LIMIT $2`, [tenant, limit])
}
