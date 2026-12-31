import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { loadAccess } from '../access.ts'
import { withTenant } from '../db.ts'
import { ForbiddenError, UnauthorizedError } from '../errors.ts'
import { openTenant } from '../tenants.ts'
import { resolveToken } from '../tokens.ts'
import { resolveSession } from '../users.ts'
import { ANY_ROLE, PUBLIC, type Pim } from './context.ts'

export const SESSION_COOKIE = 'pim_session'
/** En-tête exigé sur les écritures faites avec le cookie de session : un autre site ne peut pas le poser (CSRF). */
export const CSRF_HEADER = 'x-pim-csrf'

export function cookieOf(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === name) return decodeURIComponent(v.join('='))
  }
  return undefined
}

const READ = new Set(['GET', 'HEAD'])

/**
 * Deux façons d'entrer : `Authorization: Bearer pim_…` (jeton d'API, intégrations) ou le cookie de session
 * (navigateur). Le client, le rôle et le profil d'accès sont attachés à la requête.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  private readonly reflector: Reflector
  constructor(@Inject(Reflector) reflector: Reflector) { this.reflector = reflector }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const flag = (key: string) => this.reflector.getAllAndOverride<boolean>(key, [ctx.getHandler(), ctx.getClass()])
    if (flag(PUBLIC)) return true
    const req = ctx.switchToHttp().getRequest()
    const pim = await this.identify(req)
    if (pim.role === 'reader' && !READ.has(req.method) && !flag(ANY_ROLE)) throw new ForbiddenError('lecture seule : rôle lecteur')
    req.pim = pim
    return true
  }

  private async identify(req: any): Promise<Pim> {
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1]
    if (bearer) {
      const owner = await resolveToken(bearer)
      if (!owner) throw new UnauthorizedError('jeton invalide ou révoqué')
      const tenant = await openTenant(owner.tenant)
      const access = owner.profile === null ? undefined : await withTenant(tenant, (c) => loadAccess(c, owner.profile!))
      // Un jeton sans profil administre le client ; avec un profil, il édite les fiches de ses branches.
      return { tenant, role: owner.profile === null ? 'admin' : 'editor', access, author: `api:${owner.name}` }
    }
    const cookie = cookieOf(req.headers.cookie, SESSION_COOKIE)
    if (!cookie) throw new UnauthorizedError('connexion requise : session ou en-tête Authorization: Bearer <jeton>')
    const session = await resolveSession(cookie)
    if (!session) throw new UnauthorizedError('session expirée : reconnectez-vous')
    if (!READ.has(req.method) && req.headers[CSRF_HEADER] !== '1') throw new ForbiddenError(`en-tête ${CSRF_HEADER} manquant`)
    const tenant = await openTenant(session.tenant)
    const access = session.profile === null ? undefined : await withTenant(tenant, (c) => loadAccess(c, session.profile!))
    return { tenant, role: session.role, access, author: session.email, session, sessionToken: cookie }
  }
}
