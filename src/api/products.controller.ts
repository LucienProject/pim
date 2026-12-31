import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common'
import type { z } from 'zod'
import { withTenant } from '../db.ts'
import { resolveFilter } from '../filter.ts'
import { loadModel } from '../model.ts'
import { createProduct, deleteProductByCode, getProduct, patchProduct } from '../products.ts'
import { searchProducts } from '../search.ts'
import { Ctx, type Pim } from './context.ts'
import { ProductCreate, ProductPatch, Search } from './schemas.ts'
import { Zod } from './zod.pipe.ts'

@Controller('products')
export class ProductsController {
  /** Avant :code, sinon « search » serait lu comme un code produit. */
  @Post('search') @HttpCode(200)
  async search(@Ctx() pim: Pim, @Body(new Zod(Search)) body: z.infer<typeof Search>) {
    const model = await withTenant(pim.tenant, loadModel)
    const size = body.size ?? 50
    const r = await searchProducts(pim.tenant, model, {
      filter: body.filter && resolveFilter(model, body.filter), access: pim.access, size,
      after: body.after === undefined ? undefined : Number(body.after)
    })
    // L'index ne garde pas les données : codes et versions sont relus en base, dans l'ordre des résultats.
    const rows = await withTenant(pim.tenant, async (c) => (await c.query<{ id: number; code: string; version: number; category_id: number | null }>(
      'SELECT id, code, version, category_id FROM product WHERE id = ANY($1::bigint[])', [r.ids])).rows)
    const byId = new Map(rows.map((x) => [x.id, x]))
    return {
      total: r.total,
      items: r.ids.flatMap((id) => {
        const p = byId.get(id)
        return p ? [{ code: p.code, version: p.version, category: p.category_id === null ? null : model.categories.get(p.category_id)?.code ?? null }] : []
      }),
      next: r.ids.length === size ? String(r.ids.at(-1)) : null
    }
  }

  @Get(':code')
  get(@Ctx() pim: Pim, @Param('code') code: string) { return getProduct(pim.tenant, code, pim.access) }

  @Post()
  create(@Ctx() pim: Pim, @Body(new Zod(ProductCreate)) body: z.infer<typeof ProductCreate>) {
    return createProduct(pim.tenant, body, pim.author, pim.access)
  }

  @Patch(':code')
  patch(@Ctx() pim: Pim, @Param('code') code: string, @Body(new Zod(ProductPatch)) body: z.infer<typeof ProductPatch>) {
    return patchProduct(pim.tenant, code, body, pim.author, pim.access)
  }

  @Delete(':code') @HttpCode(204)
  async remove(@Ctx() pim: Pim, @Param('code') code: string) { await deleteProductByCode(pim.tenant, code, pim.access, pim.author) }
}
