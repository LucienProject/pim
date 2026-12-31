import { Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import type { Tenant } from '../db.ts'
import { scheduleIndexing } from '../indexer.ts'
import { closeTenants } from '../tenants.ts'
import { startWorker, type Worker } from '../worker.ts'

/**
 * Travail de fond de l'API : seulement l'indexation qui suit ses écritures (quelques dizaines de ms).
 * Exports, imports et effacements de valeurs vont au worker (`node src/cli.ts worker`), par la file.
 * Avec PIM_WORKER=inline, un worker tourne aussi dans ce processus (développement, tests).
 */
@Injectable()
export class Jobs implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly running = new Set<Promise<unknown>>()
  private readonly logger = new Logger('jobs')
  private worker: Worker | undefined

  track(name: string, job: Promise<unknown>): void {
    const tracked: Promise<unknown> = job
      .catch((e: Error) => this.logger.warn(`${name} : ${e.message}`))
      .finally(() => this.running.delete(tracked))
    this.running.add(tracked)
  }

  /** Indexe les écritures en attente du client, en tâche de fond (les appels rapprochés se regroupent). */
  index(t: Tenant): void {
    this.track(`${t.code} : indexation`, scheduleIndexing(t))
  }

  async onApplicationBootstrap(): Promise<void> {
    if (process.env.PIM_WORKER === 'inline') {
      this.worker = await startWorker({ sweepMs: process.env.PIM_SWEEP_MS ? Number(process.env.PIM_SWEEP_MS) : undefined, log: (m) => this.logger.log(m) })
    }
  }

  /** Le worker intégré finit ses tâches en cours (ou les laisse à un autre, au-delà du délai), puis tout se ferme. */
  async onApplicationShutdown(): Promise<void> {
    await this.worker?.stop()
    await Promise.allSettled(this.running)
    await closeTenants()
  }

  /** Attend que le worker intégré ait vidé la file (tests). */
  idle(): Promise<void> { return this.worker?.idle() ?? Promise.resolve() }
}
