import { Controller, Get, Param, Query } from '@nestjs/common'
import { getDocumentType, listAttributes, listDocumentTypes, listLocales } from '../datamodel.ts'
import { Ctx, Public, type Pim } from './context.ts'
import { Page } from './schemas.ts'
import { Zod } from './zod.pipe.ts'

@Controller()
export class ModelController {
  @Public() @Get('health')
  health() { return { status: 'ok' } }

  @Get('locales')
  locales(@Ctx() pim: Pim) { return listLocales(pim.tenant) }

  @Get('document-types')
  types(@Ctx() pim: Pim) { return listDocumentTypes(pim.tenant) }

  @Get('document-types/:code')
  type(@Ctx() pim: Pim, @Param('code') code: string) { return getDocumentType(pim.tenant, code) }

  @Get('attributes')
  attributes(@Ctx() pim: Pim, @Query(new Zod(Page)) q: { after?: string; limit?: number }) {
    return listAttributes(pim.tenant, Number(q.after ?? 0), q.limit)
  }
}
