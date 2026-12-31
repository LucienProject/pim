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

const TOKEN = 'pim.token'
export const getToken = () => localStorage.getItem(TOKEN)
export const setToken = (t: string | null) => (t ? localStorage.setItem(TOKEN, t) : localStorage.removeItem(TOKEN))

/** Appelé quand l'API refuse le jeton : l'application revient à l'écran de connexion. */
let onUnauthorized = () => {}
export const whenUnauthorized = (f: () => void) => { onUnauthorized = f }

export const api = createClient<paths>({ baseUrl: '/v1' })
api.use({
  onRequest({ request }) {
    const token = getToken()
    if (token) request.headers.set('Authorization', `Bearer ${token}`)
    return request
  }
})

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
  const token = getToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const response = await fetch(`/v1${path}`, { ...init, headers })
  if (response.status === 401) onUnauthorized()
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new ApiError(response.status, body?.error?.message ?? response.statusText)
  }
  return response
}

/** Télécharge un fichier protégé par le jeton (un simple lien ne transmettrait pas l'en-tête Authorization). */
export async function download(path: string, fileName: string): Promise<void> {
  const blob = await (await raw(path)).blob()
  const url = URL.createObjectURL(blob)
  const a = Object.assign(document.createElement('a'), { href: url, download: fileName })
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
