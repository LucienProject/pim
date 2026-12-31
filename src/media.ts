// Médiathèque : fichiers du client (images, PDF, fiches techniques…), comme les assets de l'ancien PIM.
// Les fichiers sont sur disque (PIM_MEDIA, par client et par média) ; la base garde leur description.
// Les vignettes des images sont produites par le worker (tâche « media »), en WebP.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, open, rename, rm } from 'node:fs/promises'
import { extname, resolve } from 'node:path'
import type pg from 'pg'
import sharp from 'sharp'
import { withTenant, type Tenant } from './db.ts'
import { ConflictError, InvalidError, NotFoundError } from './errors.ts'

const MEDIA_DIR = resolve(process.env.PIM_MEDIA ?? 'media')
export const THUMBNAILS = { small: 200, medium: 800 } as const
export type ThumbnailSize = keyof typeof THUMBNAILS
const CODE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,149}$/
/** Formats dont sharp sait tirer une vignette. */
const IMAGES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/tiff', 'image/avif', 'image/svg+xml'])

type AssetRow = {
  id: number; code: string; name: string | null; file_name: string; mime_type: string; size: number; checksum: string
  width: number | null; height: number | null; status: 'processing' | 'ready' | 'failed'; error: string | null; created_at: Date; updated_at: Date
}
export type AssetView = {
  code: string; name: string | null; fileName: string; mimeType: string; size: number; checksum: string
  width: number | null; height: number | null; status: AssetRow['status']; error: string | null; createdAt: Date
  file: string; thumbnail: string | null
}

const dirOf = (t: Tenant, code: string) => resolve(MEDIA_DIR, t.code, code)
export const originalPath = (t: Tenant, a: { code: string; file_name: string }) => resolve(dirOf(t, a.code), `original${extname(a.file_name).toLowerCase()}`)
export const thumbnailPath = (t: Tenant, code: string, size: ThumbnailSize) => resolve(dirOf(t, code), `${size}.webp`)

export const assetView = (a: AssetRow): AssetView => ({
  code: a.code, name: a.name, fileName: a.file_name, mimeType: a.mime_type, size: Number(a.size), checksum: a.checksum,
  width: a.width, height: a.height, status: a.status, error: a.error, createdAt: a.created_at,
  file: `/v1/media/${encodeURIComponent(a.code)}/file`,
  thumbnail: a.status === 'ready' && IMAGES.has(a.mime_type) ? `/v1/media/${encodeURIComponent(a.code)}/thumbnail/small` : null
})
const COLUMNS = 'id, code, name, file_name, mime_type, size, checksum, width, height, status, error, created_at, updated_at'

