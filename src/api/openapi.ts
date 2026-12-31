// Description OpenAPI 3.1 de l'API, produite à partir des schémas zod (src/api/schemas.ts).
// Chaque route du serveur doit figurer ici : un test le vérifie dans les deux sens.
import { z } from 'zod'
import * as S from './schemas.ts'

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete'
type Body = z.ZodType | 'file'
/** Réponse : un schéma JSON, null (pas de contenu), ou un fichier. */
type Response = z.ZodType | null | 'zip' | 'csv' | 'binary'
export type Route = {
  method: Method; path: string; summary: string; tag: string; public?: true
  query?: z.ZodObject; body?: Body; responses: Record<number, Response>
}

const P = {
  product: { name: 'code', description: 'code produit' },
  category: { name: 'code', description: 'code du nœud' },
  type: { name: 'code', description: 'code du type de document' },
  channel: { name: 'channel', description: 'code du canal' },
  id: { name: 'id', description: 'numéro' },
  email: { name: 'email', description: 'email du membre' },
  token: { name: 'token', description: "jeton reçu dans le lien d'invitation" },
  name: { name: 'name', description: 'nom du jeton' },
  option: { name: 'option', description: 'code de la valeur' },
  size: { name: 'size', description: 'small (200 px) ou medium (800 px)' }
}

