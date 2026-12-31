// Modèle de données d'un client (langues, attributs, types de document), lu et modifié par code.
import type pg from 'pg'
import { withTenant, type Tenant } from './db.ts'
import { ConflictError, InvalidError, NotFoundError } from './errors.ts'
import { loadModel, type DataType, type Model } from './model.ts'

export type Labels = Record<string, string>
export type LocaleView = { code: string; fallback: string | null }
export type AttributeView = { code: string; dataType: DataType; localizable: boolean; filterable: boolean; labels: Labels }
export type DocumentTypeView = { code: string; kind: 'product' | 'category'; labels: Labels; attributes: AttributeView[] }

const ATTRIBUTE = `a.code, a.data_type AS "dataType", a.localizable, a.filterable, a.labels`
const CODE = /^[A-Za-z][A-Za-z0-9_]{0,99}$/
const LOCALE_CODE = /^[a-z]{2,3}(_[A-Z][A-Za-z0-9]{1,7})?$/
/** Noms de colonnes réservés par l'import : un attribut ne peut pas les porter. */
const RESERVED = new Set(['code', 'type', 'category', 'parent', 'position', 'active', 'label', 'ignore'])

// ---- Lecture ----

export async function listLocales(t: Tenant): Promise<LocaleView[]> {
  return withTenant(t, async (c) => (await c.query<LocaleView>(
    `SELECT l.code, f.code AS fallback FROM locale l LEFT JOIN locale f ON f.id = l.fallback_id ORDER BY l.id`)).rows)
}

export async function listDocumentTypes(t: Tenant) {
  return withTenant(t, async (c) => (await c.query<{ code: string; kind: string; labels: Labels; attributes: number }>(
    `SELECT d.code, d.kind, d.labels, count(a.attribute_id)::int AS attributes FROM document_type d
     LEFT JOIN document_type_attribute a ON a.document_type_id = d.id GROUP BY d.id ORDER BY d.id`)).rows)
}

export async function getDocumentType(t: Tenant, code: string): Promise<DocumentTypeView> {
  return withTenant(t, (c) => readType(c, code))
}

async function readType(c: pg.ClientBase, code: string): Promise<DocumentTypeView> {
  const { rows: [d] } = await c.query<{ id: number; code: string; kind: 'product' | 'category'; labels: Labels }>(
    'SELECT id, code, kind, labels FROM document_type WHERE code = $1', [code])
  if (!d) throw new NotFoundError(`type de document « ${code} » introuvable`)
  const { rows } = await c.query<AttributeView>(
    `SELECT ${ATTRIBUTE} FROM document_type_attribute t
     JOIN attribute a ON a.id = t.attribute_id WHERE t.document_type_id = $1 ORDER BY t.position, a.id`, [d.id])
  return { code: d.code, kind: d.kind, labels: d.labels, attributes: rows }
}

/** Attributs du client par pages, dans l'ordre de création. */
export async function listAttributes(t: Tenant, after = 0, limit = 500) {
  return withTenant(t, async (c) => {
    const { rows } = await c.query<AttributeView & { id: number }>(
      `SELECT a.id, ${ATTRIBUTE} FROM attribute a WHERE a.id > $1 ORDER BY a.id LIMIT $2`, [after, limit])
    return { items: rows.map(({ id, ...a }) => a), next: rows.length === limit ? String(rows.at(-1)!.id) : null }
  })
}

/** Un attribut et les types qui le portent. */
export async function getAttribute(t: Tenant, code: string): Promise<AttributeView & { types: string[] }> {
  return withTenant(t, (c) => readAttribute(c, code))
}

async function readAttribute(c: pg.ClientBase, code: string): Promise<AttributeView & { types: string[] }> {
  const { rows: [a] } = await c.query<AttributeView & { types: string[] }>(
    `SELECT ${ATTRIBUTE}, array(SELECT d.code FROM document_type_attribute l JOIN document_type d ON d.id = l.document_type_id
                                WHERE l.attribute_id = a.id ORDER BY d.id) AS types
     FROM attribute a WHERE a.code = $1`, [code])
  if (!a) throw new NotFoundError(`attribut « ${code} » introuvable`)
  return a
}

// ---- Langues ----
// Une seule langue de repli, sans chaîne : une langue de repli n'en a pas elle-même. C'est ce qu'appliquent
// la lecture des valeurs (localized) et les exports.

