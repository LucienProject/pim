import { createWriteStream } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Body, Controller, Get, Header, HttpCode, Inject, Param, ParseIntPipe, Patch, Post, Query, StreamableFile } from '@nestjs/common'
import type { z } from 'zod'
import { InvalidError } from '../errors.ts'
import { beginImport, createImport, executeImport, getImport, importErrors, listImports, updateImport } from '../import/runs.ts'
import { csvCell } from '../exporter.ts'
import { Ctx, requireFullAccess, type Pim } from './context.ts'
import { Jobs } from './jobs.ts'
import { ImportPatch, ImportRun, ImportUpload } from './schemas.ts'
import { Zod } from './zod.pipe.ts'

/** Types de contenu acceptés pour déposer un fichier, reçus en flux (voir app.ts). */
export const UPLOAD_TYPES = ['text/csv', 'application/octet-stream', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']

/** Imports de produits ou d'arborescence. Ils écrivent dans tout le catalogue : réservés à l'accès complet. */
@Controller('imports')
export class ImportsController {
  private readonly jobs: Jobs
  constructor(@Inject(Jobs) jobs: Jobs) { this.jobs = jobs }

  /** Corps = le fichier brut. ?kind=products|categories&name=fichier.csv */
  @Post()
  async upload(@Ctx() pim: Pim, @Query(new Zod(ImportUpload)) q: z.infer<typeof ImportUpload>, @Body() body: unknown) {
    requireFullAccess(pim)
    if (!(body instanceof Readable)) throw new InvalidError(`corps attendu : le fichier, avec Content-Type ${UPLOAD_TYPES.join(' ou ')}`)
    const source = join(await mkdtemp(join(tmpdir(), 'pim-upload-')), 'file')
    await pipeline(body, createWriteStream(source))
    return createImport(pim.tenant, { source, fileName: q.name, kind: q.kind })
  }

  @Get()
  list(@Ctx() pim: Pim) {
    requireFullAccess(pim)
    return listImports(pim.tenant)
  }

  @Get(':id')
  get(@Ctx() pim: Pim, @Param('id', ParseIntPipe) id: number) {
    requireFullAccess(pim)
    return getImport(pim.tenant, id)
  }

  @Patch(':id')
  patch(@Ctx() pim: Pim, @Param('id', ParseIntPipe) id: number, @Body(new Zod(ImportPatch)) body: z.infer<typeof ImportPatch>) {
    requireFullAccess(pim)
    return updateImport(pim.tenant, id, body)
  }

  /** Passe l'import en cours tout de suite (409 s'il l'est déjà), puis l'exécute en tâche de fond. */
  @Post(':id/run') @HttpCode(202)
  async run(@Ctx() pim: Pim, @Param('id', ParseIntPipe) id: number, @Body(new Zod(ImportRun)) body: z.infer<typeof ImportRun>) {
    requireFullAccess(pim)
    await beginImport(pim.tenant, id, body.dryRun ?? false)
    this.jobs.track(`${pim.tenant.code} : import ${id}`, executeImport(pim.tenant, id))
    return { id, status: 'running', dryRun: body.dryRun ?? false, href: `/v1/imports/${id}` }
  }

  @Get(':id/errors') @Header('content-type', 'text/csv; charset=utf-8')
  async errors(@Ctx() pim: Pim, @Param('id', ParseIntPipe) id: number) {
    requireFullAccess(pim)
    const errors = importErrors(pim.tenant, id)
    const first = await errors.next() // vérifie que l'import existe avant d'envoyer l'en-tête 200
    async function* lines() {
      yield '\uFEFFline,column,code,message\r\n'
      for (let r = first; !r.done; r = await errors.next()) {
        yield [r.value.line, r.value.column, r.value.code, r.value.message].map(csvCell).join(',') + '\r\n'
      }
    }
    return new StreamableFile(Readable.from(lines()), { disposition: `attachment; filename="import-${id}-erreurs.csv"` })
  }
}
