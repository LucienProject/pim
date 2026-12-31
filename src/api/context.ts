import { createParamDecorator, SetMetadata, type ExecutionContext } from '@nestjs/common'
import type { Access } from '../access.ts'
import type { Tenant } from '../db.ts'
import { ForbiddenError } from '../errors.ts'
import type { Role, Session } from '../users.ts'

/**
 * Ce que la requête ouvre : un client, un rôle, et éventuellement un profil limité à des branches.
 * `session` est présent pour un utilisateur connecté (cookie), absent pour un jeton d'API.
 */
export type Pim = { tenant: Tenant; role: Role; access: Access | undefined; author: string; session?: Session; sessionToken?: string }

export const Ctx = createParamDecorator((_: unknown, ctx: ExecutionContext): Pim => ctx.switchToHttp().getRequest().pim)

/** Route ouverte sans authentification (santé, inscription, connexion…). */
export const PUBLIC = 'pim:public'
export const Public = () => SetMetadata(PUBLIC, true)

/** Route d'écriture permise à tout rôle, lecteur compris (déconnexion, mot de passe, changement d'espace). */
export const ANY_ROLE = 'pim:any-role'
export const AnyRole = () => SetMetadata(ANY_ROLE, true)

/** Modèle, utilisateurs, arborescence (écriture), imports et exports : réservés aux administrateurs. */
export function requireFullAccess(pim: Pim): void {
  if (pim.role !== 'admin') throw new ForbiddenError(`réservé aux administrateurs (rôle ${pim.role}${pim.access ? `, profil « ${pim.access.profile} »` : ''})`)
}

/** Route réservée à un utilisateur connecté (pas à un jeton d'API). */
export function requireSession(pim: Pim): Session {
  if (!pim.session || !pim.sessionToken) throw new ForbiddenError('réservé à un utilisateur connecté')
  return pim.session
}