export async function createLocale(t: Tenant, input: { code: string; fallback?: string | null }): Promise<LocaleView> {
  return editModel(t, async (c, model) => {
    if (!LOCALE_CODE.test(input.code)) throw new InvalidError(`code de langue « ${input.code} » invalide (ex. fr_FR)`)
    if (model.byCode.locales.has(input.code)) throw new ConflictError(`la langue « ${input.code} » existe déjà`)
    const fallback = fallbackOf(model, input.code, input.fallback ?? null)
    await c.query('INSERT INTO locale (code, fallback_id) VALUES ($1, $2)', [input.code, fallback])
    return { code: input.code, fallback: input.fallback ?? null }
  })
}

export async function patchLocale(t: Tenant, code: string, patch: { fallback?: string | null }): Promise<LocaleView> {
  return editModel(t, async (c, model) => {
    const l = model.byCode.locales.get(code)
    if (!l) throw new NotFoundError(`langue « ${code} » introuvable`)
    if (patch.fallback !== undefined) {
      if (patch.fallback !== null && [...model.locales.values()].some((x) => x.fallback_id === l.id)) {
        throw new InvalidError(`« ${code} » sert de langue de repli : elle ne peut pas en avoir une elle-même`)
      }
      await c.query('UPDATE locale SET fallback_id = $2 WHERE id = $1', [l.id, fallbackOf(model, code, patch.fallback)])
    }
    const fallback = patch.fallback === undefined ? l.fallback_id : patch.fallback
    return { code, fallback: typeof fallback === 'number' ? model.locales.get(fallback)!.code : fallback }
  })
}

/**
 * Supprime une langue. Ses valeurs sont effacées ensuite, par lots (value_purge) ; les langues qui s'y
 * repliaient n'ont plus de repli, et ses libellés disparaissent des attributs, types et nœuds.
 */
export async function deleteLocale(t: Tenant, code: string): Promise<void> {
  await editModel(t, async (c, model) => {
    const l = model.byCode.locales.get(code)
    if (!l) throw new NotFoundError(`langue « ${code} » introuvable`)
    await assertUnfiltered(c, 'locale', l.id, `la langue « ${code} »`)
    await c.query('UPDATE locale SET fallback_id = NULL WHERE fallback_id = $1', [l.id])
    for (const table of ['attribute', 'document_type', 'category', 'channel_node']) {
      await c.query(`UPDATE ${table} SET labels = labels - $1::text WHERE labels ? $1`, [code])
    }
    await c.query('DELETE FROM locale WHERE id = $1', [l.id])
    await c.query('INSERT INTO value_purge (locale_id, description) VALUES ($1, $2)', [l.id, `valeurs en « ${code} »`])
  })
}

function fallbackOf(model: Model, code: string, fallback: string | null): number | null {
  if (fallback === null) return null
  const f = model.byCode.locales.get(fallback)
  if (!f) throw new InvalidError(`langue de repli « ${fallback} » inconnue`)
  if (fallback === code) throw new InvalidError('une langue ne peut pas se replier sur elle-même')
  if (f.fallback_id !== null) throw new InvalidError(`« ${fallback} » a elle-même une langue de repli : choisissez une langue sans repli`)
  return f.id
}

// ---- Attributs ----

export type AttributeInput = {
  code: string; dataType: DataType; localizable?: boolean; filterable?: boolean; labels?: Labels
  /** Types de document qui portent l'attribut dès sa création, en dernière position. */
  types?: string[]
}
export type AttributePatch = { labels?: Labels; filterable?: boolean }

