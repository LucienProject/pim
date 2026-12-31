// Schémas des corps de requête. L'API ne manipule que des codes, jamais d'identifiants internes.
import { z } from 'zod'
import type { CodeFilter } from '../filter.ts'

export const Value = z.union([z.string(), z.number(), z.boolean(), z.array(z.string()).describe('choix multiple : codes de la liste')])
const values = {
  /** Valeurs non traduites, par code d'attribut. null efface. */
  values: z.record(z.string(), Value.nullable()).optional(),
  /** Valeurs traduites, par langue puis par code d'attribut. */
  translations: z.record(z.string(), z.record(z.string(), Value.nullable())).optional()
}

const links = z.record(z.string(), z.array(z.string()).max(1000))
  .describe('par type de lien : codes des produits ou des médias liés, dans l’ordre ; une liste remplace celle du type')
export const ProductCreate = z.strictObject({
  code: z.string().min(1).max(255),
  type: z.string().optional().describe('obligatoire pour un produit ; pour une variante, le type de variante du parent par défaut'),
  category: z.string().nullable().optional(), links: links.optional(),
  parent: z.string().optional().describe('crée une variante de ce produit, en dernière position'),
  active: z.boolean().optional().describe('variantes seulement ; true par défaut'),
  ...values
})
export const ProductPatch = z.strictObject({
  category: z.string().nullable().optional(),
  links: links.optional(),
  parent: z.string().optional().describe('variantes seulement : rattache la variante à un autre produit, en dernière position'),
  active: z.boolean().optional().describe('variantes seulement'),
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
  z.strictObject({
    completeness: z.string(), type: z.string(), locale: z.string(),
    min: z.number().min(0).max(100).optional(), max: z.number().min(0).max(100).optional()
  }).describe('taux d’une complétude du type, en pourcentage, dans une langue'),
  z.strictObject({ ...attr, op: z.literal('eq'), value: Value }),
  z.strictObject({ ...attr, op: z.literal('in'), value: z.array(Value) }),
  z.strictObject({ ...attr, op: z.literal('between'), min: Value.optional(), max: Value.optional() }),
  z.strictObject({ ...attr, op: z.literal('exists') })
]))
export const Search = z.strictObject({
  filter: Filter.optional(),
  kind: z.enum(['product', 'variant', 'all']).optional().describe('produits (par défaut), variantes, ou les deux'),
  size: z.number().int().min(1).max(1000).optional(),
  /** Curseur renvoyé par la page précédente (`next`). */
  after: z.string().regex(/^\d+$/).optional()
})

const category = {
  parent: z.string().nullable().optional(), position: z.number().int().optional(), active: z.boolean().optional(),
  labels: z.record(z.string(), z.string()).optional(), type: z.string().nullable().optional()
}
export const CategoryCreate = z.strictObject({ code: z.string().regex(/^[A-Za-z0-9_-]{1,150}$/), ...category })
export const CategoryPatch = z.strictObject({ ...category, ...values, links: links.optional() })

export const ExportStart = z.strictObject({
  format: z.enum(['jsonl', 'csv']).optional(), locales: z.array(z.string()).min(1).optional(), attributes: z.array(z.string()).min(1).optional()
})

