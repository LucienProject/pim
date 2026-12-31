import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common'
import type { z } from 'zod'
import {
  createAttribute, createDocumentType, createLocale, deleteAttribute, deleteDocumentType, deleteLocale, getAttribute,
  getDocumentType, listAttributes, listChannels, listDocumentTypes, listLocales, patchAttribute, patchDocumentType, patchLocale
} from '../datamodel.ts'
import type { Tenant } from '../db.ts'
import { drainOutbox } from '../indexer.ts'
import { listPurges, runPurges } from '../purge.ts'
import { Ctx, Public, requireFullAccess, type Pim } from './context.ts'
import { Jobs } from './jobs.ts'
import { openApiDocument } from './openapi.ts'
import {
  AttributeCreate, AttributePatch, DocumentTypeCreate, DocumentTypePatch, LocaleCreate, LocalePatch, Page
} from './schemas.ts'
import { Zod } from './zod.pipe.ts'

/** Modèle de données. Lecture pour tous les jetons, écriture réservée à l'accès complet. */
@Controller()
export class ModelController {
  private readonly jobs: Jobs
  constructor(@Inject(Jobs) jobs: Jobs) { this.jobs = jobs }

  @Public() @Get('health')
  health() { return { status: 'ok' } }

  @Public() @Get('openapi.json')
  openapi() { return openApiDocument() }

  // ---- Langues ----

  @Get('locales')
  locales(@Ctx() pim: Pim) { return listLocales(pim.tenant) }

  @Post('locales')
  createLocale(@Ctx() pim: Pim, @Body(new Zod(LocaleCreate)) body: z.infer<typeof LocaleCreate>) {
    requireFullAccess(pim)
    return createLocale(pim.tenant, body)
  }

  @Patch('locales/:code')
  patchLocale(@Ctx() pim: Pim, @Param('code') code: string, @Body(new Zod(LocalePatch)) body: z.infer<typeof LocalePatch>) {
    requireFullAccess(pim)
    return patchLocale(pim.tenant, code, body)
  }

  @Delete('locales/:code') @HttpCode(204)
  async deleteLocale(@Ctx() pim: Pim, @Param('code') code: string) {
    requireFullAccess(pim)
    await deleteLocale(pim.tenant, code)
    this.purge(pim.tenant)
  }

  // ---- Types de document ----

  @Get('document-types')
  types(@Ctx() pim: Pim) { return listDocumentTypes(pim.tenant) }

  @Post('document-types')
  createType(@Ctx() pim: Pim, @Body(new Zod(DocumentTypeCreate)) body: z.infer<typeof DocumentTypeCreate>) {
    requireFullAccess(pim)
    return createDocumentType(pim.tenant, body)
  }

  @Get('document-types/:code')
  type(@Ctx() pim: Pim, @Param('code') code: string) { return getDocumentType(pim.tenant, code) }

  @Patch('document-types/:code')
  async patchType(@Ctx() pim: Pim, @Param('code') code: string, @Body(new Zod(DocumentTypePatch)) body: z.infer<typeof DocumentTypePatch>) {
    requireFullAccess(pim)
    const type = await patchDocumentType(pim.tenant, code, body)
    if (body.attributes) this.purge(pim.tenant)
    return type
  }

  @Delete('document-types/:code') @HttpCode(204)
  async deleteType(@Ctx() pim: Pim, @Param('code') code: string) {
    requireFullAccess(pim)
    await deleteDocumentType(pim.tenant, code)
  }

  // ---- Attributs ----

  @Get('attributes')
  attributes(@Ctx() pim: Pim, @Query(new Zod(Page)) q: { after?: string; limit?: number }) {
    return listAttributes(pim.tenant, Number(q.after ?? 0), q.limit)
  }

  @Post('attributes')
  createAttribute(@Ctx() pim: Pim, @Body(new Zod(AttributeCreate)) body: z.infer<typeof AttributeCreate>) {
    requireFullAccess(pim)
    return createAttribute(pim.tenant, body)
  }

  @Get('attributes/:code')
  attribute(@Ctx() pim: Pim, @Param('code') code: string) { return getAttribute(pim.tenant, code) }

  @Patch('attributes/:code')
  async patchAttribute(@Ctx() pim: Pim, @Param('code') code: string, @Body(new Zod(AttributePatch)) body: z.infer<typeof AttributePatch>) {
    requireFullAccess(pim)
    const { attribute, reindexed } = await patchAttribute(pim.tenant, code, body)
    if (reindexed) this.jobs.track(`${pim.tenant.code} : indexation`, drainOutbox(pim.tenant, Number.MAX_SAFE_INTEGER, 10 * 60_000))
    return attribute
  }

  @Delete('attributes/:code') @HttpCode(204)
  async deleteAttribute(@Ctx() pim: Pim, @Param('code') code: string) {
    requireFullAccess(pim)
    await deleteAttribute(pim.tenant, code)
    this.purge(pim.tenant)
  }

  @Get('purges')
  purges(@Ctx() pim: Pim) {
    requireFullAccess(pim)
    return listPurges(pim.tenant)
  }

  @Get('channels')
  channels(@Ctx() pim: Pim) { return listChannels(pim.tenant) }

  private purge(t: Tenant) {
    this.jobs.track(`${t.code} : effacement de valeurs`, runPurges(t))
  }
}