export async function createAttribute(t: Tenant, input: AttributeInput): Promise<AttributeView & { types: string[] }> {
  return editModel(t, async (c, model) => {
    if (!CODE.test(input.code)) throw new InvalidError(`code d'attribut « ${input.code} » invalide : lettres, chiffres et _, en commençant par une lettre`)
    if (RESERVED.has(input.code.toLowerCase())) throw new InvalidError(`« ${input.code} » est réservé par l'import`)
    if ([...model.byCode.attributes.keys()].some((k) => k.toLowerCase() === input.code.toLowerCase())) {
      throw new ConflictError(`l'attribut « ${input.code} » existe déjà`)
    }
    const types = (input.types ?? []).map((code) => {
      const d = model.byCode.types.get(code)
      if (!d) throw new InvalidError(`type de document « ${code} » inconnu`)
      return d
    })
    const { rows: [a] } = await c.query<{ id: number }>(
      'INSERT INTO attribute (code, data_type, localizable, filterable, labels) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [input.code, input.dataType, input.localizable ?? false, input.filterable ?? false, labelsOf(model, input.labels ?? {})])
    for (const type of types) {
      await c.query(
        `INSERT INTO document_type_attribute (document_type_id, attribute_id, position)
         SELECT $1, $2, coalesce(max(position), 0) + 1 FROM document_type_attribute WHERE document_type_id = $1`, [type.id, a!.id])
    }
    return readAttribute(c, input.code)
  })
}

/**
 * Le type de données et la traduction d'un attribut sont figés : les changer réinterpréterait les valeurs
 * existantes. On crée un nouvel attribut, puis on reprend les valeurs par import.
 */
export async function patchAttribute(t: Tenant, code: string, patch: AttributePatch): Promise<{ attribute: AttributeView & { types: string[] }; reindexed: number }> {
  return editModel(t, async (c, model) => {
    const a = model.byCode.attributes.get(code)
    if (!a) throw new NotFoundError(`attribut « ${code} » introuvable`)
    if (patch.labels) await c.query('UPDATE attribute SET labels = $2 WHERE id = $1', [a.id, labelsOf(model, patch.labels)])
    let reindexed = 0
    if (patch.filterable !== undefined && patch.filterable !== a.filterable) {
      await c.query('UPDATE attribute SET filterable = $2 WHERE id = $1', [a.id, patch.filterable])
      // L'index ne contient que les attributs filtrables : les produits concernés sont réindexés.
      reindexed = (await c.query(
        `INSERT INTO outbox (product_id) SELECT p.id FROM product p
         JOIN document_type_attribute l ON l.document_type_id = p.document_type_id WHERE l.attribute_id = $1`, [a.id])).rowCount ?? 0
    }
    return { attribute: await readAttribute(c, code), reindexed }
  })
}

/** Supprime un attribut : il disparaît des types tout de suite, ses valeurs ensuite, par lots. */
export async function deleteAttribute(t: Tenant, code: string): Promise<void> {
  await editModel(t, async (c, model) => {
    const a = model.byCode.attributes.get(code)
    if (!a) throw new NotFoundError(`attribut « ${code} » introuvable`)
    await assertUnfiltered(c, 'attr', a.id, `l'attribut « ${code} »`)
    const types = [...model.typeAttributes].filter(([, set]) => set.has(a.id)).map(([id]) => id)
    for (const typeId of types) await queueAttributePurge(c, model, a.id, typeId, `« ${code} » supprimé`)
    await c.query('DELETE FROM document_type_attribute WHERE attribute_id = $1', [a.id])
    await c.query('DELETE FROM attribute WHERE id = $1', [a.id])
  })
}

// ---- Types de document ----

export type DocumentTypeInput = {
  code: string; kind?: 'product' | 'category'; labels?: Labels
  /** Attributs du type, dans l'ordre de la fiche. */
  attributes?: string[]
}
export type DocumentTypePatch = {
  labels?: Labels
  /** Liste complète et ordonnée : les absents sont retirés (et leurs valeurs effacées), les nouveaux ajoutés. */
  attributes?: string[]
}

export async function createDocumentType(t: Tenant, input: DocumentTypeInput): Promise<DocumentTypeView> {
  return editModel(t, async (c, model) => {
    if (!CODE.test(input.code)) throw new InvalidError(`code de type « ${input.code} » invalide : lettres, chiffres et _, en commençant par une lettre`)
    if (model.byCode.types.has(input.code)) throw new ConflictError(`le type « ${input.code} » existe déjà`)
    const attributes = attributeIds(model, input.attributes ?? [])
    const { rows: [d] } = await c.query<{ id: number }>(
      'INSERT INTO document_type (code, kind, labels) VALUES ($1, $2, $3) RETURNING id',
      [input.code, input.kind ?? 'product', labelsOf(model, input.labels ?? {})])
    await setAttributes(c, d!.id, attributes)
    return readType(c, input.code)
  })
}

export async function patchDocumentType(t: Tenant, code: string, patch: DocumentTypePatch): Promise<DocumentTypeView> {
  return editModel(t, async (c, model) => {
    const d = typeOf(model, code)
    if (patch.labels) await c.query('UPDATE document_type SET labels = $2 WHERE id = $1', [d.id, labelsOf(model, patch.labels)])
    if (patch.attributes) {
      const next = attributeIds(model, patch.attributes)
      const current = model.typeAttributes.get(d.id)!
      const kept = new Set(next)
      const added = next.filter((id) => !current.has(id))
      if (added.length) {
        // Réajouter un attribut dont l'effacement des valeurs n'est pas fini mélangerait anciennes et nouvelles valeurs.
        const { rows } = await c.query<{ attribute_id: number }>(
          `SELECT attribute_id FROM value_purge WHERE status = 'pending' AND document_type_id = $1 AND attribute_id = ANY($2)`, [d.id, added])
        if (rows.length) {
          throw new ConflictError(`effacement des valeurs en cours pour ${rows.map((r) => `« ${model.attributes.get(r.attribute_id)!.code} »`).join(', ')} : réessayez une fois terminé`)
        }
      }
      for (const id of current) {
        if (!kept.has(id)) await queueAttributePurge(c, model, id, d.id, `« ${model.attributes.get(id)!.code} » retiré de « ${code} »`)
      }
      await c.query('DELETE FROM document_type_attribute WHERE document_type_id = $1 AND NOT (attribute_id = ANY($2))', [d.id, next])
      await setAttributes(c, d.id, next)
    }
    return readType(c, code)
  })
}

/** Seul un type sans produit ni nœud peut être supprimé. */
export async function deleteDocumentType(t: Tenant, code: string): Promise<void> {
  await editModel(t, async (c, model) => {
    const d = typeOf(model, code)
    const { rows: [used] } = await c.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM product WHERE document_type_id = $1) + (SELECT count(*) FROM category WHERE document_type_id = $1) AS n`, [d.id])
    if (Number(used!.n) > 0) throw new ConflictError(`le type « ${code} » est utilisé par ${used!.n} produit(s) ou nœud(s)`)
    await assertUnfiltered(c, 'type', d.id, `le type « ${code} »`)
    await c.query('DELETE FROM document_type_attribute WHERE document_type_id = $1', [d.id])
    await c.query('DELETE FROM document_type WHERE id = $1', [d.id])
  })
}

// ---- Outils ----

/**
 * Écriture du modèle, sérialisée par client : un verrou évite que deux modifications simultanées
 * partent du même modèle (ex. deux ajouts d'attribut au même type).
 */
async function editModel<T>(t: Tenant, work: (c: pg.ClientBase, model: Model) => Promise<T>): Promise<T> {
  return withTenant(t, async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('pim.model'))`)
    return work(c, await loadModel(c))
  })
}