// ---- Modèle de données ----
const dataType = z.enum(['text', 'option', 'options', 'number', 'boolean', 'date']).describe('options = choix multiple dans une liste')
const kind = z.enum(['product', 'category', 'variant', 'value', 'asset'])
const variantType = z.string().nullable().optional().describe('types de produit : type de variante accepté (nature « variant »), ou null')
const Labels = z.record(z.string(), z.string().max(255)).describe('libellé par code de langue')
const Descriptions = z.record(z.string(), z.string().max(4000)).describe('description par code de langue')
const bound = z.union([z.number(), z.string()]).nullable().optional()
export const Rules = z.strictObject({
  maxLength: z.number().int().min(1).nullable().optional().describe('texte'),
  decimals: z.number().int().min(0).max(10).nullable().optional().describe('nombre'),
  min: bound.describe('nombre, ou date AAAA-MM-JJ'), max: bound.describe('nombre, ou date AAAA-MM-JJ')
}).describe('règles de validation, selon le type de données')
export const Option = z.object({ code: z.string(), labels: Labels, descriptions: Descriptions, links: z.record(z.string(), z.array(z.string())).describe("liens par type de lien du type de valeur de l'attribut") })
export const OptionCreate = z.strictObject({ code: z.string(), labels: Labels.optional(), descriptions: Descriptions.optional(), position: z.number().int().min(1).optional(), links: links.optional() })
const codeList = z.string().transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean))
export const OptionExport = z.strictObject({
  format: z.enum(['csv', 'xlsx']).default('csv'),
  attributes: codeList.optional().describe('codes des attributs liste, séparés par des virgules (toutes les listes par défaut)'),
  locales: codeList.optional().describe('langues, séparées par des virgules (toutes par défaut)')
})
export const OptionPatch = z.strictObject({ labels: Labels.optional(), descriptions: Descriptions.optional().describe('remplacent toutes les descriptions'), position: z.number().int().min(1).optional().describe('rang, 1 = première'), links: links.optional().describe('une liste remplace celle du type de lien') })
const Group = z.strictObject({
  code: z.string(), labels: Labels.optional(), parent: z.string().nullable().optional().describe('groupe englobant, trois niveaux au plus sous le type')
})
const CompletenessInput = z.strictObject({
  code: z.string(), labels: Labels.optional(), attributes: z.array(z.string()),
  links: z.array(z.strictObject({ type: z.string(), minimum: z.number().int().min(1) })).optional().describe('nombre minimal de liens par type de lien')
})
const LinkTypeInput = z.strictObject({
  code: z.string(), labels: Labels.optional(), target: z.enum(['product', 'asset']).describe('lien vers des produits ou vers des médias'),
  targetType: z.string().nullable().optional().describe('pour des produits : limité à ce type de produit'),
  maxItems: z.number().int().min(1).nullable().optional()
})
const AttributeEntry = z.union([z.string(), z.strictObject({ code: z.string(), group: z.string().nullable().optional() })])
  .describe('code seul (le groupe ne change pas), ou avec son groupe (null = sans groupe)')
export const LocaleCreate = z.strictObject({ code: z.string(), fallback: z.string().nullable().optional() })
export const LocalePatch = z.strictObject({ fallback: z.string().nullable().optional() })
const valueType = z.string().nullable().optional().describe('type de valeur (nature « value ») : ses types de lien valent pour chaque valeur de la liste')
export const AttributeCreate = z.strictObject({
  code: z.string(), dataType, localizable: z.boolean().optional(), filterable: z.boolean().optional(), labels: Labels.optional(),
  rules: Rules.optional(),
  types: z.array(z.string()).optional().describe('types de document qui portent l’attribut dès sa création'),
  options: z.array(z.strictObject({ code: z.string(), labels: Labels.optional() })).max(10_000).optional().describe('valeurs de la liste (option, options)'),
  valueType
})
export const AttributePatch = z.strictObject({ labels: Labels.optional(), filterable: z.boolean().optional(), rules: Rules.optional(), valueType })
export const DocumentTypeCreate = z.strictObject({
  code: z.string(), kind: kind.optional(), labels: Labels.optional(), variantType, groups: z.array(Group).optional(),
  attributes: z.array(AttributeEntry).max(2000).optional(), completeness: z.array(CompletenessInput).optional(),
  linkTypes: z.array(LinkTypeInput).optional()
})
export const DocumentTypePatch = z.strictObject({
  labels: Labels.optional(),
  variantType: variantType.describe('ne change plus une fois des variantes créées'),
  groups: z.array(Group).optional().describe('liste complète et ordonnée : un groupe absent est supprimé, ses attributs restent sans groupe'),
  attributes: z.array(AttributeEntry).max(2000).optional()
    .describe('liste complète et ordonnée : un attribut absent est retiré du type, et ses valeurs effacées en arrière-plan'),
  completeness: z.array(CompletenessInput).optional().describe('liste complète et ordonnée des complétudes du type'),
  linkTypes: z.array(LinkTypeInput).optional().describe('liste complète et ordonnée : un type de lien absent est supprimé, ses liens retirés des fiches')
})
export const MediaUpload = z.strictObject({
  name: z.string().min(1).max(255).describe('nom du fichier'), code: z.string().optional().describe('code du média ; tiré du nom par défaut'),
  title: z.string().max(255).optional().describe('nom affiché'),
  type: z.string().optional().describe('type de média'), folder: z.string().optional().describe("nœud de l'arbre des médias")
})
export const MediaList = z.strictObject({
  search: z.string().optional().describe('nom, code, nom de fichier, ou étiquette exacte'),
  after: z.string().regex(/^\d+$/).optional(), limit: z.coerce.number().int().min(1).max(500).optional(),
  folder: z.string().optional().describe("nœud de l'arbre des médias, sous-nœuds compris ; « - » = non rangés"),
  tags: codeList.optional().describe('étiquettes séparées par des virgules : toutes requises'),
  type: z.string().optional().describe('type de média ; « - » = sans type')
})
export const MediaExport = z.strictObject({
  format: z.enum(['csv', 'xlsx']).default('csv'),
  search: z.string().optional(), folder: z.string().optional(), tags: codeList.optional(), type: z.string().optional(),
  locales: codeList.optional().describe('langues des attributs traduits, séparées par des virgules (toutes par défaut)'),
  filter: z.string().optional().describe('filtre sur les valeurs, en JSON (syntaxe de POST /media/search)')
    .transform((s, ctx) => {
      if (s === undefined) return undefined
      let json: unknown
      try { json = JSON.parse(s) } catch { ctx.addIssue({ code: 'custom', message: 'filter : JSON attendu' }); return z.NEVER }
      const r = Filter.safeParse(json)
      if (!r.success) { ctx.addIssue({ code: 'custom', message: `filter : ${r.error.issues[0]?.message ?? 'invalide'}` }); return z.NEVER }
      return r.data
    })
})
export const MediaSearch = z.strictObject({
  search: z.string().optional(), folder: z.string().optional(), tags: z.array(z.string()).optional(), type: z.string().optional(),
  filter: Filter.optional().describe('valeurs d’attributs des médias : attr (eq, in, between, exists), all, any, not'),
  after: z.string().regex(/^\d+$/).optional(), limit: z.number().int().min(1).max(500).optional()
})
export const MediaPatch = z.strictObject({
  name: z.string().max(255).nullable().optional(), type: z.string().nullable().optional().describe('les valeurs des attributs que le nouveau type ne porte pas sont retirées'),
  folder: z.string().nullable().optional(), tags: z.array(z.string().max(100)).max(100).optional().describe('remplace les étiquettes saisies (les automatiques restent)'),
  links: links.optional().describe('par type de lien du type de média : une liste remplace celle du type'),
  ...values
})
export const FolderCreate = z.strictObject({
  code: z.string().regex(/^[A-Za-z0-9_-]{1,150}$/), parent: z.string().nullable().optional(), position: z.number().int().optional(), labels: Labels.optional()
})
export const FolderPatch = z.strictObject({ parent: z.string().nullable().optional(), position: z.number().int().optional(), labels: Labels.optional() })

