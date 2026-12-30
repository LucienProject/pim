import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common'
import { closeTenants } from '../tenants.ts'

/**
 * Tâches de fond (exports, imports) exécutées dans le processus de l'API. Prototype : un déploiement réel les
 * confiera à un worker (pg-boss) pour survivre à un redémarrage. À l'arrêt, elles sont attendues, puis les
 * connexions fermées.
 */
@Injectable()
export class Jobs implements OnApplicationShutdown {
  private readonly running = new Set<Promise<unknown>>()
  private readonly logger = new Logger('jobs')

  /** Suit une tâche déjà lancée ; son échec est journalisé (il est aussi inscrit sur l'export ou l'import). */
  track(name: string, job: Promise<unknown>): void {
    const tracked: Promise<unknown> = job
      .catch((e: Error) => this.logger.warn(`${name} : ${e.message}`))
      .finally(() => this.running.delete(tracked))
    this.running.add(tracked)
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.allSettled(this.running)
    await closeTenants()
  }
}