export const ROUTES: Route[] = [
  { method: 'get', path: '/health', summary: 'Santé du service', tag: 'Service', public: true, responses: { 200: z.object({ status: z.literal('ok') }) } },
  { method: 'get', path: '/openapi.json', summary: 'Cette description', tag: 'Service', public: true, responses: { 200: z.record(z.string(), z.unknown()) } },

  { method: 'post', path: '/auth/signup', summary: 'Créer un espace et son administrateur (ouvre la session)', tag: 'Utilisateurs', public: true, body: S.Signup, responses: { 201: S.Me, 409: S.ApiError, 422: S.ApiError, 429: S.ApiError } },
  { method: 'post', path: '/auth/login', summary: 'Se connecter (cookie de session)', tag: 'Utilisateurs', public: true, body: S.Login, responses: { 200: S.Me, 401: S.ApiError, 403: S.ApiError, 422: S.ApiError, 429: S.ApiError } },
  { method: 'post', path: '/auth/logout', summary: 'Se déconnecter', tag: 'Utilisateurs', public: true, responses: { 204: null } },
  { method: 'get', path: '/auth/me', summary: 'Utilisateur (ou jeton) et espaces', tag: 'Utilisateurs', responses: { 200: S.Me } },
  { method: 'post', path: '/auth/switch', summary: "Changer d'espace", tag: 'Utilisateurs', body: S.SwitchTenant, responses: { 200: S.Me, 403: S.ApiError } },
  { method: 'post', path: '/auth/password', summary: 'Changer son mot de passe', tag: 'Utilisateurs', body: S.PasswordChange, responses: { 204: null, 403: S.ApiError, 422: S.ApiError } },
  { method: 'post', path: '/auth/password-reset', summary: 'Demander un lien de réinitialisation', tag: 'Utilisateurs', public: true, body: S.PasswordReset, responses: { 202: z.object({ status: z.literal('sent') }), 422: S.ApiError, 429: S.ApiError } },
  { method: 'post', path: '/auth/password-reset/confirm', summary: 'Choisir un nouveau mot de passe', tag: 'Utilisateurs', public: true, body: S.PasswordResetConfirm, responses: { 204: null, 422: S.ApiError } },
  { method: 'get', path: '/auth/invitations/{token}', summary: 'Lire une invitation', tag: 'Utilisateurs', public: true, responses: { 200: S.InvitationPreview, 404: S.ApiError } },
  { method: 'post', path: '/auth/invitations/{token}/accept', summary: 'Accepter une invitation (ouvre la session)', tag: 'Utilisateurs', public: true, body: S.AcceptInvitation, responses: { 200: S.Me, 401: S.ApiError, 404: S.ApiError, 422: S.ApiError } },
  { method: 'get', path: '/users', summary: 'Membres et invitations en attente', tag: 'Utilisateurs', responses: { 200: S.Members, 403: S.ApiError } },
  { method: 'post', path: '/users/invitations', summary: 'Inviter une personne', tag: 'Utilisateurs', body: S.InvitationCreate, responses: { 201: S.Invitation, 403: S.ApiError, 409: S.ApiError, 422: S.ApiError } },
  { method: 'delete', path: '/users/invitations/{id}', summary: 'Annuler une invitation', tag: 'Utilisateurs', responses: { 204: null, 403: S.ApiError, 404: S.ApiError } },
  { method: 'patch', path: '/users/{email}', summary: "Changer le rôle ou le profil d'un membre", tag: 'Utilisateurs', body: S.MemberPatch, responses: { 200: S.Member, 403: S.ApiError, 404: S.ApiError, 409: S.ApiError, 422: S.ApiError } },
  { method: 'delete', path: '/users/{email}', summary: "Retirer un membre de l'espace", tag: 'Utilisateurs', responses: { 204: null, 403: S.ApiError, 404: S.ApiError, 409: S.ApiError } },
  { method: 'get', path: '/profiles', summary: "Profils d'accès (branches)", tag: 'Utilisateurs', responses: { 200: z.array(S.Profile), 403: S.ApiError } },
  { method: 'post', path: '/profiles', summary: "Créer un profil d'accès", tag: 'Utilisateurs', body: S.ProfileCreate, responses: { 201: S.Profile, 403: S.ApiError, 409: S.ApiError, 422: S.ApiError } },
  { method: 'patch', path: '/profiles/{code}', summary: "Modifier un profil d'accès", tag: 'Utilisateurs', body: S.ProfilePatch, responses: { 200: S.Profile, 403: S.ApiError, 404: S.ApiError, 422: S.ApiError } },
  { method: 'delete', path: '/profiles/{code}', summary: "Supprimer un profil d'accès inutilisé", tag: 'Utilisateurs', responses: { 204: null, 403: S.ApiError, 404: S.ApiError, 409: S.ApiError } },
  { method: 'get', path: '/tokens', summary: "Jetons d'API", tag: 'Utilisateurs', responses: { 200: z.array(S.ApiToken), 403: S.ApiError } },
  { method: 'post', path: '/tokens', summary: "Créer un jeton d'API", tag: 'Utilisateurs', body: S.TokenCreate, responses: { 201: S.ApiTokenCreated, 403: S.ApiError, 409: S.ApiError, 422: S.ApiError } },
  { method: 'delete', path: '/tokens/{name}', summary: "Révoquer un jeton d'API", tag: 'Utilisateurs', responses: { 204: null, 403: S.ApiError, 404: S.ApiError } },

  { method: 'get', path: '/locales', summary: 'Langues du client', tag: 'Modèle', responses: { 200: z.array(S.Locale) } },
  { method: 'post', path: '/locales', summary: 'Ajouter une langue', tag: 'Modèle', body: S.LocaleCreate, responses: { 201: S.Locale, 403: S.ApiError, 409: S.ApiError, 422: S.ApiError } },
  { method: 'patch', path: '/locales/{code}', summary: 'Changer la langue de repli', tag: 'Modèle', body: S.LocalePatch, responses: { 200: S.Locale, 403: S.ApiError, 404: S.ApiError, 422: S.ApiError } },
  { method: 'delete', path: '/locales/{code}', summary: 'Supprimer une langue (valeurs effacées en arrière-plan)', tag: 'Modèle', responses: { 204: null, 403: S.ApiError, 404: S.ApiError, 409: S.ApiError } },
  { method: 'get', path: '/document-types', summary: 'Types de document', tag: 'Modèle', responses: { 200: z.array(S.DocumentTypeSummary) } },
  { method: 'post', path: '/document-types', summary: 'Créer un type de document', tag: 'Modèle', body: S.DocumentTypeCreate, responses: { 201: S.DocumentType, 403: S.ApiError, 409: S.ApiError, 422: S.ApiError } },
  { method: 'get', path: '/document-types/{code}', summary: 'Type de document et ses attributs', tag: 'Modèle', responses: { 200: S.DocumentType, 404: S.ApiError } },
  { method: 'patch', path: '/document-types/{code}', summary: 'Modifier un type : libellés, attributs et leur ordre', tag: 'Modèle', body: S.DocumentTypePatch, responses: { 200: S.DocumentType, 403: S.ApiError, 404: S.ApiError, 409: S.ApiError, 422: S.ApiError } },
  { method: 'delete', path: '/document-types/{code}', summary: 'Supprimer un type inutilisé', tag: 'Modèle', responses: { 204: null, 403: S.ApiError, 404: S.ApiError, 409: S.ApiError } },
  { method: 'get', path: '/attributes', summary: 'Attributs, par pages', tag: 'Modèle', query: S.Page, responses: { 200: S.AttributePage } },
  { method: 'post', path: '/attributes', summary: 'Créer un attribut', tag: 'Modèle', body: S.AttributeCreate, responses: { 201: S.AttributeDetail, 403: S.ApiError, 409: S.ApiError, 422: S.ApiError } },
  { method: 'get', path: '/attributes/{code}', summary: 'Lire un attribut et ses types', tag: 'Modèle', responses: { 200: S.AttributeDetail, 404: S.ApiError } },
  { method: 'patch', path: '/attributes/{code}', summary: 'Modifier les libellés ou le caractère filtrable', tag: 'Modèle', body: S.AttributePatch, responses: { 200: S.AttributeDetail, 403: S.ApiError, 404: S.ApiError, 422: S.ApiError } },
  { method: 'delete', path: '/attributes/{code}', summary: 'Supprimer un attribut (valeurs effacées en arrière-plan)', tag: 'Modèle', responses: { 204: null, 403: S.ApiError, 404: S.ApiError, 409: S.ApiError } },
  { method: 'get', path: '/value-lists/export', summary: 'Télécharger les listes de valeurs (format de leur import)', tag: 'Modèle', query: S.OptionExport, responses: { 200: 'csv', 404: S.ApiError, 422: S.ApiError } },
  { method: 'get', path: '/attributes/{code}/options', summary: "Valeurs d'une liste", tag: 'Modèle', responses: { 200: z.array(S.Option), 404: S.ApiError, 422: S.ApiError } },
  { method: 'post', path: '/attributes/{code}/options', summary: 'Ajouter une valeur à la liste', tag: 'Modèle', body: S.OptionCreate, responses: { 201: S.Option, 403: S.ApiError, 404: S.ApiError, 409: S.ApiError, 422: S.ApiError } },
  { method: 'patch', path: '/attributes/{code}/options/{option}', summary: 'Renommer ou déplacer une valeur', tag: 'Modèle', body: S.OptionPatch, responses: { 200: S.Option, 403: S.ApiError, 404: S.ApiError, 422: S.ApiError } },
  { method: 'delete', path: '/attributes/{code}/options/{option}', summary: 'Supprimer une valeur (effacée des fiches en arrière-plan)', tag: 'Modèle', responses: { 204: null, 403: S.ApiError, 404: S.ApiError, 422: S.ApiError } },
  { method: 'get', path: '/purges', summary: 'Effacements de valeurs en cours et récents', tag: 'Modèle', responses: { 200: z.array(S.Purge), 403: S.ApiError } },
  { method: 'get', path: '/channels', summary: 'Canaux', tag: 'Modèle', responses: { 200: z.array(S.Channel) } },

  { method: 'post', path: '/products/search', summary: 'Rechercher des produits', tag: 'Produits', body: S.Search, responses: { 200: S.SearchResult, 422: S.ApiError } },
  { method: 'post', path: '/products', summary: 'Créer un produit', tag: 'Produits', body: S.ProductCreate, responses: { 201: S.Product, 409: S.ApiError, 422: S.ApiError } },
  { method: 'get', path: '/products/{code}', summary: 'Lire un produit', tag: 'Produits', responses: { 200: S.Product, 404: S.ApiError } },
  { method: 'patch', path: '/products/{code}', summary: 'Modifier un produit', tag: 'Produits', body: S.ProductPatch, responses: { 200: S.Product, 403: S.ApiError, 404: S.ApiError, 409: S.ApiError, 422: S.ApiError } },
  { method: 'delete', path: '/products/{code}', summary: 'Supprimer un produit et ses variantes, ou une variante', tag: 'Produits', responses: { 204: null, 404: S.ApiError } },
  { method: 'get', path: '/products/{code}/variants', summary: "Variantes d'un produit, dans l'ordre", tag: 'Produits', query: S.VariantPage, responses: { 200: S.VariantList, 404: S.ApiError, 422: S.ApiError } },
  { method: 'put', path: '/products/{code}/variants/order', summary: "Réordonner les variantes d'un produit", tag: 'Produits', body: S.VariantOrder, responses: { 200: z.array(z.string()), 404: S.ApiError, 422: S.ApiError } },

  { method: 'get', path: '/categories', summary: "Nœuds de l'arborescence interne", tag: 'Arborescence', responses: { 200: z.array(S.Category) } },
  { method: 'post', path: '/categories', summary: 'Créer un nœud', tag: 'Arborescence', body: S.CategoryCreate, responses: { 201: S.Category, 403: S.ApiError, 409: S.ApiError, 422: S.ApiError } },
  { method: 'get', path: '/categories/{code}', summary: 'Lire un nœud et ses attributs', tag: 'Arborescence', responses: { 200: S.Category, 404: S.ApiError } },
  { method: 'patch', path: '/categories/{code}', summary: 'Modifier ou déplacer un nœud', tag: 'Arborescence', body: S.CategoryPatch, responses: { 200: S.Category, 403: S.ApiError, 404: S.ApiError, 422: S.ApiError } },
  { method: 'delete', path: '/categories/{code}', summary: 'Supprimer un nœud vide', tag: 'Arborescence', responses: { 204: null, 403: S.ApiError, 409: S.ApiError } },

  { method: 'post', path: '/media', summary: 'Ajouter un fichier à la médiathèque', tag: 'Médias', query: S.MediaUpload, body: 'file', responses: { 201: S.Asset, 409: S.ApiError, 422: S.ApiError } },
  { method: 'get', path: '/media', summary: 'Médias, du plus récent au plus ancien', tag: 'Médias', query: S.MediaList, responses: { 200: S.AssetPage } },
  { method: 'get', path: '/media/export', summary: 'Exporter les médias au format de leur import (CSV ou Excel)', tag: 'Médias', query: S.MediaExport, responses: { 200: 'csv', 422: S.ApiError } },
  { method: 'post', path: '/media/search', summary: 'Chercher des médias, y compris sur leurs valeurs d’attributs', tag: 'Médias', body: S.MediaSearch, responses: { 200: S.AssetPage, 422: S.ApiError } },
  { method: 'get', path: '/media/{code}', summary: 'Lire un média et ses produits', tag: 'Médias', responses: { 200: S.AssetDetail, 404: S.ApiError } },
  { method: 'patch', path: '/media/{code}', summary: 'Modifier un média : nom, type, nœud, étiquettes, valeurs', tag: 'Médias', body: S.MediaPatch, responses: { 200: S.Asset, 403: S.ApiError, 404: S.ApiError, 422: S.ApiError } },
  { method: 'delete', path: '/media/{code}', summary: 'Supprimer un média (retiré des fiches)', tag: 'Médias', responses: { 204: null, 403: S.ApiError, 404: S.ApiError } },
  { method: 'get', path: '/media/{code}/file', summary: 'Télécharger le fichier', tag: 'Médias', responses: { 200: 'binary', 404: S.ApiError } },
  { method: 'get', path: '/media-folders', summary: "Arbre des médias, parents avant enfants", tag: 'Médias', responses: { 200: z.array(S.Folder) } },
  { method: 'post', path: '/media-folders', summary: "Créer un nœud de l'arbre des médias", tag: 'Médias', body: S.FolderCreate, responses: { 201: S.Folder, 403: S.ApiError, 409: S.ApiError, 422: S.ApiError } },
  { method: 'patch', path: '/media-folders/{code}', summary: 'Renommer ou déplacer un nœud', tag: 'Médias', body: S.FolderPatch, responses: { 200: S.Folder, 403: S.ApiError, 404: S.ApiError, 422: S.ApiError } },
  { method: 'delete', path: '/media-folders/{code}', summary: 'Supprimer un nœud vide', tag: 'Médias', responses: { 204: null, 403: S.ApiError, 404: S.ApiError, 409: S.ApiError } },
  { method: 'get', path: '/media/{code}/thumbnail/{size}', summary: 'Vignette WebP', tag: 'Médias', responses: { 200: 'binary', 404: S.ApiError, 409: S.ApiError } },

  { method: 'post', path: '/channels/{channel}/exports', summary: "Lancer l'export d'un canal", tag: 'Exports', body: S.ExportStart, responses: { 202: S.Job, 403: S.ApiError, 404: S.ApiError } },
  { method: 'get', path: '/exports', summary: 'Exports récents', tag: 'Exports', responses: { 403: S.ApiError, 200: z.array(S.Export) } },
  { method: 'get', path: '/exports/{id}', summary: "Suivre un export", tag: 'Exports', responses: { 403: S.ApiError, 200: S.Export, 404: S.ApiError } },
  { method: 'get', path: '/exports/{id}/file', summary: "Télécharger l'archive", tag: 'Exports', responses: { 403: S.ApiError, 200: 'zip', 404: S.ApiError, 409: S.ApiError } },

  { method: 'post', path: '/imports', summary: 'Déposer un fichier à importer', tag: 'Imports', query: S.ImportUpload, body: 'file', responses: { 403: S.ApiError, 201: S.Import, 422: S.ApiError } },
  { method: 'get', path: '/imports', summary: 'Imports récents', tag: 'Imports', responses: { 403: S.ApiError, 200: z.array(S.Import) } },
  { method: 'get', path: '/imports/{id}', summary: 'Suivre un import', tag: 'Imports', responses: { 403: S.ApiError, 200: S.Import, 404: S.ApiError } },
  { method: 'patch', path: '/imports/{id}', summary: 'Corriger la correspondance ou les options', tag: 'Imports', body: S.ImportPatch, responses: { 403: S.ApiError, 200: S.Import, 409: S.ApiError, 422: S.ApiError } },
  { method: 'post', path: '/imports/{id}/run', summary: "Lancer l'import (ou la vérification)", tag: 'Imports', body: S.ImportRun, responses: { 403: S.ApiError, 202: S.ImportStarted, 409: S.ApiError, 422: S.ApiError } },
  { method: 'get', path: '/imports/{id}/errors', summary: "Rapport d'erreurs complet", tag: 'Imports', responses: { 403: S.ApiError, 200: 'csv', 404: S.ApiError } }
]

