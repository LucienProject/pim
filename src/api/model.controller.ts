import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, StreamableFile } from '@nestjs/common'
import type { z } from 'zod'
import {
  createAttribute, createDocumentType, createLocale, createOption, deleteAttribute, deleteDocumentType, deleteLocale, deleteOption,
  getAttribute, getDocumentType, listAttributes, listChannels, listDocumentTypes, listLocales, listOptions, patchAttribute,
  patchDocumentType, patchLocale, patchOption
} from '../datamodel.ts'
import type { Tenant } from '../db.ts'
import { openOptionExport } from '../options-export.ts'
import { listPurges } from '../purge.ts'
import { enqueue } from '../queue.ts'
import { Ctx, Public, requireFullAccess, type Pim } from './context.ts'
import { openApiDocument } from './openapi.ts'
import {
  AttributeCreate, AttributePatch, DocumentTypeCreate, DocumentTypePatch, LocaleCreate, LocalePatch, OptionCreate, OptionExport, OptionPatch, Page
} from './schemas.ts'
import { Zod } from './zod.pipe.ts'

/** Modèle de données. Lecture pour tous les jetons, écriture réservée à l'accès complet. */
@Controller()
export class ModelController {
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
    await purge(pim.tenant)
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
    if (body.attributes) await purge(pim.tenant)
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
    // Produits à réindexer si l'attribut devient (ou cesse d'être) filtrable : l'indexation suit la réponse.
    return (await patchAttribute(pim.tenant, code, body)).attribute
  }

  @Delete('attributes/:code') @HttpCode(204)
  async deleteAttribute(@Ctx() pim: Pim, @Param('code') code: string) {
    requireFullAccess(pim)
    await deleteAttribute(pim.tenant, code)
    await purge(pim.tenant)
  }

  // ---- Valeurs d'une liste ----

  /** Toutes les listes (ou certaines), au format de leur import : CSV ou Excel. */
  @Get('value-lists/export')
  async exportOptions(@Ctx() pim: Pim, @Query(new Zod(OptionExport)) q: z.infer<typeof OptionExport>) {
    const stream = await openOptionExport(pim.tenant, q)
    return q.format === 'xlsx'
      ? new StreamableFile(stream, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', disposition: 'attachment; filename="listes-de-valeurs.xlsx"' })
      : new StreamableFile(stream, { type: 'text/csv; charset=utf-8', disposition: 'attachment; filename="listes-de-valeurs.csv"' })
  }

  @Get('attributes/:code/options')
  options(@Ctx() pim: Pim, @Param('code') code: string) { return listOptions(pim.tenant, code) }

  @Post('attributes/:code/options')
  createOption(@Ctx() pim: Pim, @Param('code') code: string, @Body(new Zod(OptionCreate)) body: z.infer<typeof OptionCreate>) {
    requireFullAccess(pim)
    return createOption(pim.tenant, code, body)
  }

  @Patch('attributes/:code/options/:option')
  patchOption(@Ctx() pim: Pim, @Param('code') code: string, @Param('option') option: string, @Body(new Zod(OptionPatch)) body: z.infer<typeof OptionPatch>) {
    requireFullAccess(pim)
    return patchOption(pim.tenant, code, option, body)
  }

  @Delete('attributes/:code/options/:option') @HttpCode(204)
  async deleteOption(@Ctx() pim: Pim, @Param('code') code: string, @Param('option') option: string) {
    requireFullAccess(pim)
    await deleteOption(pim.tenant, code, option)
    await purge(pim.tenant)
  }

  @Get('purges')
  purges(@Ctx() pim: Pim) {
    requireFullAccess(pim)
    return listPurges(pim.tenant)
  }

  @Get('channels')
  channels(@Ctx() pim: Pim) { return listChannels(pim.tenant) }
}

/** Effacements de valeurs : confiés au worker, une seule demande en attente par client. */
const purge = (t: Tenant) => enqueue('purge', t.code, {}, `purge:${t.code}`)
