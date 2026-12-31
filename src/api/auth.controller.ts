import { Body, Controller, Get, HttpCode, Param, Post, Req, Res } from '@nestjs/common'
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { z } from 'zod'
import { UnauthorizedError } from '../errors.ts'
import {
  acceptInvitation, changePassword, confirmPasswordReset, getInvitation, login, logout, me, requestPasswordReset, resolveSession,
  signup, switchTenant
} from '../users.ts'
import { cookieOf, SESSION_COOKIE } from './auth.guard.ts'
import { AnyRole, Ctx, Public, requireSession, type Pim } from './context.ts'
import { AcceptInvitation, Login, PasswordChange, PasswordReset, PasswordResetConfirm, Signup, SwitchTenant } from './schemas.ts'
import { Zod } from './zod.pipe.ts'

const MAX_AGE = 14 * 86_400
// Secure dès que l'interface est servie en HTTPS (production) ; désactivable pour le développement local en HTTP.
const SECURE = process.env.PIM_SECURE_COOKIE === '1' || (process.env.PIM_APP_URL ?? '').startsWith('https://')

function setSession(reply: FastifyReply, token: string | null) {
  const value = token === null ? `${SESSION_COOKIE}=; Max-Age=0` : `${SESSION_COOKIE}=${token}; Max-Age=${MAX_AGE}`
  reply.header('set-cookie', `${value}; Path=/; HttpOnly; SameSite=Lax${SECURE ? '; Secure' : ''}`)
}

/** Ouvre la session dans le navigateur et décrit l'utilisateur connecté. */
async function opened(reply: FastifyReply, token: string) {
  const s = await resolveSession(token)
  if (!s) throw new UnauthorizedError('session introuvable')
  setSession(reply, token)
  return me(s.tenant, s.role, s.profile, s.userId, { email: s.email, name: s.name })
}

/** Inscription, connexion, session et mot de passe des utilisateurs du navigateur. */
@Controller('auth')
export class AuthController {
  @Public() @Post('signup')
  async signup(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply, @Body(new Zod(Signup)) body: z.infer<typeof Signup>) {
    reply.status(201)
    return opened(reply, (await signup(body, req.ip)).token)
  }

  @Public() @Post('login') @HttpCode(200)
  async login(@Res({ passthrough: true }) reply: FastifyReply, @Body(new Zod(Login)) body: z.infer<typeof Login>) {
    return opened(reply, (await login(body)).token)
  }

  /** Sans session valide, ne fait qu'effacer le cookie. */
  @Public() @Post('logout') @HttpCode(204)
  async logout(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const token = cookieOf(req.headers.cookie, SESSION_COOKIE)
    if (token) await logout(token)
    setSession(reply, null)
  }

  @Get('me')
  me(@Ctx() pim: Pim) {
    const s = pim.session
    return me(pim.tenant.code, pim.role, pim.access?.profile ?? null, s?.userId, s && { email: s.email, name: s.name })
  }

  @AnyRole() @Post('switch') @HttpCode(200)
  async switch(@Ctx() pim: Pim, @Res({ passthrough: true }) reply: FastifyReply, @Body(new Zod(SwitchTenant)) body: z.infer<typeof SwitchTenant>) {
    return opened(reply, await switchTenant(requireSession(pim), pim.sessionToken!, body.tenant))
  }

  @AnyRole() @Post('password') @HttpCode(204)
  async password(@Ctx() pim: Pim, @Body(new Zod(PasswordChange)) body: z.infer<typeof PasswordChange>) {
    await changePassword(requireSession(pim), body.current, body.password)
  }

  /** Même réponse que le compte existe ou non. */
  @Public() @Post('password-reset') @HttpCode(202)
  async reset(@Req() req: FastifyRequest, @Body(new Zod(PasswordReset)) body: z.infer<typeof PasswordReset>) {
    await requestPasswordReset(body.email, req.ip)
    return { status: 'sent' as const }
  }

  @Public() @Post('password-reset/confirm') @HttpCode(204)
  async confirm(@Body(new Zod(PasswordResetConfirm)) body: z.infer<typeof PasswordResetConfirm>) {
    await confirmPasswordReset(body.token, body.password)
  }

  @Public() @Get('invitations/:token')
  invitation(@Param('token') token: string) { return getInvitation(token) }

  @Public() @Post('invitations/:token/accept') @HttpCode(200)
  async accept(@Param('token') token: string, @Res({ passthrough: true }) reply: FastifyReply, @Body(new Zod(AcceptInvitation)) body: z.infer<typeof AcceptInvitation>) {
    return opened(reply, (await acceptInvitation(token, body)).token)
  }
}
