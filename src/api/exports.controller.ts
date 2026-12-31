import { createReadStream } from 'node:fs'
import { access } from 'node:fs/promises'
import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, StreamableFile } from '@nestjs/common'
import type { z } from 'zod'
import { withTenant, type Tenant } from '../db.ts'
import { ConflictError, NotFoundError } from '../errors.ts'
import { createExportRun, exportFile } from '../exporter.ts'
import { enqueue } from '../queue.ts'
import { Ctx, requireFullAccess, type Pim } from './context.ts'
import { ExportStart } from './schemas.ts'
import { Zod } from './zod.pipe.ts'

const view = (r: RunRow) => ({
  id: r.id, channel: r.channel, status: r.status, startedAt: r.started_at, finishedAt: r.finished_at,
  report: r.report, file: r.status === 'done' ? `/v1/exports/${r.id}/file` : null
})

type RunRow = { id: number; channel: string; status: string; started_at: Date; finished_at: Date | null; report: any }

/** Exports de canal. Ils contiennent tout le canal : réservés à l'accès complet. */
@Controller()
export class ExportsController {
  /** Enregistre l'export (404 si le canal n'existe pas) et le confie au worker ; rend la main aussitôt. */
  @Post('channels/:channel/exports') @HttpCode(202)
  async start(@Ctx() pim: Pim, @Param('channel') channel: string, @Body(new Zod(ExportStart)) body: z.infer<typeof ExportStart>) {
    requireFullAccess(pim)
    const id = await createExportRun(pim.tenant, channel)
    await enqueue('export', pim.tenant.code, { runId: id, format: body.format, locales: body.locales, attributes: body.attributes })
    return { id, status: 'queued', href: `/v1/exports/${id}` }
  }

  @Get('exports')
  async list(@Ctx() pim: Pim) {
    requireFullAccess(pim)
    const { rows } = await withTenant(pim.tenant, (c) => c.query<RunRow>(
      `SELECT r.id, c.code AS channel, r.status, r.started_at, r.finished_at, r.report
       FROM export_run r JOIN channel c ON c.id = r.channel_id ORDER BY r.id DESC LIMIT 50`))
    return rows.map(view)
  }

  @Get('exports/:id')
  async status(@Ctx() pim: Pim, @Param('id', ParseIntPipe) id: number) {
    requireFullAccess(pim)
    return view(await this.run(pim.tenant, id))
  }

  @Get('exports/:id/file')
  async file(@Ctx() pim: Pim, @Param('id', ParseIntPipe) id: number) {
    requireFullAccess(pim)
    const r = await this.run(pim.tenant, id)
    if (r.status !== 'done') throw new ConflictError(`export ${id} ${r.status === 'failed' ? 'en échec' : 'en cours'}`)
    const path = exportFile(pim.tenant, id)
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
