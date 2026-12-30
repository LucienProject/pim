// Schémas des corps de requête. L'API ne manipule que des codes, jamais d'identifiants internes.
import { z } from 'zod'
import type { CodeFilter } from '../filter.ts'

const Value = z.union([z.string(), z.number(), z.boolean()])
const values = {
  /** Valeurs non traduites, par code d'attribut. null efface. */
  values: z.record(z.string(), Value.nullable()).optional(),
  /** Valeurs traduites, par langue puis par code d'attribut. */
  translations: z.record(z.string(), z.record(z.string(), Value.nullable())).optional()
}

export const ProductCreate = z.strictObject({
  code: z.string().min(1).max(255), type: z.string(), category: z.string().nullable().optional(), ...values
})
export const ProductPatch = z.strictObject({
  category: z.string().nullable().optional(),
  /** Version lue avant modification : 409 si le produit a changé depuis. */
  version: z.number().int().positive().optional(),
  ...values
})

const attr = { attr: z.string(), locale: z.string().optional() }
export const Filter: z.ZodType<CodeFilter> = z.lazy(() => z.union([
  z.strictObject({ all: z.array(Filter) }),
  z.strictObject({ any: z.array(Filter) }),
  z.strictObject({ not: Filter }),
  z.strictObject({ type: z.string() }),
  z.strictObject({ category: z.string() }),
  z.strictObject({ ...attr, op: z.literal('eq'), value: Value }),
  z.strictObject({ ...attr, op: z.literal('in'), value: z.array(Value) }),
  z.strictObject({ ...attr, op: z.literal('between'), min: Value.optional(), max: Value.optional() }),
  z.strictObject({ ...attr, op: z.literal('exists') })
]))
export const Search = z.strictObject({
  filter: Filter.optional(),
  size: z.number().int().min(1).max(1000).optional(),
  /** Curseur renvoyé par la page précédente (`next`). */
  after: z.string().regex(/^\d+$/).optional()
})

const category = {
  parent: z.string().nullable().optional(), position: z.number().int().optional(), active: z.boolean().optional(),
  labels: z.record(z.string(), z.string()).optional(), type: z.string().nullable().optional()
}
export const CategoryCreate = z.strictObject({ code: z.string().regex(/^[A-Za-z0-9_-]{1,150}$/), ...category })
export const CategoryPatch = z.strictObject({ ...category, ...values })

export const ExportStart = z.strictObject({
  format: z.enum(['jsonl', 'csv']).optional(), locales: z.array(z.string()).min(1).optional(), attributes: z.array(z.string()).min(1).optional()
})

export const Page = z.strictObject({
  after: z.string().regex(/^\d+$/).optional(),
  limit: z.coerce.number().int().min(1).max(2000).optional()
})

export const ImportUpload = z.strictObject({
  kind: z.enum(['products', 'categories']).default('products'),
  name: z.string().regex(/\.(csv|txt|xlsx)$/i, 'nom de fichier en .csv ou .xlsx attendu')
})
const Target = z.union([
  z.strictObject({ field: z.enum(['code', 'type', 'category', 'parent', 'position', 'active', 'ignore']) }),
  z.strictObject({ field: z.literal('label'), locale: z.string() }),
  z.strictObject({ attribute: z.string(), locale: z.string().optional() })
])
export const ImportPatch = z.strictObject({
  /** Colonne du fichier -> cible. Remplace toute la correspondance. */
  mapping: z.record(z.string(), Target).optional(),
  options: z.strictObject({
    type: z.string().optional(), emptyValues: z.enum(['ignore', 'erase']).optional(),
    decimalSeparator: z.enum(['.', ',']).optional(), dateFormat: z.enum(['YYYY-MM-DD', 'DD/MM/YYYY', 'MM/DD/YYYY']).optional(),
    separator: z.enum([',', ';', '\t', '|']).optional(), encoding: z.enum(['utf-8', 'windows-1252']).optional()
  }).optional()
})
export const ImportRun = z.strictObject({ dryRun: z.boolean().optional() })