// ---- Utilisateurs ----
const role = z.enum(['admin', 'editor', 'reader'])
const password = z.string().min(10).max(200).describe('10 caractères au moins')
export const Signup = z.strictObject({
  company: z.string().min(1).max(100).describe('nom de la société : le code de l’espace en est tiré'),
  name: z.string().min(1).max(100), email: z.string().max(254), password
})
export const Login = z.strictObject({ email: z.string().max(254), password: z.string().max(200), tenant: z.string().optional() })
export const SwitchTenant = z.strictObject({ tenant: z.string() })
export const PasswordChange = z.strictObject({ current: z.string().max(200), password })
export const PasswordReset = z.strictObject({ email: z.string().max(254) })
export const PasswordResetConfirm = z.strictObject({ token: z.string(), password })
export const AcceptInvitation = z.strictObject({ name: z.string().max(100).optional().describe('pour un nouveau compte'), password })
export const InvitationCreate = z.strictObject({ email: z.string().max(254), role, profile: z.string().nullable().optional() })
export const MemberPatch = z.strictObject({ role: role.optional(), profile: z.string().nullable().optional() })
export const ProfileCreate = z.strictObject({
  code: z.string(), allCategories: z.boolean().optional(), categories: z.array(z.string()).optional().describe('branches, sous-nœuds compris')
})
export const ProfilePatch = z.strictObject({ allCategories: z.boolean().optional(), categories: z.array(z.string()).optional() })
export const TokenCreate = z.strictObject({ name: z.string().min(1).max(100), profile: z.string().nullable().optional() })

export const Page = z.strictObject({
  after: z.string().regex(/^\d+$/).optional(),
  limit: z.coerce.number().int().min(1).max(2000).optional()
})