/** Type réel du fichier, d'après ses premiers octets ; à défaut, d'après son extension. */
async function sniff(path: string, fileName: string): Promise<string> {
  const handle = await open(path, 'r')
  const head = Buffer.alloc(512)
  try { await handle.read(head, 0, 512, 0) } finally { await handle.close() }
  const starts = (...bytes: number[]) => bytes.every((b, i) => head[i] === b)
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'image/png'
  if (head.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif'
  if (head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  if (starts(0x49, 0x49, 0x2a, 0x00) || starts(0x4d, 0x4d, 0x00, 0x2a)) return 'image/tiff'
  if (head.subarray(4, 12).toString('latin1') === 'ftypavif') return 'image/avif'
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf'
  if (/<svg[\s>]/i.test(head.toString('utf8'))) return 'image/svg+xml'
  const byExtension: Record<string, string> = {
    '.csv': 'text/csv', '.txt': 'text/plain', '.json': 'application/json', '.zip': 'application/zip', '.mp4': 'video/mp4',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  }
  return byExtension[extname(fileName).toLowerCase()] ?? 'application/octet-stream'
}

async function checksumOf(path: string): Promise<{ checksum: string; size: number }> {
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(path)) { hash.update(chunk); size += chunk.length }
  return { checksum: hash.digest('hex'), size }
}

/** Code libre tiré du nom du fichier : « Visuel Été 2027.JPG » -> visuel-ete-2027, puis -2, -3… */
async function freeCode(c: pg.ClientBase, fileName: string): Promise<string> {
  const base = fileName.replace(/\.[^.]*$/, '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100) || 'media'
  const { rows } = await c.query<{ code: string }>(`SELECT code FROM asset WHERE code = $1 OR code LIKE $1 || '-%'`, [base])
  const taken = new Set(rows.map((r) => r.code))
  for (let i = 1; ; i++) {
    const code = i === 1 ? base : `${base}-${i}`
    if (!taken.has(code)) return code
  }
}

/**
 * Ajoute un fichier à la médiathèque. Le fichier source (déjà sur disque) y est déplacé. Rend le média, et
 * s'il faut lui produire des vignettes (tâche « media » du worker).
 */
export async function createAsset(t: Tenant, o: { source: string; fileName: string; code?: string; name?: string }): Promise<{ asset: AssetView; thumbnails: boolean }> {
  const fileName = o.fileName.trim().slice(0, 255)
  if (!fileName) throw new InvalidError('nom de fichier manquant')
  if (o.code !== undefined && !CODE.test(o.code)) throw new InvalidError(`code de média « ${o.code} » invalide : lettres, chiffres, _ . -`)
  const mime = await sniff(o.source, fileName)
  const { checksum, size } = await checksumOf(o.source)
  if (!size) throw new InvalidError('fichier vide')
  const thumbnails = IMAGES.has(mime)
  const row = await withTenant(t, async (c) => {
    const code = o.code ?? await freeCode(c, fileName)
    const { rows: [a] } = await c.query<AssetRow>(
      `INSERT INTO asset (code, name, file_name, mime_type, size, checksum, status) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (code) DO NOTHING RETURNING ${COLUMNS}`,
      [code, o.name?.trim() || null, fileName, mime, size, checksum, thumbnails ? 'processing' : 'ready'])
    if (!a) throw new ConflictError(`le média « ${code} » existe déjà`)
    // Fichier en place avant la validation : un média enregistré a toujours son fichier.
    const target = originalPath(t, a)
    await mkdir(dirOf(t, code), { recursive: true })
    await rename(o.source, target).catch(async (e: NodeJS.ErrnoException) => {
      if (e.code !== 'EXDEV') throw e
      await copyFile(o.source, target)
      await rm(o.source, { force: true })
    })
    return a
  })
  return { asset: assetView(row), thumbnails }
}

/** Vignettes et dimensions d'une image (worker). Un fichier illisible passe le média en échec, sans erreur. */
export async function processAsset(t: Tenant, code: string): Promise<void> {
  const a = await findAsset(t, code)
  try {
    const source = originalPath(t, a)
    const meta = await sharp(source, { animated: false }).metadata()
    for (const [size, px] of Object.entries(THUMBNAILS) as [ThumbnailSize, number][]) {
      await sharp(source, { animated: false }).rotate().resize(px, px, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 80 }).toFile(thumbnailPath(t, code, size))
    }
    await withTenant(t, (c) => c.query(`UPDATE asset SET status = 'ready', error = NULL, width = $2, height = $3, updated_at = now() WHERE code = $1`,
      [code, meta.width ?? null, meta.height ?? null]))
  } catch (e) {
    await withTenant(t, (c) => c.query(`UPDATE asset SET status = 'failed', error = $2, updated_at = now() WHERE code = $1`, [code, (e as Error).message]))
  }
}

export async function findAsset(t: Tenant, code: string): Promise<AssetRow> {
  const [a] = await withTenant(t, async (c) => (await c.query<AssetRow>(`SELECT ${COLUMNS} FROM asset WHERE code = $1`, [code])).rows)
  if (!a) throw new NotFoundError(`média « ${code} » introuvable`)
  return a
}

/** Médias du plus récent au plus ancien, par pages ; recherche dans le nom, le code et le nom de fichier. */
export async function listAssets(t: Tenant, o: { search?: string; after?: number; limit?: number } = {}) {
  const limit = Math.min(o.limit ?? 50, 500)
  const { rows } = await withTenant(t, (c) => c.query<AssetRow>(
    `SELECT ${COLUMNS} FROM asset
     WHERE ($1::text IS NULL OR lower(coalesce(name, '') || ' ' || code || ' ' || file_name) LIKE '%' || lower($1) || '%')
       AND ($2::bigint IS NULL OR id < $2)
     ORDER BY id DESC LIMIT $3`, [o.search?.trim() || null, o.after ?? null, limit]))
  return { items: rows.map(assetView), next: rows.length === limit ? String(rows.at(-1)!.id) : null }
}

/** Un média et les produits qui le lient (20 premiers). */
export async function getAsset(t: Tenant, code: string) {
  const a = await findAsset(t, code)
  const { rows } = await withTenant(t, (c) => c.query<{ code: string; link: string; n: number }>(
    `SELECT p.code, lt.code AS link, count(*) OVER ()::int AS n FROM product_link pl
     JOIN product p ON p.id = pl.product_id JOIN link_type lt ON lt.id = pl.link_type_id
     WHERE pl.target_asset_id = $1 ORDER BY p.code LIMIT 20`, [a.id]))
  return { ...assetView(a), usedBy: { total: rows[0]?.n ?? 0, products: rows.map((r) => ({ product: r.code, link: r.link })) } }
}

export async function patchAsset(t: Tenant, code: string, patch: { name?: string | null }): Promise<AssetView> {
  const [a] = await withTenant(t, async (c) => (await c.query<AssetRow>(
    `UPDATE asset SET name = $2, updated_at = now() WHERE code = $1 RETURNING ${COLUMNS}`, [code, patch.name?.trim() || null])).rows)
  if (!a) throw new NotFoundError(`média « ${code} » introuvable`)
  return assetView(a)
}

/**
 * Supprime un média : il quitte les fiches qui le liaient (nouvelle version, historique, réindexation),
 * puis ses fichiers sont effacés.
 */
export async function deleteAsset(t: Tenant, code: string, author: string): Promise<number> {
  const touched = await withTenant(t, async (c) => {
    const { rows: [a] } = await c.query<{ id: number }>('SELECT id FROM asset WHERE code = $1 FOR UPDATE', [code])
    if (!a) throw new NotFoundError(`média « ${code} » introuvable`)
    const n = await unlinkTargets(c, 'target_asset_id', [a.id], author, `média « ${code} » supprimé`)
    await c.query('DELETE FROM asset WHERE id = $1', [a.id])
    return n
  })
  await rm(dirOf(t, code), { recursive: true, force: true })
  return touched
}

/**
 * Avant de supprimer des cibles de lien (produits ou médias) : les fiches qui les liaient changent de version,
 * avec une entrée d'historique, et sont réindexées (leur complétude peut changer).
 */
export async function unlinkTargets(c: pg.ClientBase, column: 'target_asset_id' | 'target_product_id', ids: number[], author: string, why: string): Promise<number> {
  // Un produit supprimé ne compte pas parmi ceux qui perdent un lien vers lui-même ou vers un autre supprimé.
  const deleted = column === 'target_product_id' ? ids : []
  const { rows } = await c.query<{ product_id: number }>(
    `SELECT DISTINCT pl.product_id FROM product_link pl WHERE pl.${column} = ANY($1::bigint[]) AND NOT (pl.product_id = ANY($2::bigint[]))
     ORDER BY 1`, [ids, deleted])
  if (!rows.length) return 0
  const products = rows.map((r) => r.product_id)
  await c.query('SELECT id FROM product WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE', [products])
  const { rows: versions } = await c.query<{ id: number; version: number }>(
    'UPDATE product SET version = version + 1, updated_at = now() WHERE id = ANY($1::bigint[]) RETURNING id, version', [products])
  await c.query(`INSERT INTO change_log (product_id, version, author, changes) SELECT * FROM unnest($1::bigint[], $2::int[], $3::text[], $4::jsonb[])`,
    [versions.map((v) => v.id), versions.map((v) => v.version), versions.map(() => author), versions.map(() => JSON.stringify([{ unlinked: why }]))])
  await c.query('INSERT INTO outbox (product_id) SELECT unnest($1::bigint[])', [products])
  return products.length
}
