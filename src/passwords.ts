// Mots de passe : scrypt (intégré à Node), sel aléatoire, paramètres gardés dans l'empreinte pour pouvoir
// les durcir plus tard sans invalider les comptes existants.
import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto'
import { InvalidError } from './errors.ts'

const PARAMS = { N: 2 ** 15, r: 8, p: 1 }
const KEY = 32

function derive(password: string, salt: Buffer, o: { N: number; r: number; p: number }): Promise<Buffer> {
  const options: ScryptOptions = { ...o, maxmem: 256 * o.N * o.r }
  return new Promise((resolve, reject) => scrypt(password.normalize('NFKC'), salt, KEY, options, (e, key) => (e ? reject(e) : resolve(key))))
}

export function checkPasswordRules(password: string): void {
  if (password.length < 10) throw new InvalidError('mot de passe trop court : 10 caractères au moins')
  if (password.length > 200) throw new InvalidError('mot de passe trop long : 200 caractères au plus')
}

/** « scrypt$N$r$p$sel$clé », en base64url. */
export async function hashPassword(password: string): Promise<string> {
  checkPasswordRules(password)
  const salt = randomBytes(16)
  const key = await derive(password, salt, PARAMS)
  return ['scrypt', PARAMS.N, PARAMS.r, PARAMS.p, salt.toString('base64url'), key.toString('base64url')].join('$')
}

/** Empreinte de référence : un email inconnu coûte le même temps qu'un mot de passe faux. */
const DUMMY = hashPassword('pas-un-vrai-mot-de-passe')

export async function verifyPassword(password: string, stored: string | null): Promise<boolean> {
  const [kind, N, r, p, salt, key] = (stored ?? (await DUMMY)).split('$')
  if (kind !== 'scrypt' || !salt || !key) return false
  const expected = Buffer.from(key, 'base64url')
  const actual = await derive(password, Buffer.from(salt, 'base64url'), { N: Number(N), r: Number(r), p: Number(p) })
  return stored !== null && actual.length === expected.length && timingSafeEqual(actual, expected)
}
