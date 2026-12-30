import 'reflect-metadata'
import { Module } from '@nestjs/common'
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { AuthGuard } from './auth.guard.ts'
import { CategoriesController } from './categories.controller.ts'
import { ErrorFilter } from './errors.filter.ts'
import { ExportJobs, ExportsController } from './exports.controller.ts'
import { ModelController } from './model.controller.ts'
import { ProductsController } from './products.controller.ts'

@Module({
  controllers: [ModelController, ProductsController, CategoriesController, ExportsController],
  providers: [ExportJobs, { provide: APP_GUARD, useClass: AuthGuard }, { provide: APP_FILTER, useClass: ErrorFilter }]
})
class AppModule {}

/** Application prête à servir (ou à recevoir des requêtes simulées, dans les tests). Toutes les routes sous /v1. */
export async function createApp(): Promise<NestFastifyApplication> {
  const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter({ bodyLimit: 5 * 1024 * 1024 }), {
    logger: ['error', 'warn']
  })
  app.setGlobalPrefix('v1')
  await app.init()
  return app
}
