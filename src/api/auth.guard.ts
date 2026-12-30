import { Inject, Injectable, UnauthorizedException, type CanActivate, type ExecutionContext } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { loadAccess } from '../access.ts'
import { withTenant } from '../db.ts'
import { openTenant } from '../tenants.ts'
import { resolveToken } from '../tokens.ts'
import { PUBLIC, type Pim } from './context.ts'

/** Authorization: Bearer pim_… -> client et profil d'accès, attachés à la requête. */
@Injectable()
export class AuthGuard implements CanActivate {
  private readonly reflector: Reflector
  constructor(@Inject(Reflector) reflector: Reflector) { this.reflector = reflector }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, [ctx.getHandler(), ctx.getClass()])) return true
    const req = ctx.switchToHttp().getRequest()
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1]
    if (!token) throw new UnauthorizedException('jeton manquant : en-tête Authorization: Bearer <jeton>')
    const owner = await resolveToken(token)
    if (!owner) throw new UnauthorizedException('jeton invalide ou révoqué')
    const tenant = await openTenant(owner.tenant)
    const access = owner.profile === null ? undefined : await withTenant(tenant, (c) => loadAccess(c, owner.profile!))
    req.pim = { tenant, access, author: `api:${owner.name}` } satisfies Pim
    return true
  }
}
