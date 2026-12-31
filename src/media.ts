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
import { resolveFilter, type CodeFilter } from './filter.ts'
import { mediaFilterSql } from './media-filter.ts'
import { loadModel, type Model, type Value } from './model.ts'
import { groupLinks, LINKS, readLinks, writeLinks, type LinksInput } from './links.ts'
import { toChanges, toCodes, VALUES, writeValues, type Change, type ValuesInput } from './products.ts'

const MEDIA_DIR = resolve(process.env.PIM_MEDIA ?? 'media')
/** Adresse publique de l'API : les exports y pointent le fichier de chaque média, et l'import la reconnaît. */
export const PUBLIC_URL = (process.env.PIM_PUBLIC_URL ?? `http://localhost:${process.env.PORT ?? 3000}`).replace(/\/$/, '')
export const fileUrl = (code: string) => `${PUBLIC_URL}/v1/media/${encodeURIComponent(code)}/file`
/** Code du média si l'URL désigne le fichier d'un média de ce PIM (même adresse publique), sinon null. */
export function ownMediaCode(url: string): string | null {
  let u: URL
  try { u = new URL(url) } catch { return null }
  if (u.origin !== new URL(PUBLIC_URL).origin) return null
  const m = /^\/v1\/media\/([^/]+)\/file$/.exec(u.pathname.slice(new URL(PUBLIC_URL).pathname.replace(/\/$/, '').length))
  return m ? decodeURIComponent(m[1]!) : null
}
export const THUMBNAILS = { small: 200, medium: 800 } as const
export type ThumbnailSize = keyof typeof THUMBNAILS
export const CODE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,149}$/
/** Formats dont sharp sait tirer une vignette. */
export const IMAGES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/tiff', 'image/avif', 'image/svg+xml'])

type Tag = { tag: string; source: 'manual' | 'auto'; confidence: number | null }
type AssetRow = {
  id: number; code: string; name: string | null; file_name: string; mime_type: string; size: number; checksum: string
  width: number | null; height: number | null; status: 'processing' | 'ready' | 'failed'; error: string | null; created_at: Date; updated_at: Date
  document_type_id: number | null; type: string | null; folder: string | null; tags: Tag[]
}
export type AssetView = {
  code: string; name: string | null; fileName: string; mimeType: string; size: number; checksum: string
  width: number | null; height: number | null; status: AssetRow['status']; error: string | null; createdAt: Date
  file: string; thumbnail: string | null
  /** Type de média (nature « asset ») et nœud de l'arbre des médias. */
  type: string | null; folder: string | null
  /** Étiquettes saisies, puis celles d'un étiqueteur automatique (avec leur taux de confiance). */
  tags: string[]; autoTags: { tag: string; confidence: number | null }[]
}

export const dirOf = (t: Tenant, code: string) => resolve(MEDIA_DIR, t.code, code)
export const originalPath = (t: Tenant, a: { code: string; file_name: string }) => resolve(dirOf(t, a.code), `original${extname(a.file_name).toLowerCase()}`)
export const thumbnailPath = (t: Tenant, code: string, size: ThumbnailSize) => resolve(dirOf(t, code), `${size}.webp`)

export const assetView = (a: AssetRow): AssetView => ({
  code: a.code, name: a.name, fileName: a.file_name, mimeType: a.mime_type, size: Number(a.size), checksum: a.checksum,
  width: a.width, height: a.height, status: a.status, error: a.error, createdAt: a.created_at,
  file: `/v1/media/${encodeURIComponent(a.code)}/file`,
  thumbnail: a.status === 'ready' && IMAGES.has(a.mime_type) ? `/v1/media/${encodeURIComponent(a.code)}/thumbnail/small` : null,
  type: a.type, folder: a.folder,
  tags: a.tags.filter((x) => x.source === 'manual').map((x) => x.tag).sort((x, y) => x.localeCompare(y, 'fr')),
  autoTags: a.tags.filter((x) => x.source === 'auto').map((x) => ({ tag: x.tag, confidence: x.confidence }))
})
const COLUMNS = 'id, code, name, file_name, mime_type, size, checksum, width, height, status, error, created_at, updated_at'
/** Colonnes d'une vue : celles de la table, et les codes du type, du nœud et des étiquettes. */
const VIEW = `a.id, a.code, a.name, a.file_name, a.mime_type, a.size, a.checksum, a.width, a.height, a.status, a.error, a.created_at, a.updated_at,
  a.document_type_id, (SELECT d.code FROM document_type d WHERE d.id = a.document_type_id) AS type,
  (SELECT f.code FROM asset_folder f WHERE f.id = a.folder_id) AS folder,
  coalesce((SELECT jsonb_agg(jsonb_build_object('tag', g.tag, 'source', g.source, 'confidence', g.confidence) ORDER BY g.source DESC, g.confidence DESC NULLS LAST, g.tag)
            FROM asset_tag g WHERE g.asset_id = a.id), '[]') AS tags`