export const ImportUpload = z.strictObject({
  kind: z.enum(['products', 'categories', 'options', 'media']).default('products'),
  name: z.string().regex(/\.(csv|txt|xlsx)$/i, 'nom de fichier en .csv ou .xlsx attendu')
})
export const Target = z.union([
  z.strictObject({ field: z.enum(['code', 'type', 'category', 'parent', 'position', 'active', 'attribute', 'url', 'file_name', 'name', 'folder', 'tags', 'ignore']) }),
  z.strictObject({ field: z.enum(['label', 'description']), locale: z.string() }).describe('libellé (arborescence, listes) ou description (listes) traduits'),
  z.strictObject({ attribute: z.string(), locale: z.string().optional() }),
  z.strictObject({ link: z.string() }).describe('type de lien : codes liés séparés par « | »')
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

// ---- Réponses. Décrites en zod comme les requêtes : la description OpenAPI et les tests de contrat en dérivent. ----

const storedValues = z.record(z.string(), Value)
const storedTranslations = z.record(z.string(), z.record(z.string(), Value))
const date = z.string().describe('date ISO 8601')

export const Product = z.object({
  code: z.string(), type: z.string(), category: z.string().nullable(), categoryPath: z.string().nullable(),
  version: z.number().int(), updatedAt: date,
  parent: z.string().nullable().describe('produit parent d’une variante ; null pour un produit'),
  position: z.number().int().nullable().describe('variante : position parmi celles du parent'),
  active: z.boolean(), variants: z.number().int().describe('nombre de variantes d’un produit'),
  values: storedValues, translations: storedTranslations,
  links: z.record(z.string(), z.array(z.string())).describe('codes liés, par type de lien'),
  completeness: z.record(z.string(), z.record(z.string(), z.object({
    percent: z.number().int(), missing: z.array(z.string()),
    missingLinks: z.array(z.object({ type: z.string(), have: z.number().int(), need: z.number().int() }))
  }))).describe('par complétude puis par langue : pourcentage rempli, attributs manquants et liens insuffisants')
})
export const VariantPage = z.strictObject({
  offset: z.coerce.number().int().min(0).optional(), limit: z.coerce.number().int().min(1).max(500).optional()
})
export const VariantOrder = z.strictObject({
  codes: z.array(z.string()).max(10_000).describe('variantes à placer en tête, dans cet ordre ; les autres suivent dans leur ordre actuel')
})
export const VariantList = z.object({ total: z.number().int(), items: z.array(Product) })
export const SearchResult = z.object({
  total: z.number().int(),
  items: z.array(z.object({ code: z.string(), version: z.number().int(), category: z.string().nullable(), parent: z.string().nullable() })),
  next: z.string().nullable().describe('à renvoyer dans `after` pour la page suivante ; null à la dernière page')
})
export const Locale = z.object({ code: z.string(), fallback: z.string().nullable() })
export const DocumentTypeSummary = z.object({ code: z.string(), kind, labels: Labels, variantType: z.string().nullable(), attributes: z.number().int() })
const StoredRules = z.object({ maxLength: z.number().int().optional(), decimals: z.number().int().optional(), min: z.union([z.number(), z.string()]).optional(), max: z.union([z.number(), z.string()]).optional() })
export const Attribute = z.object({ code: z.string(), dataType, localizable: z.boolean(), filterable: z.boolean(), labels: Labels, rules: StoredRules, valueType: z.string().nullable() })
export const AttributeDetail = Attribute.extend({ types: z.array(z.string()) })
export const DocumentType = z.object({
  code: z.string(), kind, labels: Labels, variantType: z.string().nullable(),
  groups: z.array(z.object({ code: z.string(), labels: Labels, parent: z.string().nullable() })),
  completeness: z.array(z.object({ code: z.string(), labels: Labels, attributes: z.array(z.string()), links: z.array(z.object({ type: z.string(), minimum: z.number().int() })) })),
  linkTypes: z.array(z.object({
    code: z.string(), labels: Labels, target: z.enum(['product', 'asset']), targetType: z.string().nullable(), maxItems: z.number().int().nullable()
  })),
  attributes: z.array(Attribute.extend({ group: z.string().nullable() }))
})
export const Purge = z.object({
  id: z.number().int(), description: z.string(), status: z.enum(['pending', 'done', 'failed']),
  touched: z.number().int().describe('produits modifiés'), error: z.string().nullable(), createdAt: date, finishedAt: date.nullable()
})
export const AttributePage = z.object({ items: z.array(Attribute), next: z.string().nullable() })
export const Category = z.object({
  code: z.string(), parent: z.string().nullable(), path: z.string(), position: z.number().int(), active: z.boolean(),
  labels: z.record(z.string(), z.string()), type: z.string().nullable(), values: storedValues.optional(), translations: storedTranslations.optional(),
  links: z.record(z.string(), z.array(z.string())).optional().describe('codes liés, par type de lien')
})
export const Channel = z.object({ code: z.string() })
export const Job = z.object({ id: z.number().int(), status: z.literal('queued').describe('confié au worker'), href: z.string() })
export const Export = z.object({
  id: z.number().int(), channel: z.string(), status: z.enum(['queued', 'running', 'done', 'failed']), startedAt: date, finishedAt: date.nullable(),
  report: z.record(z.string(), z.unknown()).nullable().describe('compteurs et durées, ou { error } en cas d’échec'),
  file: z.string().nullable()
})
const RowError = z.object({ line: z.number().int(), column: z.string().optional(), code: z.string().optional(), message: z.string() })
const Counts = z.object({ rows: z.number().int(), created: z.number().int(), updated: z.number().int(), unchanged: z.number().int(), failed: z.number().int() })
export const Import = z.object({
  id: z.number().int(), kind: z.enum(['products', 'categories', 'options', 'media']), fileName: z.string(), format: z.enum(['csv', 'xlsx']),
  status: z.enum(['draft', 'queued', 'running', 'done', 'failed']), dryRun: z.boolean(),
  analysis: z.object({
    header: z.array(z.string()), separator: z.string().optional(), encoding: z.string().optional(),
    samples: z.array(z.array(z.string())), unknown: z.array(z.string())
  }),
  options: ImportPatch.shape.options.unwrap(), mapping: z.record(z.string(), Target), counts: Counts.nullable(), error: z.string().nullable(),
  createdAt: date, startedAt: date.nullable(), finishedAt: date.nullable(), errors: z.array(RowError).optional().describe('50 premières erreurs')
})
export const ImportStarted = Job.extend({ dryRun: z.boolean() })
export const Me = z.object({
  user: z.object({ email: z.string(), name: z.string() }).nullable().describe('null pour un jeton d’API'),
  tenant: z.object({ code: z.string(), name: z.string().nullable() }),
  role, profile: z.string().nullable(),
  tenants: z.array(z.object({ code: z.string(), name: z.string().nullable(), role }))
})
export const InvitationPreview = z.object({ tenant: z.string(), email: z.string(), role, accountExists: z.boolean() })
export const Invitation = z.object({
  id: z.number().int(), email: z.string(), role, profile: z.string().nullable(), expiresAt: date,
  link: z.string().optional().describe('lien à transmettre, rendu à la création seulement')
})
export const Member = z.object({ email: z.string(), name: z.string(), role, profile: z.string().nullable(), since: date })
export const Members = z.object({ members: z.array(Member), invitations: z.array(Invitation) })
export const Profile = z.object({ code: z.string(), allCategories: z.boolean(), categories: z.array(z.string()) })
export const ApiToken = z.object({ name: z.string(), profile: z.string().nullable(), createdAt: date, revokedAt: date.nullable() })
export const ApiTokenCreated = z.object({ name: z.string(), token: z.string().describe('affiché une seule fois') })
export const Asset = z.object({
  code: z.string(), name: z.string().nullable(), fileName: z.string(), mimeType: z.string(), size: z.number().int(), checksum: z.string().describe('SHA-256'),
  width: z.number().int().nullable(), height: z.number().int().nullable(),
  status: z.enum(['processing', 'ready', 'failed']).describe('processing : vignettes en cours de fabrication'), error: z.string().nullable(),
  createdAt: date, file: z.string(), thumbnail: z.string().nullable(),
  type: z.string().nullable().describe('type de média'), folder: z.string().nullable().describe("nœud de l'arbre des médias"),
  tags: z.array(z.string()).describe('étiquettes saisies'),
  autoTags: z.array(z.object({ tag: z.string(), confidence: z.number().nullable() })).describe("étiquettes posées par l'étiqueteur automatique")
})
export const Folder = z.object({ code: z.string(), parent: z.string().nullable(), path: z.string(), position: z.number().int(), labels: Labels, media: z.number().int() })
export const AssetDetail = Asset.extend({
  values: z.record(z.string(), Value), translations: z.record(z.string(), z.record(z.string(), Value)),
  links: z.record(z.string(), z.array(z.string())).describe('liens par type de lien du type de média'),
  usedBy: z.object({ total: z.number().int(), products: z.array(z.object({ product: z.string(), link: z.string() })) })
})
export const AssetPage = z.object({ items: z.array(Asset), next: z.string().nullable() })
export const ApiError = z.object({ error: z.object({ status: z.number().int(), message: z.string() }) })
