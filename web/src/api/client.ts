// Client typé de l'API, généré depuis sa description OpenAPI (npm run openapi à la racine).
import createClient from 'openapi-fetch'
import type { components, paths } from './schema'

export type Schemas = components['schemas']
export type Product = Schemas['Product']
export type Category = Schemas['Category']
export type Attribute = Schemas['Attribute']
export type Value = Schemas['Value']
export type Import = Schemas['Import']
export type Export = Schemas['Export']
export type Filter = Schemas['Filter']
export type ImportTarget = Schemas['ImportTarget']
export type Me = Schemas['Me']
export type Role = Me['role']

/**
 * La session vit dans un cookie HttpOnly posé par l'API (même origine) : le navigateur l'envoie seul, et le
 * code de la page ne peut pas le lire. Les écritures portent l'en-tête anti-CSRF que l'API exige.
 */
const CSRF = { 'x-pim-csrf': '1' }

/** Appelé quand l'API répond 401 (session expirée) : l'application revient à l'écran de connexion. */
let onUnauthorized = () => {}
export const whenUnauthorized = (f: () => void) => { onUnauthorized = f }

export const api = createClient<paths>({ baseUrl: '/v1', headers: CSRF })

export class ApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

/** Résultat d'un appel, ou ApiError avec le message de l'API ({ error: { status, message } }). */
export async function unwrap<T>(call: Promise<{ data?: T; error?: unknown; response: Response }>): Promise<T> {
  const { data, error, response } = await call
  if (response.status === 401) onUnauthorized()
  if (!response.ok) throw new ApiError(response.status, (error as { error?: { message?: string } })?.error?.message ?? response.statusText)
  return data as T
}

/** Appel hors client typé (envoi ou téléchargement de fichier). */
export async function raw(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('x-pim-csrf', '1')
  const response = await fetch(`/v1${path}`, { ...init, headers })
  if (response.status === 401) onUnauthorized()
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new ApiError(response.status, body?.error?.message ?? response.statusText)
  }
  return response
}

/** Télécharge un fichier protégé, et le propose sous un nom lisible. */
export async function download(path: string, fileName: string): Promise<void> {
  const blob = await (await raw(path)).blob()
  const url = URL.createObjectURL(blob)
  const a = Object.assign(document.createElement('a'), { href: url, download: fileName })
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
