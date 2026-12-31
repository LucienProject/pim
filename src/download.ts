// Téléchargement d'un fichier depuis une URL (import des médias), comme l'ancien PIM le faisait pour chaque ligne.
// Une URL vient d'un fichier déposé par un utilisateur : seules http et https sont admises, et les adresses du
// réseau interne (boucle locale, réseaux privés, métadonnées des hébergeurs) sont refusées, redirections comprises,
// pour que l'import ne serve pas à interroger le réseau du serveur. PIM_IMPORT_PRIVATE_URLS=1 les autorise (essais).
import { createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { InvalidError } from './errors.ts'

export const MAX_DOWNLOAD = 2 * 1024 ** 3
const TIMEOUT_MS = 5 * 60_000
const MAX_REDIRECTS = 5

export type Downloaded = { path: string; fileName: string; cleanup: () => Promise<void> }

/** Télécharge l'URL dans un fichier temporaire ; rend son chemin et le nom de fichier tiré de l'URL finale. */
export async function download(raw: string, o: { maxBytes?: number; timeoutMs?: number } = {}): Promise<Downloaded> {
  let url = parse(raw)
  const signal = AbortSignal.timeout(o.timeoutMs ?? TIMEOUT_MS)
  let response: Response | undefined
  for (let hop = 0; ; hop++) {
    await assertPublic(url)
    response = await fetch(url, { redirect: 'manual', signal }).catch((e: Error) => {
      throw new InvalidError(`téléchargement impossible : ${(e.cause as Error | undefined)?.message ?? e.message}`)
    })
    if (response.status < 300 || response.status >= 400) break
    const next = response.headers.get('location')
    if (!next || hop >= MAX_REDIRECTS) throw new InvalidError(`téléchargement impossible : trop de redirections`)
    url = parse(new URL(next, url).href)
  }
  if (!response.ok || !response.body) throw new InvalidError(`téléchargement impossible : réponse HTTP ${response.status}`)
  const max = o.maxBytes ?? MAX_DOWNLOAD
  if (Number(response.headers.get('content-length') ?? 0) > max) throw new InvalidError(`fichier trop gros (${max} octets au plus)`)
  const dir = await mkdtemp(join(tmpdir(), 'pim-download-'))
  const path = join(dir, 'file')
  let seen = 0
  const limit = new Transform({
    transform(chunk: Buffer, _enc, done) {
      seen += chunk.length
      done(seen > max ? new InvalidError(`fichier trop gros (${max} octets au plus)`) : null, chunk)
    }
  })
  try {
    await pipeline(Readable.fromWeb(response.body as never), limit, createWriteStream(path))
  } catch (e) {
    await rm(dir, { recursive: true, force: true })
    throw e instanceof InvalidError ? e : new InvalidError(`téléchargement interrompu : ${(e as Error).message}`)
  }
  const last = decodeURIComponent(url.pathname.split('/').filter(Boolean).at(-1) ?? '')
  return { path, fileName: last || url.hostname, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

function parse(raw: string): URL {
  let url: URL
  try { url = new URL(raw.trim()) } catch { throw new InvalidError(`URL « ${raw} » invalide`) }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new InvalidError(`URL « ${raw} » : http ou https attendu`)
  if (url.username || url.password) throw new InvalidError(`URL « ${raw} » : identifiants refusés dans l'URL`)
  return url
}

/** Refuse une adresse interne (le nom est résolu : toutes ses adresses doivent être publiques). */
async function assertPublic(url: URL) {
  if (process.env.PIM_IMPORT_PRIVATE_URLS === '1') return
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => {
    throw new InvalidError(`téléchargement impossible : hôte « ${host} » introuvable`)
  })).map((a) => a.address)
  const internal = addresses.find(isInternal)
  if (internal) throw new InvalidError(`URL « ${url.href} » refusée : adresse interne (${internal})`)
}

function isInternal(ip: string): boolean {
  if (ip.startsWith('::ffff:')) return isInternal(ip.slice(7))
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number]
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224
  }
  const v6 = ip.toLowerCase()
  return v6 === '::' || v6 === '::1' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe8') || v6.startsWith('fe9') ||
    v6.startsWith('fea') || v6.startsWith('feb') || v6.startsWith('ff')
}
