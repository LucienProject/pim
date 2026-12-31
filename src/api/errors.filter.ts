import { Catch, HttpException, Logger, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common'
import type { FastifyReply } from 'fastify'
import { ConflictError, ForbiddenError, InvalidError, NotFoundError, TooManyRequestsError, UnauthorizedError } from '../errors.ts'

const DOMAIN = [NotFoundError, InvalidError, ForbiddenError, ConflictError, UnauthorizedError, TooManyRequestsError]
// Codes PostgreSQL : les règles posées en base remontent avec un statut parlant.
const POSTGRES: Record<string, [number, string?]> = {
  '23514': [422], // check_violation : plafonds, feuilles, boucles
  '23505': [409, 'existe déjà'], // unique_violation
  '23503': [409, 'élément encore utilisé ou référence inconnue'], // foreign_key_violation
  '40001': [409, 'conflit d’écriture, réessayer'], // serialization_failure
  '40P01': [409, 'conflit d’écriture, réessayer'] // deadlock_detected
}

/** Réponse d'erreur unique : { "error": { "status", "message" } }. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger('api')

  catch(e: any, host: ArgumentsHost): void {
    const [status, message] = this.describe(e)
    if (status >= 500) this.logger.error(e?.stack ?? String(e))
    host.switchToHttp().getResponse<FastifyReply>().status(status).send({ error: { status, message } })
  }

  private describe(e: any): [number, string] {
    if (DOMAIN.some((k) => e instanceof k)) return [e.status, e.message]
    if (e instanceof HttpException) {
      const r = e.getResponse()
      return [e.getStatus(), typeof r === 'string' ? r : String((r as any).message ?? e.message)]
    }
    const pg = typeof e?.code === 'string' ? POSTGRES[e.code] : undefined
    if (pg) return [pg[0], pg[1] ? `${pg[1]} : ${e.detail ?? e.message}` : e.message]
    // Erreurs Fastify (JSON mal formé, corps trop gros…).
    if (Number.isInteger(e?.statusCode) && e.statusCode < 500) return [e.statusCode, e.message]
    return [500, 'erreur interne']
  }
}
