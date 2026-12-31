import { Body, Controller, Delete, Get, HttpCode, Param, ParseIntPipe, Patch, Post } from '@nestjs/common'
import type { z } from 'zod'
import {
  createApiToken, createProfile, deleteProfile, invite, listMembers, listProfiles, listTokens, patchProfile, removeMember,
  revokeApiToken, revokeInvitation, updateMember
} from '../users.ts'
import { Ctx, requireFullAccess, type Pim } from './context.ts'
import { InvitationCreate, MemberPatch, ProfileCreate, ProfilePatch, TokenCreate } from './schemas.ts'
import { Zod } from './zod.pipe.ts'

/** Membres, invitations, profils d'accès et jetons d'API du client : réservés aux administrateurs. */
@Controller()
export class UsersController {
  @Get('users')
  list(@Ctx() pim: Pim) {
    requireFullAccess(pim)
    return listMembers(pim.tenant)
  }

  @Post('users/invitations')
  invite(@Ctx() pim: Pim, @Body(new Zod(InvitationCreate)) body: z.infer<typeof InvitationCreate>) {
    requireFullAccess(pim)
    return invite(pim.tenant, pim.session?.userId ?? null, body)
  }

  @Delete('users/invitations/:id') @HttpCode(204)
  async revoke(@Ctx() pim: Pim, @Param('id', ParseIntPipe) id: number) {
    requireFullAccess(pim)
    await revokeInvitation(pim.tenant, id)
  }

  @Patch('users/:email')
  update(@Ctx() pim: Pim, @Param('email') email: string, @Body(new Zod(MemberPatch)) body: z.infer<typeof MemberPatch>) {
    requireFullAccess(pim)
    return updateMember(pim.tenant, email, body)
  }

  @Delete('users/:email') @HttpCode(204)
  async remove(@Ctx() pim: Pim, @Param('email') email: string) {
    requireFullAccess(pim)
    await removeMember(pim.tenant, email)
  }

  @Get('profiles')
  profiles(@Ctx() pim: Pim) {
    requireFullAccess(pim)
    return listProfiles(pim.tenant)
  }

  @Post('profiles')
  createProfile(@Ctx() pim: Pim, @Body(new Zod(ProfileCreate)) body: z.infer<typeof ProfileCreate>) {
    requireFullAccess(pim)
    return createProfile(pim.tenant, body)
  }

  @Patch('profiles/:code')
  patchProfile(@Ctx() pim: Pim, @Param('code') code: string, @Body(new Zod(ProfilePatch)) body: z.infer<typeof ProfilePatch>) {
    requireFullAccess(pim)
    return patchProfile(pim.tenant, code, body)
  }

  @Delete('profiles/:code') @HttpCode(204)
  async deleteProfile(@Ctx() pim: Pim, @Param('code') code: string) {
    requireFullAccess(pim)
    await deleteProfile(pim.tenant, code)
  }

  @Get('tokens')
  tokens(@Ctx() pim: Pim) {
    requireFullAccess(pim)
    return listTokens(pim.tenant)
  }

  @Post('tokens')
  async createToken(@Ctx() pim: Pim, @Body(new Zod(TokenCreate)) body: z.infer<typeof TokenCreate>) {
    requireFullAccess(pim)
    return { name: body.name.trim(), token: await createApiToken(pim.tenant, body.name, body.profile ?? null) }
  }

  @Delete('tokens/:name') @HttpCode(204)
  async revokeToken(@Ctx() pim: Pim, @Param('name') name: string) {
    requireFullAccess(pim)
    await revokeApiToken(pim.tenant, name)
  }
}
