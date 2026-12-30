import type { PipeTransform } from '@nestjs/common'
import { z } from 'zod'
import { InvalidError } from '../errors.ts'

/** Valide le corps ou les paramètres avec un schéma zod ; un écart donne une 422 lisible. */
export class Zod<T> implements PipeTransform<unknown, T> {
  private readonly schema: z.ZodType<T>
  constructor(schema: z.ZodType<T>) { this.schema = schema }

  transform(value: unknown): T {
    const r = this.schema.safeParse(value)
    if (!r.success) throw new InvalidError(z.prettifyError(r.error))
    return r.data
  }
}
