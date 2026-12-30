import { createReadStream } from 'node:fs'
import { access } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Body, Controller, Get, HttpCode, Inject, Injectable, Logger, Param, ParseIntPipe, Post, StreamableFile, type OnApplicationShutdown } from '@nestjs/common'
import type { z } from 'zod'
import { withTenant, type Tenant } from '../db.ts'
import { ConflictError, NotFoundError } from '../errors.ts'
import { exportChannel } from '../exporter.ts'
import { closeTenants } from '../tenants.ts'
import { Ctx, requireFullAccess, type Pim } from './context.ts'
import { ExportStart } from './schemas.ts'
import { Zod } from './zod.pipe.ts'

const EXPORTS_DIR = resolve(process.env.PIM_EXPORTS ?? 'exports')
const fileOf = (t: Tenant, runId: number) => resolve(EXPORTS_DIR, t.code, `${runId}.zip`)

/**
 * Exports lancés en tâche de fond dans le processus de l'API. Prototype : un vrai déploiement les confiera à
 * un worker (pg-boss), pour survivre à un redémarrage. Ferme aussi les connexions à l'arrêt, après les exports.
 */
@Injectable()
export class ExportJobs implements OnApplicationShutdown {
  private readonly running = new Set<Promise<unknown>>()
  private readonly logger = new Logger('exports')

  /** Rend la main dès que l'export est enregistré, avec son numéro. */
  start(t: Tenant, channel: string, o: z.infer<typeof ExportStart>): Promise<number> {
    return new Promise((resolveId, reject) => {
      let started = false
      const job: Promise<unknown> = exportChannel(t, {
        channel, format: o.format, locales: o.locales, attributes: o.attributes,
        out: (id) => fileOf(t, id), onRun: (id) => { started = true; resolveId(id) }
      }).catch((e: Error) => {
        // Avant l'enregistrement : erreur de la requête. Après : l'échec est inscrit sur l'export lui-même.
        if (started) this.logger.warn(`${t.code} : export en échec : ${e.message}`)
        else reject(e)
      }).finally(() => this.running.delete(job))
      this.running.add(job)
    })
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.allSettled(this.running)
    await closeTenants()
  }
}

type RunRow = { id: number; channel: string; status: string; started_at: Date; finished_at: Date | null; report: any }

/** Exports de canal. Ils contiennent tout le canal : réservés à l'accès complet. */
@Controller()
export class ExportsController {
  private readonly jobs: ExportJobs
  constructor(@Inject(ExportJobs) jobs: ExportJobs) { this.jobs = jobs }

  @Post('channels/:channel/exports') @HttpCode(202)
  async start(@Ctx() pim: Pim, @Param('channel') channel: string, @Body(new Zod(ExportStart)) body: z.infer<typeof ExportStart>) {
    requireFullAccess(pim)
    const id = await this.jobs.start(pim.tenant, channel, body)
    return { id, status: 'running', href: `/v1/exports/${id}` }
  }

  @Get('exports/:id')
  async status(@Ctx() pim: Pim, @Param('id', ParseIntPipe) id: number) {
    requireFullAccess(pim)
    const r = await this.run(pim.tenant, id)
    return {
      id: r.id, channel: r.channel, status: r.status, startedAt: r.started_at, finishedAt: r.finished_at,
      report: r.report, file: r.status === 'done' ? `/v1/exports/${id}/file` : null
    }
  }

  @Get('exports/:id/file')
  async file(@Ctx() pim: Pim, @Param('id', ParseIntPipe) id: number) {
    requireFullAccess(pim)
    const r = await this.run(pim.tenant, id)
    if (r.status !== 'done') throw new ConflictError(`export ${id} ${r.status === 'running' ? 'en cours' : 'en échec'}`)
    const path = fileOf(pim.tenant, id)
    // Seules les 3 dernières photos d'un canal sont gardées : le fichier peut avoir été remplacé.
    await access(path).catch(() => { throw new NotFoundError(`fichier de l'export ${id} introuvable`) })
    return new StreamableFile(createReadStream(path), { type: 'application/zip', disposition: `attachment; filename="export-${id}.zip"` })
  }

  private async run(t: Tenant, id: number): Promise<RunRow> {
    const { rows: [r] } = await withTenant(t, (c) => c.query<RunRow>(
      `SELECT r.id, c.code AS channel, r.status, r.started_at, r.finished_at, r.report
       FROM export_run r JOIN channel c ON c.id = r.channel_id WHERE r.id = $1`, [id]))
    if (!r) throw new NotFoundError(`export ${id} introuvable`)
    return r
  }
}
