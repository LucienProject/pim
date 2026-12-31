import { Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common'
import { withTenant } from '../db.ts'
import { runPurges } from '../purge.ts'
import { closeTenants, directoryQuery, openTenant } from '../tenants.ts'

/**
 * Tâches de fond (exports, imports) exécutées dans le processus de l'API. Prototype : un déploiement réel les
 * confiera à un worker (pg-boss) pour survivre à un redémarrage. À l'arrêt, elles sont attendues, puis les
 * connexions fermées.
 */
@Injectable()
export class Jobs implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly running = new Set<Promise<unknown>>()
  private readonly logger = new Logger('jobs')

  /** Suit une tâche déjà lancée ; son échec est journalisé (il est aussi inscrit sur l'export ou l'import). */
  track(name: string, job: Promise<unknown>): void {
    const tracked: Promise<unknown> = job
      .catch((e: Error) => this.logger.warn(`${name} : ${e.message}`))
      .finally(() => this.running.delete(tracked))
    this.running.add(tracked)
  }

  /** Reprend les effacements de valeurs interrompus par un arrêt, sans retarder le démarrage. */
  onApplicationBootstrap(): void {
    this.track('reprise des effacements', (async () => {
      const tenants = await directoryQuery<{ code: string }>(`SELECT code FROM catalog.tenant WHERE status = 'active'`, [])
      for (const { code } of tenants) {
        try {
          const t = await openTenant(code)
          const pending = await withTenant(t, async (c) => (await c.query(`SELECT 1 FROM value_purge WHERE status = 'pending' LIMIT 1`)).rowCount)
          if (pending) this.track(`${code} : effacement de valeurs`, runPurges(t))
        } catch (e) {
          this.logger.warn(`${code} : reprise des effacements impossible : ${(e as Error).message}`)
        }
      }
    })())
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.allSettled(this.running)
    await closeTenants()
  }
}