/** Schémas nommés dans components.schemas ; les autres sont décrits sur place. */
const NAMED: Record<string, z.ZodType> = {
  Value: S.Value, Filter: S.Filter, Product: S.Product, ProductCreate: S.ProductCreate, ProductPatch: S.ProductPatch,
  Search: S.Search, SearchResult: S.SearchResult, Locale: S.Locale, DocumentTypeSummary: S.DocumentTypeSummary,
  Attribute: S.Attribute, AttributeDetail: S.AttributeDetail, AttributeCreate: S.AttributeCreate, AttributePatch: S.AttributePatch,
  LocaleCreate: S.LocaleCreate, LocalePatch: S.LocalePatch, DocumentTypeCreate: S.DocumentTypeCreate, DocumentTypePatch: S.DocumentTypePatch,
  Purge: S.Purge, Folder: S.Folder, DocumentType: S.DocumentType, Asset: S.Asset, AssetDetail: S.AssetDetail, AssetPage: S.AssetPage, Rules: S.Rules, Option: S.Option, OptionCreate: S.OptionCreate, OptionPatch: S.OptionPatch, AttributePage: S.AttributePage, Category: S.Category,
  CategoryCreate: S.CategoryCreate, CategoryPatch: S.CategoryPatch, Channel: S.Channel, Job: S.Job, ExportStart: S.ExportStart,
  Export: S.Export, Import: S.Import, ImportPatch: S.ImportPatch, ImportRun: S.ImportRun, ImportStarted: S.ImportStarted,
  ImportTarget: S.Target, ApiError: S.ApiError, Me: S.Me, Signup: S.Signup, Login: S.Login, Invitation: S.Invitation,
  InvitationPreview: S.InvitationPreview, Member: S.Member, Members: S.Members, Profile: S.Profile, ApiToken: S.ApiToken
}

