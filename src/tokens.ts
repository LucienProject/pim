// Jetons d'API : chacun ouvre un client, avec ou sans profil d'accès.
import { createHash, randomBytes } from 'node:crypto'
import { PREFIX, withAdmin } from './db.ts'
import { NotFoundError } from './errors.ts'
import { ensureCatalog } from './migrations.ts'
import { directoryQuery } from './tenants.ts'

const hash = (token: string) => createHash('sha256').update(token).digest('hex')

/** Crée un jeton et le renvoie en clair. Il n'est plus jamais lisible ensuite. */
export async function createToken(tenant: string, name: string, profile: string | null = null): Promise<string> {
  await ensureCatalog()
  const token = `pim_${randomBytes(32).toString('base64url')}`
  const r = await withAdmin(PREFIX, (c) => c.query(
    `INSERT INTO catalog.api_token (tenant_code, name, token_hash, profile)
     SELECT code, $2, $3, $4 FROM catalog.tenant WHERE code = $1 AND status = 'active'`, [tenant, name, hash(token), profile]))
  if (!r.rowCount) throw new NotFoundError(`client « ${tenant} » introuvable`)
  return token
}

export async function revokeToken(tenant: string, name: string): Promise<number> {
  const r = await withAdmin(PREFIX, (c) => c.query(
    'UPDATE catalog.api_token SET revoked_at = now() WHERE tenant_code = $1 AND name = $2 AND revoked_at IS NULL', [tenant, name]))
  return r.rowCount ?? 0
}

export type TokenOwner = { tenant: string; name: string; profile: string | null }

export async function resolveToken(token: string): Promise<TokenOwner | null> {
  if (!token.startsWith('pim_')) return null
  const [row] = await directoryQuery<{ tenant_code: string; name: string; profile: string | null }>(
    `SELECT t.tenant_code, t.name, t.profile FROM catalog.api_token t JOIN catalog.tenant c ON c.code = t.tenant_code
     WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND c.status = 'active'`, [hash(token)])
  return row ? { tenant: row.tenant_code, name: row.name, profile: row.profile } : null
}
