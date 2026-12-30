import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common'
import type { z } from 'zod'
import { createCategory, deleteCategory, getCategory, listCategories, patchCategory } from '../categories.ts'
import { Ctx, requireFullAccess, type Pim } from './context.ts'
import { CategoryCreate, CategoryPatch } from './schemas.ts'
import { Zod } from './zod.pipe.ts'

/** Arborescence interne. Lecture pour tous les jetons, écriture réservée à l'accès complet. */
@Controller('categories')
export class CategoriesController {
  @Get()
  list(@Ctx() pim: Pim) { return listCategories(pim.tenant) }

  @Get(':code')
  get(@Ctx() pim: Pim, @Param('code') code: string) { return getCategory(pim.tenant, code) }

  @Post()
  create(@Ctx() pim: Pim, @Body(new Zod(CategoryCreate)) body: z.infer<typeof CategoryCreate>) {
    requireFullAccess(pim)
    return createCategory(pim.tenant, body)
  }

  @Patch(':code')
  patch(@Ctx() pim: Pim, @Param('code') code: string, @Body(new Zod(CategoryPatch)) body: z.infer<typeof CategoryPatch>) {
    requireFullAccess(pim)
    return patchCategory(pim.tenant, code, body)
  }

  @Delete(':code') @HttpCode(204)
  async remove(@Ctx() pim: Pim, @Param('code') code: string) {
    requireFullAccess(pim)
    await deleteCategory(pim.tenant, code)
  }
}