/** Type réel du fichier, d'après ses premiers octets ; à défaut, d'après son extension. */
export async function sniff(path: string, fileName: string): Promise<string> {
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

export async function checksumOf(path: string): Promise<{ checksum: string; size: number }> {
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
export async function createAsset(t: Tenant, o: { source: string; fileName: string; code?: string; name?: string; type?: string; folder?: string }): Promise<{ asset: AssetView; thumbnails: boolean }> {
  const fileName = o.fileName.trim().slice(0, 255)
  if (!fileName) throw new InvalidError('nom de fichier manquant')
  if (o.code !== undefined && !CODE.test(o.code)) throw new InvalidError(`code de média « ${o.code} » invalide : lettres, chiffres, _ . -`)
  const mime = await sniff(o.source, fileName)
  const { checksum, size } = await checksumOf(o.source)
  if (!size) throw new InvalidError('fichier vide')
  const thumbnails = IMAGES.has(mime)
  const row = await withTenant(t, async (c) => {
    const model = await loadModel(c)
    const type = o.type === undefined ? null : assetTypeOf(model, o.type)
    const folder = o.folder === undefined ? null : await folderId(c, o.folder)
    const code = o.code ?? await freeCode(c, fileName)
    const { rows: [a] } = await c.query<AssetRow>(
      `INSERT INTO asset (code, name, file_name, mime_type, size, checksum, status, document_type_id, folder_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (code) DO NOTHING RETURNING ${COLUMNS}`,
      [code, o.name?.trim() || null, fileName, mime, size, checksum, thumbnails ? 'processing' : 'ready', type, folder])
    if (!a) throw new ConflictError(`le média « ${code} » existe déjà`)
    // Fichier en place avant la validation : un média enregistré a toujours son fichier.
    const target = originalPath(t, a)
    await mkdir(dirOf(t, code), { recursive: true })
    await rename(o.source, target).catch(async (e: NodeJS.ErrnoException) => {
      if (e.code !== 'EXDEV') throw e
      await copyFile(o.source, target)
      await rm(o.source, { force: true })
    })
    return (await c.query<AssetRow>(`SELECT ${VIEW} FROM asset a WHERE a.id = $1`, [a.id])).rows[0]!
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
    // Étiquettes automatiques avant de déclarer le média prêt ; un étiqueteur en panne ne bloque pas le média.
    const tags = tagger ? await tagger({ path: source, mimeType: a.mime_type, fileName: a.file_name }).catch((e: Error) => {
      console.warn(`étiqueteur : média « ${code} » non étiqueté (${e.message})`)
      return null
    }) : null
    await withTenant(t, async (c) => {
      await c.query('SELECT 1 FROM asset WHERE id = $1 FOR UPDATE', [a.id])
      if (tags) await replaceAutoTags(c, a.id, tags)
      await c.query(`UPDATE asset SET status = 'ready', error = NULL, width = $2, height = $3, updated_at = now() WHERE id = $1`,
        [a.id, meta.width ?? null, meta.height ?? null])
    })
  } catch (e) {
    await withTenant(t, (c) => c.query(`UPDATE asset SET status = 'failed', error = $2, updated_at = now() WHERE code = $1`, [code, (e as Error).message]))
  }
}

export async function findAsset(t: Tenant, code: string): Promise<AssetRow> {
  const [a] = await withTenant(t, async (c) => (await c.query<AssetRow>(`SELECT ${VIEW} FROM asset a WHERE a.code = $1`, [code])).rows)
  if (!a) throw new NotFoundError(`média « ${code} » introuvable`)
  return a
}

export type AssetFilter = {
  search?: string; after?: number; limit?: number
  /** Nœud de l'arbre des médias, sous-nœuds compris ; « - » = médias non rangés. */
  folder?: string
  /** Étiquettes, saisies ou automatiques : toutes requises. */
  tags?: string[]
  /** Type de média ; « - » = sans type. */
  type?: string
  /** Valeurs d'attributs, même syntaxe que la recherche des produits (attr eq / in / between / exists, all / any / not). */
  filter?: CodeFilter
}

/**
 * Médias du plus récent au plus ancien, par pages ; recherche dans le nom, le code, le nom de fichier et les
 * étiquettes, filtres par branche de l'arbre des médias, étiquettes et type.
 */
export async function listAssets(t: Tenant, o: AssetFilter = {}) {
  const limit = Math.min(o.limit ?? 50, 500)
  const { rows } = await withTenant(t, async (c) => {
    const model = await loadModel(c)
    const folder = o.folder === undefined || o.folder === '-' ? null : await folderId(c, o.folder)
    const type = o.type === undefined || o.type === '-' ? null : assetTypeOf(model, o.type)
    const tags = (o.tags ?? []).map(normalizeTag)
    const where = o.filter ? mediaFilterSql(model, resolveFilter(model, o.filter), 9) : { sql: 'TRUE', params: [] }
    return c.query<AssetRow>(
      `WITH RECURSIVE branch AS (SELECT id FROM asset_folder WHERE id = $4 UNION ALL SELECT f.id FROM asset_folder f JOIN branch b ON f.parent_id = b.id)
       SELECT ${VIEW} FROM asset a
       WHERE ($1::text IS NULL OR lower(coalesce(a.name, '') || ' ' || a.code || ' ' || a.file_name) LIKE '%' || lower($1) || '%'
              OR EXISTS (SELECT 1 FROM asset_tag g WHERE g.asset_id = a.id AND g.tag = lower($1)))
         AND ($2::bigint IS NULL OR a.id < $2)
         AND ($4::int IS NULL OR a.folder_id IN (SELECT id FROM branch)) AND (NOT $5 OR a.folder_id IS NULL)
         AND (cardinality($6::text[]) = 0 OR a.id IN (SELECT g.asset_id FROM asset_tag g WHERE g.tag = ANY($6) GROUP BY g.asset_id HAVING count(*) = cardinality($6::text[])))
         AND ($7::int IS NULL OR a.document_type_id = $7) AND (NOT $8 OR a.document_type_id IS NULL)
         AND ${where.sql}
       ORDER BY a.id DESC LIMIT $3`,
      [o.search?.trim() || null, o.after ?? null, limit, folder, o.folder === '-', [...new Set(tags)], type, o.type === '-', ...where.params])
  })
  return { items: rows.map(assetView), next: rows.length === limit ? String(rows.at(-1)!.id) : null }
}

/** Un média, ses valeurs d'attributs, et les produits qui le lient (20 premiers). */
export async function getAsset(t: Tenant, code: string) {
  const a = await findAsset(t, code)
  return withTenant(t, async (c) => {
    const model = await loadModel(c)
    const { rows } = await c.query<{ code: string; link: string; n: number }>(
      `SELECT p.code, lt.code AS link, count(*) OVER ()::int AS n FROM product_link pl
       JOIN product p ON p.id = pl.product_id JOIN link_type lt ON lt.id = pl.link_type_id
       WHERE pl.target_asset_id = $1 ORDER BY p.code LIMIT 20`, [a.id])
    const { rows: values } = await c.query<{ locale_id: number; values: Record<string, Value> }>(
      'SELECT locale_id, values FROM asset_values WHERE asset_id = $1', [a.id])
    return {
      ...assetView(a), ...toCodes(model, values, model.typeAttributes.get(a.document_type_id ?? -1) ?? new Set()),
      links: groupLinks(model, await readLinks(c, LINKS.asset, a.id)).links,
      usedBy: { total: rows[0]?.n ?? 0, products: rows.map((r) => ({ product: r.code, link: r.link })) }
    }
  })
}

/** Ce qui se modifie sur un média ; tags remplace les étiquettes saisies (les automatiques restent). */
export type AssetPatch = ValuesInput & { name?: string | null; type?: string | null; folder?: string | null; tags?: string[]; links?: LinksInput }

export async function patchAsset(t: Tenant, code: string, patch: AssetPatch): Promise<AssetView> {
  await withTenant(t, async (c) => {
    const model = await loadModel(c)
    const a = await lockAsset(c, code)
    if (!a) throw new NotFoundError(`média « ${code} » introuvable`)
    await applyAssetChanges(c, model, a, patch)
    await c.query('UPDATE asset SET updated_at = now() WHERE id = $1', [a.id])
  })
  return assetView(await findAsset(t, code))
}

export type LockedAsset = { id: number; code: string; name: string | null; folder_id: number | null; document_type_id: number | null; checksum: string; file_name: string }
export async function lockAsset(c: pg.ClientBase, code: string): Promise<LockedAsset | undefined> {
  return (await c.query<LockedAsset>('SELECT id, code, name, folder_id, document_type_id, checksum, file_name FROM asset WHERE code = $1 FOR UPDATE', [code])).rows[0]
}

/**
 * Applique une modification à un média verrouillé (API et import) ; rend vrai si quelque chose a changé.
 * `changes` (import) remplace values et translations : des valeurs déjà lues par identifiant d'attribut.
 */
export async function applyAssetChanges(c: pg.ClientBase, model: Model, a: LockedAsset, patch: AssetPatch & { changes?: Change[] }): Promise<boolean> {
  let changed = false
  const type = patch.type === undefined ? a.document_type_id : patch.type === null ? null : assetTypeOf(model, patch.type)
  if (patch.name !== undefined && (patch.name?.trim() || null) !== a.name) {
    await c.query('UPDATE asset SET name = $2 WHERE id = $1', [a.id, patch.name?.trim() || null])
    changed = true
  }
  if (patch.folder !== undefined) {
    const folder = patch.folder === null ? null : await folderId(c, patch.folder)
    if (folder !== a.folder_id) {
      await c.query('UPDATE asset SET folder_id = $2 WHERE id = $1', [a.id, folder])
      changed = true
    }
  }
  if (type !== a.document_type_id) {
    await c.query('UPDATE asset SET document_type_id = $2 WHERE id = $1', [a.id, type])
    // Les valeurs des attributs que le nouveau type ne porte pas sont retirées.
    await c.query(
      `UPDATE asset_values SET values = coalesce((SELECT jsonb_object_agg(k, v) FROM jsonb_each(values) e(k, v) WHERE k::int = ANY($2)), '{}')
       WHERE asset_id = $1`, [a.id, [...(model.typeAttributes.get(type ?? -1) ?? [])]])
    // Et les liens des types de lien de l'ancien type.
    await c.query('DELETE FROM asset_link l USING link_type t WHERE l.link_type_id = t.id AND l.asset_id = $1 AND t.document_type_id IS DISTINCT FROM $2', [a.id, type])
    changed = true
  }
  const changes = patch.changes ?? toChanges(model, patch)
  if (changes.length) {
    if (type === null) throw new InvalidError('un média sans type ne porte pas d\'attributs : choisissez d\'abord son type')
    const history = await writeValues(c, model, VALUES.asset, a.id, type, changes)
    if (history.some((h) => JSON.stringify((h as { before: unknown }).before ?? null) !== JSON.stringify((h as { after: unknown }).after ?? null))) changed = true
  }
  if (patch.links && (await writeLinks(c, model, LINKS.asset, { id: a.id, typeId: type, assetCode: a.code }, patch.links)).length) changed = true
  if (patch.tags) {
    const tags = [...new Set(patch.tags.map(normalizeTag))]
    if (tags.length > 100) throw new InvalidError('100 étiquettes au plus')
    const { rows } = await c.query<{ tag: string }>(`SELECT tag FROM asset_tag WHERE asset_id = $1 AND source = 'manual' ORDER BY tag`, [a.id])
    if (JSON.stringify(rows.map((r) => r.tag)) !== JSON.stringify([...tags].sort())) {
      await c.query(`DELETE FROM asset_tag WHERE asset_id = $1 AND (source = 'manual' OR tag = ANY($2))`, [a.id, tags])
      await c.query(`INSERT INTO asset_tag (asset_id, tag) SELECT $1, unnest($2::text[])`, [a.id, tags])
      changed = true
    }
  }
  return changed
}

/** Une étiquette : en minuscules, espaces réduits, 100 caractères au plus. */
function normalizeTag(tag: string): string {
  const s = tag.trim().replace(/\s+/g, ' ').toLowerCase()
  if (!s || s.length > 100) throw new InvalidError(`étiquette « ${tag} » invalide : 1 à 100 caractères`)
  return s
}

function assetTypeOf(model: Model, code: string): number {
  const d = model.byCode.types.get(code)
  if (!d || d.kind !== 'asset') throw new InvalidError(`type de média « ${code} » inconnu`)
  return d.id
}

async function folderId(c: pg.ClientBase, code: string): Promise<number> {
  const { rows: [f] } = await c.query<{ id: number }>('SELECT id FROM asset_folder WHERE code = $1', [code])
  if (!f) throw new InvalidError(`nœud « ${code} » introuvable dans l'arbre des médias`)
  return f.id
}

// ---- Étiquetage automatique ----
// Comme l'ancien PIM (Azure Vision), un étiqueteur peut poser des étiquettes sur chaque image traitée par le
// worker, avec un taux de confiance. Aucun n'est branché par défaut : le PIM tourne sans service externe.

export type AssetTagger = (file: { path: string; mimeType: string; fileName: string }) => Promise<{ tag: string; confidence: number }[]>
let tagger: AssetTagger | null = null
/** Branche (ou retire, avec null) l'étiqueteur automatique. */
export function setAssetTagger(fn: AssetTagger | null) { tagger = fn }

/**
 * Remplace les étiquettes automatiques du média (verrouillé par l'appelant, comme le fait une modification) ;
 * une étiquette déjà saisie à la main est gardée telle quelle. Les étiquettes illisibles sont ignorées.
 */
async function replaceAutoTags(c: pg.ClientBase, assetId: number, found: { tag: string; confidence: number }[]) {
  const best = new Map<string, number>()
  for (const x of found) {
    let tag: string
    try { tag = normalizeTag(String(x.tag)) } catch { continue }
    const p = Number.isFinite(x.confidence) ? Math.min(1, Math.max(0, x.confidence)) : 0
    best.set(tag, Math.max(best.get(tag) ?? 0, p))
  }
  await c.query(`DELETE FROM asset_tag WHERE asset_id = $1 AND source = 'auto'`, [assetId])
  await c.query(
    `INSERT INTO asset_tag (asset_id, tag, source, confidence) SELECT $1, t, 'auto', p FROM unnest($2::text[], $3::real[]) u(t, p)
     ON CONFLICT (asset_id, tag) DO NOTHING`, [assetId, [...best.keys()], [...best.values()]])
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

// ---- Fichiers, pour l'import ----

export type FileInfo = { fileName: string; mime: string; checksum: string; size: number }

/** Type réel, empreinte et taille d'un fichier reçu. */
export async function inspectFile(source: string, fileName: string): Promise<FileInfo> {
  const name = fileName.trim().slice(0, 255)
  if (!name) throw new InvalidError('nom de fichier manquant')
  const { checksum, size } = await checksumOf(source)
  if (!size) throw new InvalidError('fichier vide')
  return { fileName: name, mime: await sniff(source, name), checksum, size }
}

/** Nouveau média (ligne seulement) ; le fichier est posé ensuite par placeFile, dans la même transaction. */
export async function insertAssetRow(c: pg.ClientBase, code: string, f: FileInfo): Promise<LockedAsset> {
  if (!CODE.test(code)) throw new InvalidError(`code de média « ${code} » invalide : lettres, chiffres, _ . -`)
  await c.query(`INSERT INTO asset (code, file_name, mime_type, size, checksum, status) VALUES ($1, $2, $3, $4, $5, $6)`,
    [code, f.fileName, f.mime, f.size, f.checksum, IMAGES.has(f.mime) ? 'processing' : 'ready'])
  return (await lockAsset(c, code))!
}

/** Nouveau fichier d'un média existant : description remise à jour, vignettes à refaire. */
export async function replaceAssetRow(c: pg.ClientBase, a: LockedAsset, f: FileInfo) {
  await c.query(
    `UPDATE asset SET file_name = $2, mime_type = $3, size = $4, checksum = $5, width = NULL, height = NULL, error = NULL, status = $6, updated_at = now()
     WHERE id = $1`, [a.id, f.fileName, f.mime, f.size, f.checksum, IMAGES.has(f.mime) ? 'processing' : 'ready'])
}

/** Pose le fichier d'un média à sa place, en remplaçant l'ancien et ses vignettes. */
export async function placeFile(t: Tenant, code: string, source: string, fileName: string) {
  const dir = dirOf(t, code)
  await rm(dir, { recursive: true, force: true })
  await mkdir(dir, { recursive: true })
  const target = originalPath(t, { code, file_name: fileName })
  await rename(source, target).catch(async (e: NodeJS.ErrnoException) => {
    if (e.code !== 'EXDEV') throw e
    await copyFile(source, target)
    await rm(source, { force: true })
  })
}
