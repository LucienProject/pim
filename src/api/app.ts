import 'reflect-metadata'
import { Module } from '@nestjs/common'
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { AuthGuard } from './auth.guard.ts'
import { CategoriesController } from './categories.controller.ts'
import { ErrorFilter } from './errors.filter.ts'
import { ExportsController } from './exports.controller.ts'
import { ImportsController, UPLOAD_TYPES } from './imports.controller.ts'
import { Jobs } from './jobs.ts'
import { ModelController } from './model.controller.ts'
import { ProductsController } from './products.controller.ts'

@Module({
  controllers: [ModelController, ProductsController, CategoriesController, ExportsController, ImportsController],
  providers: [Jobs, { provide: APP_GUARD, useClass: AuthGuard }, { provide: APP_FILTER, useClass: ErrorFilter }]
})
class AppModule {}

/** Routes enregistrées par le serveur, sans le préfixe /v1 : le test de l'OpenAPI les compare à la description. */
export const registeredRoutes: { method: string; url: string }[] = []

/** Application prête à servir (ou à recevoir des requêtes simulées, dans les tests). Toutes les routes sous /v1. */
export async function createApp(): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter({ bodyLimit: 5 * 1024 * 1024 }), {
    logger: ['error', 'warn']
  })
  app.setGlobalPrefix('v1')
  app.getHttpAdapter().getInstance().addHook('onRoute', (r: { method: string | string[]; url: string }) => {
    for (const method of [r.method].flat()) if (method !== 'HEAD') registeredRoutes.push({ method, url: r.url.replace(/^\/v1/, '') })
  })
  // Fichiers d'import : reçus en flux et écrits sur disque, jamais chargés en mémoire. 2 Go au plus.
  app.getHttpAdapter().getInstance().addContentTypeParser(UPLOAD_TYPES, { bodyLimit: 2 * 1024 ** 3 }, (_req, payload, done) => done(null, payload))
  await app.init()
  return app
}