async function queueAttributePurge(c: pg.ClientBase, model: Model, attributeId: number, typeId: number, why: string) {
  const type = model.types.get(typeId)!
  await c.query('INSERT INTO value_purge (attribute_id, document_type_id, description) VALUES ($1, $2, $3)',
    [attributeId, typeId, `${why} : valeurs des ${type.kind === 'product' ? 'produits' : 'nœuds'} « ${type.code} »`])
}

/** Un filtre de nœud de canal qui référence l'élément l'empêche d'être supprimé : l'export échouerait. */
async function assertUnfiltered(c: pg.ClientBase, key: 'attr' | 'locale' | 'type', id: number, what: string) {
  const { rows } = await c.query<{ node: string }>(
    `SELECT ch.code || '/' || n.code AS node FROM channel_node n JOIN channel ch ON ch.id = n.channel_id
     WHERE n.filter IS NOT NULL AND jsonb_path_exists(n.filter, ('$.** ? (@.' || $1 || ' == $id)')::jsonpath, jsonb_build_object('id', $2::int))
     ORDER BY 1 LIMIT 5`, [key, id])
  if (rows.length) throw new ConflictError(`${what} est utilisé par le filtre des nœuds de canal ${rows.map((r) => r.node).join(', ')}`)
}

function typeOf(model: Model, code: string) {
  const d = model.byCode.types.get(code)
  if (!d) throw new NotFoundError(`type de document « ${code} » introuvable`)
  return d
}

function attributeIds(model: Model, codes: string[]): number[] {
  if (new Set(codes).size !== codes.length) throw new InvalidError('un attribut apparaît deux fois dans la liste')
  return codes.map((code) => {
    const a = model.byCode.attributes.get(code)
    if (!a) throw new InvalidError(`attribut « ${code} » inconnu`)
    return a.id
  })
}

/** Les attributs du type, dans cet ordre. Les plafonds (2 000 par type) sont vérifiés en base. */
async function setAttributes(c: pg.ClientBase, typeId: number, ids: number[]) {
  if (!ids.length) return
  await c.query(
    `INSERT INTO document_type_attribute (document_type_id, attribute_id, position)
     SELECT $1, a, o FROM unnest($2::int[]) WITH ORDINALITY u(a, o)
     ON CONFLICT (document_type_id, attribute_id) DO UPDATE SET position = excluded.position
     WHERE document_type_attribute.position IS DISTINCT FROM excluded.position`, [typeId, ids])
}

function labelsOf(model: Model, labels: Labels): Labels {
  const out: Labels = {}
  for (const [locale, label] of Object.entries(labels)) {
    if (!model.byCode.locales.has(locale)) throw new InvalidError(`langue « ${locale} » inconnue dans les libellés`)
    const text = label.trim()
    if (text.length > 255) throw new InvalidError(`libellé trop long en « ${locale} » (255 caractères au plus)`)
    if (text) out[locale] = text
  }
  return out
}

export async function listChannels(t: Tenant) {
  return withTenant(t, async (c) => (await c.query<{ code: string }>('SELECT code FROM channel ORDER BY code')).rows)
}
