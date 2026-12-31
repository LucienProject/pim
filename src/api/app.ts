import 'reflect-metadata'
import { Module } from '@nestjs/common'
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { ensureCatalog } from '../migrations.ts'
import { AuthController } from './auth.controller.ts'
import { AuthGuard } from './auth.guard.ts'
import { CategoriesController } from './categories.controller.ts'
import { ErrorFilter } from './errors.filter.ts'
import { ExportsController } from './exports.controller.ts'
import { ImportsController, UPLOAD_TYPES } from './imports.controller.ts'
import { MEDIA_TYPES, MediaController, MediaFolderController } from './media.controller.ts'
import type { Pim } from './context.ts'
import { Jobs } from './jobs.ts'
import { ModelController } from './model.controller.ts'
import { ProductsController } from './products.controller.ts'
import { UsersController } from './users.controller.ts'

@Module({
  controllers: [AuthController, UsersController, ModelController, ProductsController, CategoriesController, ExportsController, ImportsController, MediaController, MediaFolderController],
  providers: [Jobs, { provide: APP_GUARD, useClass: AuthGuard }, { provide: APP_FILTER, useClass: ErrorFilter }]
})
class AppModule {}

/** Routes enregistrées par le serveur, sans le préfixe /v1 : le test de l'OpenAPI les compare à la description. */
export const registeredRoutes: { method: string; url: string }[] = []

/** Application prête à servir (ou à recevoir des requêtes simulées, dans les tests). Toutes les routes sous /v1. */
export async function createApp(): Promise<NestFastifyApplication> {
  await ensureCatalog() // tables de l'annuaire (comptes, sessions…) à jour avant de servir
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter({ bodyLimit: 5 * 1024 * 1024 }), {
    logger: ['error', 'warn']
  })
  app.setGlobalPrefix('v1')
  app.getHttpAdapter().getInstance().addHook('onRoute', (r: { method: string | string[]; url: string }) => {
    for (const method of [r.method].flat()) if (method !== 'HEAD') registeredRoutes.push({ method, url: r.url.replace(/^\/v1/, '') })
  })
  // Toute écriture réussie d'un client relance son indexation : la recherche suit en quelques dizaines de ms.
  // Les tâches de fond (imports, purges) relancent la leur au fil de l'eau.
  const jobs = app.get(Jobs)
  app.getHttpAdapter().getInstance().addHook('onResponse', async (req: { method: string; pim?: Pim }, reply: { statusCode: number }) => {
    if (req.method !== 'GET' && req.pim && reply.statusCode < 300) jobs.index(req.pim.tenant)
  })
  // Fichiers d'import : reçus en flux et écrits sur disque, jamais chargés en mémoire. 2 Go au plus.
  app.getHttpAdapter().getInstance().addContentTypeParser(UPLOAD_TYPES, { bodyLimit: 2 * 1024 ** 3 }, (_req, payload, done) => done(null, payload))
  // Médias : images, vidéos, PDF… reçus de même, en flux.
  for (const type of MEDIA_TYPES) {
    app.getHttpAdapter().getInstance().addContentTypeParser(type, { bodyLimit: 2 * 1024 ** 3 }, (_req, payload, done) => done(null, payload))
  }
  await app.init()
  return app
}
