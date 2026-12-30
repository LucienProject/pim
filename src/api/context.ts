import { createParamDecorator, SetMetadata, type ExecutionContext } from '@nestjs/common'
import type { Access } from '../access.ts'
import type { Tenant } from '../db.ts'
import { ForbiddenError } from '../errors.ts'

/** Ce que le jeton ouvre : un client, et éventuellement un profil limité à des branches. */
export type Pim = { tenant: Tenant; access: Access | undefined; author: string }

export const Ctx = createParamDecorator((_: unknown, ctx: ExecutionContext): Pim => ctx.switchToHttp().getRequest().pim)

/** Route ouverte sans jeton (santé du service). */
export const PUBLIC = 'pim:public'
export const Public = () => SetMetadata(PUBLIC, true)

/** Modèle de données, arborescence et exports de canal : réservés aux jetons à accès complet. */
export function requireFullAccess(pim: Pim): void {
  if (pim.access && !pim.access.all) throw new ForbiddenError(`réservé à un accès complet (profil « ${pim.access.profile} »)`)
}
