import { createReadStream } from 'node:fs'
import { access, mkdtemp } from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Res, StreamableFile } from '@nestjs/common'
import type { FastifyReply } from 'fastify'
import type { z } from 'zod'
import { ConflictError, InvalidError, NotFoundError } from '../errors.ts'
import { createAsset, deleteAsset, findAsset, getAsset, listAssets, originalPath, patchAsset, THUMBNAILS, thumbnailPath, type ThumbnailSize } from '../media.ts'
import { createFolder, deleteFolder, listFolders, patchFolder } from '../asset-folders.ts'
import { openMediaExport } from '../media-export.ts'
import { enqueue } from '../queue.ts'
import { Ctx, requireFullAccess, type Pim } from './context.ts'
import { FolderCreate, FolderPatch, MediaExport, MediaList, MediaPatch, MediaSearch, MediaUpload } from './schemas.ts'
import { Zod } from './zod.pipe.ts'

/** Types de contenu reçus en flux pour un média (voir app.ts), en plus de ceux des imports. */
export const MEDIA_TYPES: (string | RegExp)[] = [/^image\//, /^video\//, /^audio\//, 'application/pdf', 'application/zip', 'text/plain',
  'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']

/**
 * Médiathèque. Tout utilisateur la consulte ; administrateurs et éditeurs y ajoutent des fichiers (les lecteurs
 * ne peuvent rien écrire) ; seuls les administrateurs suppriment.
 */
@Controller('media')
export class MediaController {
  /** Corps = le fichier brut. ?name=visuel.jpg[&code=…][&title=…] */
  @Post()
  async upload(@Ctx() pim: Pim, @Query(new Zod(MediaUpload)) q: z.infer<typeof MediaUpload>, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    if (!(body instanceof Readable)) throw new InvalidError('corps attendu : le fichier, avec son Content-Type')
    const source = join(await mkdtemp(join(tmpdir(), 'pim-media-')), 'file')
    await pipeline(body, createWriteStream(source))
    const { asset, thumbnails } = await createAsset(pim.tenant, { source, fileName: q.name, code: q.code, name: q.title, type: q.type, folder: q.folder })
    if (thumbnails) await enqueue('media', pim.tenant.code, { code: asset.code })
    reply.status(201)
    return asset
  }

  @Get()
  list(@Ctx() pim: Pim, @Query(new Zod(MediaList)) q: z.infer<typeof MediaList>) {
    return listAssets(pim.tenant, { search: q.search, after: q.after ? Number(q.after) : undefined, limit: q.limit, folder: q.folder, tags: q.tags, type: q.type })
  }

  /** Les médias (filtrés comme la liste) au format de leur import : CSV ou Excel. */
  @Get('export')
  async export(@Ctx() pim: Pim, @Query(new Zod(MediaExport)) q: z.infer<typeof MediaExport>) {
    const stream = await openMediaExport(pim.tenant, q)
    return q.format === 'xlsx'
      ? new StreamableFile(stream, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', disposition: 'attachment; filename="medias.xlsx"' })
      : new StreamableFile(stream, { type: 'text/csv; charset=utf-8', disposition: 'attachment; filename="medias.csv"' })
  }

  /** Recherche avec filtre sur les valeurs d'attributs (corps JSON), en plus des filtres de la liste. */
  @Post('search') @HttpCode(200)
  search(@Ctx() pim: Pim, @Body(new Zod(MediaSearch)) body: z.infer<typeof MediaSearch>) {
    return listAssets(pim.tenant, { ...body, after: body.after ? Number(body.after) : undefined })
  }

  @Get(':code')
  get(@Ctx() pim: Pim, @Param('code') code: string) { return getAsset(pim.tenant, code) }

  @Patch(':code')
  patch(@Ctx() pim: Pim, @Param('code') code: string, @Body(new Zod(MediaPatch)) body: z.infer<typeof MediaPatch>) {
    return patchAsset(pim.tenant, code, body)
  }

  @Delete(':code') @HttpCode(204)
  async remove(@Ctx() pim: Pim, @Param('code') code: string) {
    requireFullAccess(pim)
    await deleteAsset(pim.tenant, code, pim.author)
  }

  /**
   * Le fichier d'origine. Il est servi tel quel, mais jamais interprété par le navigateur comme une page de
   * l'application : pas de reniflage de type, et une politique de sécurité qui neutralise un SVG piégé.
   */
  @Get(':code/file')
  async file(@Ctx() pim: Pim, @Param('code') code: string, @Res({ passthrough: true }) reply: FastifyReply) {
    const a = await findAsset(pim.tenant, code)
    const path = originalPath(pim.tenant, a)
    await access(path).catch(() => { throw new NotFoundError(`fichier du média « ${code} » introuvable`) })
    reply.header('x-content-type-options', 'nosniff')
    reply.header('content-security-policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox")
    reply.header('cache-control', 'private, max-age=300')
    return new StreamableFile(createReadStream(path), {
      type: a.mime_type, length: Number(a.size), disposition: `inline; filename*=UTF-8''${encodeURIComponent(a.file_name)}`
    })
  }

  @Get(':code/thumbnail/:size')
  async thumbnail(@Ctx() pim: Pim, @Param('code') code: string, @Param('size') size: string, @Res({ passthrough: true }) reply: FastifyReply) {
    if (!(size in THUMBNAILS)) throw new NotFoundError(`vignette « ${size} » inconnue (small, medium)`)
    const a = await findAsset(pim.tenant, code)
    if (a.status === 'processing') throw new ConflictError(`vignettes du média « ${code} » en cours de fabrication`)
    const path = thumbnailPath(pim.tenant, code, size as ThumbnailSize)
    await access(path).catch(() => { throw new NotFoundError(`pas de vignette pour le média « ${code} »`) })
    reply.header('cache-control', 'private, max-age=3600')
    return new StreamableFile(createReadStream(path), { type: 'image/webp' })
  }
}

/** Arbre des médias : consultable par tous, modifiable avec l'accès complet (comme l'arborescence). */
@Controller('media-folders')
export class MediaFolderController {
  @Get()
  list(@Ctx() pim: Pim) { return listFolders(pim.tenant) }

  @Post()
  async create(@Ctx() pim: Pim, @Body(new Zod(FolderCreate)) body: z.infer<typeof FolderCreate>, @Res({ passthrough: true }) reply: FastifyReply) {
    requireFullAccess(pim)
    reply.status(201)
    return createFolder(pim.tenant, body)
  }

  @Patch(':code')
  patch(@Ctx() pim: Pim, @Param('code') code: string, @Body(new Zod(FolderPatch)) body: z.infer<typeof FolderPatch>) {
    requireFullAccess(pim)
    return patchFolder(pim.tenant, code, body)
  }

  @Delete(':code') @HttpCode(204)
  async remove(@Ctx() pim: Pim, @Param('code') code: string) {
    requireFullAccess(pim)
    await deleteFolder(pim.tenant, code)
  }
}