/** Réponses complètes d'une route : celles déclarées, plus 400 (JSON mal formé) et 401 (jeton), communes à toutes. */
export function responsesOf(r: Route): Record<number, Response> {
  const all: Record<number, Response> = { ...r.responses }
  if (r.body && r.body !== 'file') all[400] = S.ApiError
  if (!r.public) all[401] = S.ApiError
  return all
}

let cached: object | undefined

const DESCRIPTIONS: Record<number, string> = {
  400: 'Corps JSON mal formé', 401: 'Non authentifié : session, jeton ou identifiants invalides', 403: 'Interdit à ce rôle ou à ce profil',
  404: 'Introuvable', 409: 'Conflit : doublon, élément utilisé, version périmée ou tâche en cours', 422: 'Données ou règle refusées',
  429: 'Trop de tentatives'
}

const operationId = (r: Route) =>
  `${r.method}${r.path.replace(/\{(\w+)\}/g, 'By_$1').replace(/[^a-zA-Z0-9_]+(.)?/g, (_, c: string | undefined) => c?.toUpperCase() ?? '')}`

export function openApiDocument(): object {
  if (cached) return cached
  // Tous les schémas JSON des routes deviennent des composants : nommés (NAMED), ou d'après la route.
  const registry = z.registry<{ id: string }>()
  const ids = new Map<z.ZodType, string>()
  const name = (schema: z.ZodType, id: string) => { if (!ids.has(schema)) { ids.set(schema, id); registry.add(schema, { id }) } }
  for (const [id, schema] of Object.entries(NAMED)) name(schema, id)
  for (const r of ROUTES) {
    if (r.body && r.body !== 'file') name(r.body, `${operationId(r)}Body`)
    for (const [status, res] of Object.entries(r.responses)) if (res && typeof res !== 'string') name(res, `${operationId(r)}${status}`)
  }
  const ref = (id: string) => `#/components/schemas/${id}`
  const { schemas } = z.toJSONSchema(registry, { uri: ref, io: 'input' }) as { schemas: Record<string, any> }
  for (const s of Object.values(schemas)) { delete s.$schema; delete s.$id }
  const json = (s: z.ZodType) => ({ $ref: ref(ids.get(s)!) })
  /** Paramètre de requête : schéma simple, décrit sur place. */
  const inline = (s: z.ZodType) => { const { $schema, ...rest } = z.toJSONSchema(s, { io: 'input' }) as any; return rest }

  const paths: Record<string, Record<string, object>> = {}
  for (const r of ROUTES) {
    const params = [...r.path.matchAll(/\{(\w+)\}/g)].map(([, name]) => {
      const p = Object.values(P).find((x) => x.name === name)!
      return { name, in: 'path', required: true, description: p.description, schema: name === 'id' ? { type: 'integer' } : { type: 'string' } }
    })
    const query = r.query ? Object.entries(r.query.shape).map(([name, s]) => ({
      name, in: 'query', required: !(s as z.ZodType).safeParse(undefined).success, schema: inline(s as z.ZodType)
    })) : []
    const body = r.body === undefined ? undefined : r.body === 'file'
      ? { required: true, content: Object.fromEntries(['text/csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/octet-stream', 'image/*', 'application/pdf']
          .map((t) => [t, { schema: { type: 'string', format: 'binary' } }])) }
      : { required: true, content: { 'application/json': { schema: json(r.body) } } }
    const responses: Record<string, object> = Object.fromEntries(Object.entries(responsesOf(r)).map(([status, res]) => [status,
      res === null ? { description: 'Sans contenu' }
      : res === 'zip' ? { description: 'Archive ZIP', content: { 'application/zip': { schema: { type: 'string', format: 'binary' } } } }
      : res === 'csv' ? { description: 'Fichier CSV', content: { 'text/csv': { schema: { type: 'string' } } } }
      : res === 'binary' ? { description: 'Fichier', content: { '*/*': { schema: { type: 'string', format: 'binary' } } } }
      : { description: DESCRIPTIONS[Number(status)] ?? 'Succès', content: { 'application/json': { schema: json(res) } } }]))
    ;(paths[r.path] ??= {})[r.method] = {
      summary: r.summary, tags: [r.tag], operationId: operationId(r),
      ...(r.public ? { security: [] } : {}),
      ...(params.length || query.length ? { parameters: [...params, ...query] } : {}),
      ...(body ? { requestBody: body } : {}),
      responses
    }
  }
  cached = {
    openapi: '3.1.0',
    info: { title: 'API PIM', version: '1', description: 'API publique du PIM. Toutes les données sont désignées par leur code, jamais par un identifiant interne.' },
    servers: [{ url: '/v1' }],
    components: { schemas, securitySchemes: {
      jeton: { type: 'http', scheme: 'bearer', description: "Jeton d'API, créé par un administrateur ou par `node src/cli.ts token`" },
      session: { type: 'apiKey', in: 'cookie', name: 'pim_session', description: "Session du navigateur (POST /auth/login). Les écritures exigent l'en-tête x-pim-csrf: 1." }
    } },
    security: [{ jeton: [] }, { session: [] }],
    paths
  }
  return cached
}
