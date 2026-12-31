// Modèle de données d'un client (langues, attributs, types de document), lu et modifié par code.
import type pg from 'pg'
import { withTenant, type Tenant } from './db.ts'
import { ConflictError, InvalidError, NotFoundError } from './errors.ts'
import { groupLinks, LINK_TABLES, LINKS, writeLinks, type LinksInput } from './links.ts'
import { loadModel, type Attribute, type DataType, type Model, type Rules, type TypeKind } from './model.ts'

export type Labels = Record<string, string>
export type LocaleView = { code: string; fallback: string | null }
export type AttributeView = {
  code: string; dataType: DataType; localizable: boolean; filterable: boolean; labels: Labels; rules: Rules
  /** Type de valeur d'une liste : ses types de lien s'appliquent à chaque valeur. */
  valueType: string | null
}
/** Attribut tel que le porte un type : avec son groupe (section de la fiche). */
export type TypeAttributeView = AttributeView & { group: string | null }
/** Groupe d'un type ; parent = groupe englobant (trois niveaux au plus sous le type). */
export type GroupView = { code: string; labels: Labels; parent: string | null }
/** Profondeur maximale des groupes sous le type, comme dans l'ancien PIM. */
export const MAX_GROUP_DEPTH = 3
/** Comme dans l'ancien PIM (LEAF_LEVEL) : un attribut ne se range que dans un groupe de ce niveau, ou sans groupe. */
export const LEAF_GROUP_LEVEL = 3
export type CompletenessView = { code: string; labels: Labels; attributes: string[]; links: { type: string; minimum: number }[] }
export type LinkTypeView = { code: string; labels: Labels; target: 'product' | 'asset'; targetType: string | null; maxItems: number | null }
export type DocumentTypeView = {
  code: string; kind: TypeKind; labels: Labels
  /** Type des variantes acceptées (types de produit seulement), ou null. */
  variantType: string | null
  groups: GroupView[]; completeness: CompletenessView[]; linkTypes: LinkTypeView[]; attributes: TypeAttributeView[]
}
/** Valeur de liste ; links : liens par type de lien du type de valeur de l'attribut. */
export type OptionView = { code: string; labels: Labels; descriptions: Labels; links: Record<string, string[]> }
/** Valeur en écriture ; une langue absente des libellés ou des descriptions ne change pas. */
export type OptionInput = { labels?: Labels; descriptions?: Labels; position?: number; links?: LinksInput }
/** En entrée, les libellés sont facultatifs. */
type Labelled = { code: string; labels?: Labels }
/** Règles telles que reçues : une règle à null est retirée. */
export type RulesInput = { [K in keyof Rules]?: Rules[K] | null }

const ATTRIBUTE = `a.code, a.data_type AS "dataType", a.localizable, a.filterable, a.labels, a.rules,
  (SELECT v.code FROM document_type v WHERE v.id = a.value_type_id) AS "valueType"`
const LISTS = new Set<DataType>(['option', 'options'])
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
  return withTenant(t, async (c) => (await c.query<{ code: string; kind: TypeKind; labels: Labels; variantType: string | null; attributes: number }>(
    `SELECT d.code, d.kind, d.labels, v.code AS "variantType", count(a.attribute_id)::int AS attributes FROM document_type d
     LEFT JOIN document_type v ON v.id = d.variant_type_id
     LEFT JOIN document_type_attribute a ON a.document_type_id = d.id GROUP BY d.id, v.code ORDER BY d.id`)).rows)
}

export async function getDocumentType(t: Tenant, code: string): Promise<DocumentTypeView> {
  return withTenant(t, (c) => readType(c, code))
}

async function readType(c: pg.ClientBase, code: string): Promise<DocumentTypeView> {
  const { rows: [d] } = await c.query<{ id: number; code: string; kind: TypeKind; labels: Labels; variantType: string | null }>(
    `SELECT d.id, d.code, d.kind, d.labels, v.code AS "variantType" FROM document_type d
     LEFT JOIN document_type v ON v.id = d.variant_type_id WHERE d.code = $1`, [code])
  if (!d) throw new NotFoundError(`type de document « ${code} » introuvable`)
  const { rows } = await c.query<TypeAttributeView>(
    `SELECT ${ATTRIBUTE}, g.code AS "group" FROM document_type_attribute t
     JOIN attribute a ON a.id = t.attribute_id LEFT JOIN attribute_group g ON g.id = t.group_id
     WHERE t.document_type_id = $1 ORDER BY t.position, a.id`, [d.id])
  const groups = await c.query<GroupView>(
    `SELECT g.code, g.labels, p.code AS parent FROM attribute_group g LEFT JOIN attribute_group p ON p.id = g.parent_id
     WHERE g.document_type_id = $1 ORDER BY g.position, g.id`, [d.id])
  const completeness = await c.query<CompletenessView>(
    `SELECT c.code, c.labels, array(
       SELECT a.code FROM completeness_attribute ca JOIN attribute a ON a.id = ca.attribute_id
       JOIN document_type_attribute t ON t.document_type_id = ca.document_type_id AND t.attribute_id = ca.attribute_id
       WHERE ca.completeness_id = c.id ORDER BY t.position, a.id) AS attributes,
       coalesce((SELECT jsonb_agg(jsonb_build_object('type', lt.code, 'minimum', cl.minimum) ORDER BY lt.position, lt.id)
                 FROM completeness_link cl JOIN link_type lt ON lt.id = cl.link_type_id WHERE cl.completeness_id = c.id), '[]') AS links
     FROM completeness c WHERE c.document_type_id = $1 ORDER BY c.position, c.id`, [d.id])
  const linkTypes = await c.query<LinkTypeView>(
    `SELECT l.code, l.labels, l.target, t.code AS "targetType", l.max_items AS "maxItems"
     FROM link_type l LEFT JOIN document_type t ON t.id = l.target_type_id WHERE l.document_type_id = $1 ORDER BY l.position, l.id`, [d.id])
  return { code: d.code, kind: d.kind, labels: d.labels, variantType: d.variantType, groups: groups.rows, completeness: completeness.rows, linkTypes: linkTypes.rows, attributes: rows }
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
    // Une langue de plus, un taux de complétude de plus par produit : les types qui en ont sont réindexés.
    await c.query('INSERT INTO outbox (product_id) SELECT id FROM product WHERE document_type_id IN (SELECT document_type_id FROM completeness)')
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
  code: string; dataType: DataType; localizable?: boolean; filterable?: boolean; labels?: Labels; rules?: RulesInput
  /** Types de document qui portent l'attribut dès sa création, en dernière position. */
  types?: string[]
  /** Valeurs de la liste (option, options), dans l'ordre. */
  options?: Labelled[]
  /** Type de valeur d'une liste (nature « value »), ou null. */
  valueType?: string | null
}
/** Changer de type de valeur retire des valeurs les liens de l'ancien type. */
export type AttributePatch = { labels?: Labels; filterable?: boolean; rules?: RulesInput; valueType?: string | null }

export async function createAttribute(t: Tenant, input: AttributeInput): Promise<AttributeView & { types: string[] }> {
  return editModel(t, async (c, model) => {
    if (!CODE.test(input.code)) throw new InvalidError(`code d'attribut « ${input.code} » invalide : lettres, chiffres et _, en commençant par une lettre`)
    if (RESERVED.has(input.code.toLowerCase())) throw new InvalidError(`« ${input.code} » est réservé par l'import`)
    if ([...model.byCode.attributes.keys()].some((k) => k.toLowerCase() === input.code.toLowerCase())) {
      throw new ConflictError(`l'attribut « ${input.code} » existe déjà`)
    }
    // Une valeur de liste ne se traduit pas : ce sont ses libellés qui le sont.
    if (LISTS.has(input.dataType) && input.localizable) throw new InvalidError('une liste de valeurs ne se traduit pas : traduisez les libellés de ses valeurs')
    if (!LISTS.has(input.dataType) && input.options?.length) throw new InvalidError(`liste de valeurs sans objet pour le type ${input.dataType}`)
    const rules = rulesOf(input.dataType, input.rules ?? {})
    const types = (input.types ?? []).map((code) => {
      const d = model.byCode.types.get(code)
      if (!d) throw new InvalidError(`type de document « ${code} » inconnu`)
      if (d.kind === 'value') throw new InvalidError(`« ${code} » est un type de valeur : il ne porte pas d'attributs`)
      return d
    })
    const { rows: [a] } = await c.query<{ id: number }>(
      'INSERT INTO attribute (code, data_type, localizable, filterable, labels, rules, value_type_id) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
      [input.code, input.dataType, input.localizable ?? false, input.filterable ?? false, labelsOf(model, input.labels ?? {}), rules,
        valueTypeOf(model, input.dataType, input.valueType ?? null)])
    const options = input.options ?? []
    if (new Set(options.map((o) => o.code)).size !== options.length) throw new InvalidError('une valeur apparaît deux fois dans la liste')
    for (const [i, o] of options.entries()) await insertOption(c, model, a!.id, o, i + 1)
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
    // De nouvelles règles valent pour les écritures suivantes ; les valeurs déjà saisies ne sont pas revérifiées.
    if (patch.rules) await c.query('UPDATE attribute SET rules = $2 WHERE id = $1', [a.id, rulesOf(a.data_type, patch.rules)])
    if (patch.valueType !== undefined) {
      const next = valueTypeOf(model, a.data_type, patch.valueType)
      if (next !== a.value_type_id) {
        await c.query('UPDATE attribute SET value_type_id = $2 WHERE id = $1', [a.id, next])
        // Les liens des valeurs appartenaient aux types de lien de l'ancien type de valeur.
        await c.query('DELETE FROM option_link l USING attribute_option o WHERE o.id = l.option_id AND o.attribute_id = $1', [a.id])
      }
    }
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
    await reindexCompleteness(c, model, types, [a.id])
    await c.query('DELETE FROM document_type_attribute WHERE attribute_id = $1', [a.id])
    await c.query('DELETE FROM attribute WHERE id = $1', [a.id])
  })
}

// ---- Valeurs d'une liste ----
// Les produits stockent le code de la valeur : un libellé se renomme librement ; une valeur supprimée est
// effacée des fiches en arrière-plan, comme un attribut retiré.

export async function listOptions(t: Tenant, attribute: string): Promise<OptionView[]> {
  return withTenant(t, async (c) => {
    const model = await loadModel(c)
    const a = listAttribute(model, attribute)
    const { rows } = await c.query<{ id: number; code: string; labels: Labels; descriptions: Labels }>(
      'SELECT id, code, labels, descriptions FROM attribute_option WHERE attribute_id = $1 ORDER BY position, id', [a.id])
    const links = await optionLinks(c, model, a.id)
    return rows.map((o) => ({ code: o.code, labels: o.labels, descriptions: o.descriptions, links: links.get(o.id) ?? {} }))
  })
}

/** Liens des valeurs d'une liste (toutes, ou une seule), par valeur. */
export async function optionLinks(c: pg.ClientBase, model: Model, attributeId: number, optionId?: number): Promise<Map<number, Record<string, string[]>>> {
  const { rows } = await c.query<{ option_id: number; link_type_id: number; code: string }>(
    `SELECT l.option_id, l.link_type_id, coalesce(p.code, s.code) AS code FROM option_link l
     JOIN attribute_option o ON o.id = l.option_id
     LEFT JOIN product p ON p.id = l.target_product_id LEFT JOIN asset s ON s.id = l.target_asset_id
     WHERE o.attribute_id = $1 AND ($2::int IS NULL OR l.option_id = $2) ORDER BY l.option_id, l.link_type_id, l.position`, [attributeId, optionId ?? null])
  const byOption = new Map<number, typeof rows>()
  for (const r of rows) byOption.set(r.option_id, [...(byOption.get(r.option_id) ?? []), r])
  return new Map([...byOption].map(([id, list]) => [id, groupLinks(model, list).links]))
}

async function readOption(c: pg.ClientBase, model: Model, attributeId: number, code: string): Promise<OptionView> {
  const { rows: [o] } = await c.query<{ id: number; code: string; labels: Labels; descriptions: Labels }>(
    'SELECT id, code, labels, descriptions FROM attribute_option WHERE attribute_id = $1 AND code = $2', [attributeId, code])
  return { code: o!.code, labels: o!.labels, descriptions: o!.descriptions, links: (await optionLinks(c, model, attributeId, o!.id)).get(o!.id) ?? {} }
}

/** Liens d'une valeur : il faut un type de valeur sur l'attribut, dont ils suivent les types de lien. */
async function writeOptionLinks(c: pg.ClientBase, model: Model, a: Attribute, code: string, links: LinksInput): Promise<boolean> {
  if (!Object.keys(links).length) return false
  if (a.value_type_id === null) throw new InvalidError(`« ${a.code} » n'a pas de type de valeur : ses valeurs ne portent pas de liens`)
  const { rows: [o] } = await c.query<{ id: number }>('SELECT id FROM attribute_option WHERE attribute_id = $1 AND code = $2', [a.id, code])
  return (await writeLinks(c, model, LINKS.option, { id: o!.id, typeId: a.value_type_id }, links)).length > 0
}

/** Ajoute une valeur, en dernier ou à la position donnée (1 = première). */
export async function createOption(t: Tenant, attribute: string, input: OptionInput & { code: string }): Promise<OptionView> {
  return editModel(t, async (c, model) => {
    const a = listAttribute(model, attribute)
    if (a.options!.has(input.code)) throw new ConflictError(`la valeur « ${input.code} » existe déjà dans « ${attribute} »`)
    await saveOption(c, model, a, input.code, input, false)
    return readOption(c, model, a.id, input.code)
  })
}

/**
 * Crée (en dernier, ou au rang donné) ou met à jour une valeur ; rend ce qui s'est passé. Sert à l'API et à
 * l'import. Les libellés et descriptions fournis remplacent ceux de leur langue (vide = retiré), les autres
 * langues ne changent pas. À appeler sous le verrou du modèle.
 */
export async function saveOption(c: pg.ClientBase, model: Model, a: Attribute, code: string, input: OptionInput, exists: boolean): Promise<'created' | 'updated' | 'unchanged'> {
  let changed = false
  if (!exists) {
    const { rows: pending } = await c.query(
      `SELECT 1 FROM value_purge WHERE status = 'pending' AND attribute_id = $1 AND option_code = $2 LIMIT 1`, [a.id, code])
    if (pending.length) throw new ConflictError(`effacement de l'ancienne valeur « ${code} » en cours : réessayez une fois terminé`)
    // En une requête, en fin de liste : l'import en crée des milliers.
    await insertOption(c, model, a.id, { code, labels: input.labels, descriptions: input.descriptions })
  } else if (input.labels || input.descriptions) {
    const { rows: [o] } = await c.query<{ labels: Labels; descriptions: Labels }>(
      'SELECT labels, descriptions FROM attribute_option WHERE attribute_id = $1 AND code = $2', [a.id, code])
    const labels = merged(o!.labels, input.labels && labelsOf(model, input.labels, input.labels))
    const descriptions = merged(o!.descriptions, input.descriptions && textsOf(model, input.descriptions, 'description', 4000))
    if (JSON.stringify(labels) !== JSON.stringify(o!.labels) || JSON.stringify(descriptions) !== JSON.stringify(o!.descriptions)) {
      await c.query('UPDATE attribute_option SET labels = $3, descriptions = $4 WHERE attribute_id = $1 AND code = $2', [a.id, code, labels, descriptions])
      changed = true
    }
  }
  if (input.position !== undefined) await moveOption(c, a.id, code, input.position)
  if (input.links && Object.keys(input.links).length) changed = (await writeOptionLinks(c, model, a, code, input.links)) || changed
  return !exists ? 'created' : changed || input.position !== undefined ? 'updated' : 'unchanged'
}

/** Langues fournies : remplacées, ou retirées si vides ; les autres sont gardées. */
function merged(current: Labels, next: { kept: Labels; cleared: string[] } | undefined): Labels {
  if (!next) return current
  const out: Labels = { ...current, ...next.kept }
  for (const locale of next.cleared) delete out[locale]
  return out
}

/** Les libellés (ou descriptions) envoyés remplacent tous ceux de la valeur, comme pour un attribut. */
export async function patchOption(t: Tenant, attribute: string, option: string, patch: OptionInput): Promise<OptionView> {
  return editModel(t, async (c, model) => {
    const a = listAttribute(model, attribute)
    if (!a.options!.has(option)) throw new NotFoundError(`valeur « ${option} » introuvable dans « ${attribute} »`)
    const full = (texts?: Labels) => texts && { ...Object.fromEntries([...model.byCode.locales.keys()].map((l) => [l, ''])), ...texts }
    await saveOption(c, model, a, option, { ...patch, labels: full(patch.labels), descriptions: full(patch.descriptions) }, true)
    return readOption(c, model, a.id, option)
  })
}

/** Supprime une valeur de la liste ; elle disparaît ensuite des fiches qui la portaient (value_purge). */
export async function deleteOption(t: Tenant, attribute: string, option: string): Promise<void> {
  await editModel(t, async (c, model) => {
    const a = listAttribute(model, attribute)
    if (!a.options!.has(option)) throw new NotFoundError(`valeur « ${option} » introuvable dans « ${attribute} »`)
    await c.query('DELETE FROM attribute_option WHERE attribute_id = $1 AND code = $2', [a.id, option])
    for (const [typeId, set] of model.typeAttributes) {
      if (!set.has(a.id)) continue
      const type = model.types.get(typeId)!
      await c.query('INSERT INTO value_purge (attribute_id, document_type_id, option_code, description) VALUES ($1, $2, $3, $4)',
        [a.id, typeId, option, `valeur « ${option} » de « ${attribute} » supprimée : ${ownersOf(type.kind)} « ${type.code} »`])
    }
  })
}

export function listAttribute(model: Model, code: string) {
  const a = model.byCode.attributes.get(code)
  if (!a) throw new NotFoundError(`attribut « ${code} » introuvable`)
  if (!LISTS.has(a.data_type)) throw new InvalidError(`« ${code} » n'est pas une liste de valeurs (${a.data_type})`)
  return a
}

/** Ajoute une valeur, au rang donné ou en fin de liste ; les libellés et descriptions vides sont ignorés. */
async function insertOption(c: pg.ClientBase, model: Model, attributeId: number, o: Labelled & { descriptions?: Labels }, position?: number) {
  // Le code entre dans les cellules d'import et d'export : pas de séparateur de choix multiple.
  if (!o.code || o.code.length > 255 || o.code.includes('|') || o.code.trim() !== o.code) {
    throw new InvalidError(`code de valeur « ${o.code} » invalide : 255 caractères au plus, sans « | » ni espace au bord`)
  }
  await c.query(
    `INSERT INTO attribute_option (attribute_id, code, labels, descriptions, position)
     VALUES ($1, $2, $3, $4, coalesce($5, (SELECT coalesce(max(position), 0) + 1 FROM attribute_option WHERE attribute_id = $1)))`,
    [attributeId, o.code, labelsOf(model, o.labels ?? {}), textsOf(model, o.descriptions ?? {}, 'description', 4000).kept, position ?? null])
}

/** Place la valeur au rang demandé et renumérote la liste. */
async function moveOption(c: pg.ClientBase, attributeId: number, code: string, position: number) {
  const { rows } = await c.query<{ code: string }>('SELECT code FROM attribute_option WHERE attribute_id = $1 ORDER BY position, id', [attributeId])
  const order = rows.map((r) => r.code).filter((x) => x !== code)
  order.splice(Math.max(0, Math.min(order.length, position - 1)), 0, code)
  await c.query(`UPDATE attribute_option o SET position = u.p FROM unnest($2::text[]) WITH ORDINALITY u(code, p)
                 WHERE o.attribute_id = $1 AND o.code = u.code`, [attributeId, order])
}

// ---- Types de document ----

/** Groupe en entrée : dans la liste, un parent doit figurer avant ou après, mais dans la même liste. */
export type GroupInput = Labelled & { parent?: string | null }
/** Attribut d'un type : son code seul (le groupe ne change pas), ou avec son groupe (null = sans groupe). */
export type AttributeEntry = string | { code: string; group?: string | null }
export type DocumentTypeInput = {
  code: string; kind?: TypeKind; labels?: Labels
  /** Type de variante accepté, pour un type de produit. */
  variantType?: string | null
  groups?: GroupInput[]
  /** Attributs du type, dans l'ordre de la fiche. */
  attributes?: AttributeEntry[]
  completeness?: CompletenessInput[]
  linkTypes?: LinkTypeInput[]
}
/** Complétude en entrée : attributs à remplir, et nombre minimal de liens par type de lien. */
export type CompletenessInput = Labelled & { attributes: string[]; links?: { type: string; minimum: number }[] }
export type LinkTypeInput = Labelled & { target: 'product' | 'asset'; targetType?: string | null; maxItems?: number | null }
/** Chaque liste fournie est complète et ordonnée : ce qui en est absent est retiré. */
export type DocumentTypePatch = {
  labels?: Labels
  /** Ne change plus une fois des variantes créées. */
  variantType?: string | null
  groups?: GroupInput[]
  /** Un attribut absent est retiré du type, et ses valeurs effacées en arrière-plan. */
  attributes?: AttributeEntry[]
  completeness?: CompletenessInput[]
  /** Un type de lien absent est supprimé, et ses liens retirés des fiches. */
  linkTypes?: LinkTypeInput[]
}

export async function createDocumentType(t: Tenant, input: DocumentTypeInput): Promise<DocumentTypeView> {
  return editModel(t, async (c, model) => {
    if (!CODE.test(input.code)) throw new InvalidError(`code de type « ${input.code} » invalide : lettres, chiffres et _, en commençant par une lettre`)
    if (model.byCode.types.has(input.code)) throw new ConflictError(`le type « ${input.code} » existe déjà`)
    const kind = input.kind ?? 'product'
    if (!['product', 'category', 'variant', 'value', 'asset'].includes(kind)) throw new InvalidError(`nature « ${kind} » inconnue : product, category, variant, value ou asset`)
    if (kind === 'value') assertLinksOnly(input)
    if (kind === 'asset') assertAssetType(input)
    const { rows: [d] } = await c.query<{ id: number }>(
      'INSERT INTO document_type (code, kind, labels, variant_type_id) VALUES ($1, $2, $3, $4) RETURNING id',
      [input.code, kind, labelsOf(model, input.labels ?? {}), variantTypeOf(model, kind, input.variantType ?? null)])
    const groups = await setGroups(c, model, d!.id, input.groups ?? [])
    await setAttributes(c, d!.id, entriesOf(model, input.attributes ?? []), groups)
    await assertLeafGroups(c, d!.id)
    if (input.linkTypes) await setLinkTypes(c, model, d!.id, input.linkTypes, 'modèle')
    if (input.completeness) await setCompleteness(c, model, d!.id, input.completeness)
    return readType(c, input.code)
  })
}

export async function patchDocumentType(t: Tenant, code: string, patch: DocumentTypePatch): Promise<DocumentTypeView> {
  return editModel(t, async (c, model) => {
    const d = typeOf(model, code)
    if (d.kind === 'value') assertLinksOnly(patch)
    if (d.kind === 'asset') assertAssetType(patch)
    if (patch.labels) await c.query('UPDATE document_type SET labels = $2 WHERE id = $1', [d.id, labelsOf(model, patch.labels)])
    if (patch.variantType !== undefined) {
      const next = variantTypeOf(model, d.kind, patch.variantType)
      if (next !== d.variantTypeId) {
        const { rows } = await c.query('SELECT 1 FROM product v JOIN product p ON p.id = v.parent_id WHERE p.document_type_id = $1 LIMIT 1', [d.id])
        if (rows.length) throw new ConflictError(`le type « ${code} » a des variantes : son type de variante ne change plus`)
        await c.query('UPDATE document_type SET variant_type_id = $2 WHERE id = $1', [d.id, next])
      }
    }
    const groups = patch.groups ? await setGroups(c, model, d.id, patch.groups) : await groupIds(c, d.id)
    if (patch.attributes) {
      const entries = entriesOf(model, patch.attributes)
      const next = entries.map((e) => e.id)
      const current = model.typeAttributes.get(d.id)!
      const kept = new Set(next)
      const added = next.filter((id) => !current.has(id))
      if (added.length) {
        // Réajouter un attribut dont l'effacement des valeurs n'est pas fini mélangerait anciennes et nouvelles valeurs.
        const { rows } = await c.query<{ attribute_id: number }>(
          `SELECT attribute_id FROM value_purge WHERE status = 'pending' AND document_type_id = $1 AND attribute_id = ANY($2) AND option_code IS NULL`, [d.id, added])
        if (rows.length) {
          throw new ConflictError(`effacement des valeurs en cours pour ${rows.map((r) => `« ${model.attributes.get(r.attribute_id)!.code} »`).join(', ')} : réessayez une fois terminé`)
        }
      }
      const removed = [...current].filter((id) => !kept.has(id))
      for (const id of removed) await queueAttributePurge(c, model, id, d.id, `« ${model.attributes.get(id)!.code} » retiré de « ${code} »`)
      await reindexCompleteness(c, model, [d.id], removed)
      await c.query('DELETE FROM document_type_attribute WHERE document_type_id = $1 AND NOT (attribute_id = ANY($2))', [d.id, next])
      await setAttributes(c, d.id, entries, groups)
    }
    if (patch.groups || patch.attributes) await assertLeafGroups(c, d.id)
    if (patch.linkTypes) await setLinkTypes(c, model, d.id, patch.linkTypes, 'modèle')
    if (patch.completeness) await setCompleteness(c, model, d.id, patch.completeness)
    return readType(c, code)
  })
}

/** Seul un type sans produit ni nœud peut être supprimé. */
export async function deleteDocumentType(t: Tenant, code: string): Promise<void> {
  await editModel(t, async (c, model) => {
    const d = typeOf(model, code)
    const { rows: [used] } = await c.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM product WHERE document_type_id = $1) + (SELECT count(*) FROM category WHERE document_type_id = $1)
            + (SELECT count(*) FROM asset WHERE document_type_id = $1) AS n`, [d.id])
    if (Number(used!.n) > 0) throw new ConflictError(`le type « ${code} » est utilisé par ${used!.n} ${ownersOf(d.kind)}`)
    const users = [...model.types.values()].filter((x) => x.variantTypeId === d.id).map((x) => `« ${x.code} »`)
    if (users.length) throw new ConflictError(`le type « ${code} » est le type de variante de ${users.join(', ')}`)
    const lists = [...model.attributes.values()].filter((a) => a.value_type_id === d.id).map((a) => `« ${a.code} »`)
    if (lists.length) throw new ConflictError(`le type « ${code} » est le type de valeur de ${lists.join(', ')}`)
    await assertUnfiltered(c, 'type', d.id, `le type « ${code} »`)
    await c.query('DELETE FROM document_type_attribute WHERE document_type_id = $1', [d.id])
    await c.query('DELETE FROM document_type WHERE id = $1', [d.id])
  })
}

// ---- Outils ----

/** Ce que décrit un type, pour les messages. */
const ownersOf = (kind: TypeKind) => ({ product: 'produits', category: 'nœuds', variant: 'variantes', value: 'valeurs de liste', asset: 'médias' })[kind]

/** Un type de valeur ne porte que des libellés et des types de lien. */
function assertLinksOnly(input: { attributes?: unknown[]; groups?: unknown[]; completeness?: unknown[]; variantType?: string | null }) {
  if (input.attributes?.length || input.groups?.length || input.completeness?.length || input.variantType) {
    throw new InvalidError('un type de valeur ne porte que des types de lien : ni attributs, ni groupes, ni complétudes, ni variantes')
  }
}

/** Un type de média porte des attributs et des groupes ; pas encore de liens ni de complétudes. */
function assertAssetType(input: { completeness?: unknown[]; linkTypes?: unknown[]; variantType?: string | null }) {
  if (input.completeness?.length || input.linkTypes?.length || input.variantType) {
    throw new InvalidError('un type de média porte des attributs et des groupes : ni liens, ni complétudes, ni variantes')
  }
}

/** Type de valeur d'une liste : un type de nature « value », ou null. */
function valueTypeOf(model: Model, dataType: DataType, code: string | null): number | null {
  if (code === null) return null
  if (!LISTS.has(dataType)) throw new InvalidError(`type de valeur sans objet pour le type ${dataType} : listes seulement`)
  const v = model.byCode.types.get(code)
  if (!v || v.kind !== 'value') throw new InvalidError(`type de valeur « ${code} » inconnu`)
  return v.id
}

/** Type de variante accepté par un type de produit : un type de nature « variante », ou null. */
function variantTypeOf(model: Model, kind: TypeKind, code: string | null): number | null {
  if (code === null) return null
  if (kind !== 'product') throw new InvalidError('seul un type de produit accepte des variantes')
  const v = model.byCode.types.get(code)
  if (!v || v.kind !== 'variant') throw new InvalidError(`type de variante « ${code} » inconnu`)
  return v.id
}

/**
 * Écriture du modèle, sérialisée par client : un verrou évite que deux modifications simultanées
 * partent du même modèle (ex. deux ajouts d'attribut au même type).
 */
export async function editModel<T>(t: Tenant, work: (c: pg.ClientBase, model: Model) => Promise<T>): Promise<T> {
  return withTenant(t, async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('pim.model'))`)
    return work(c, await loadModel(c))
  })
}

async function queueAttributePurge(c: pg.ClientBase, model: Model, attributeId: number, typeId: number, why: string) {
  const type = model.types.get(typeId)!
  await c.query('INSERT INTO value_purge (attribute_id, document_type_id, description) VALUES ($1, $2, $3)',
    [attributeId, typeId, `${why} : valeurs des ${ownersOf(type.kind)} « ${type.code} »`])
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

type Entry = { id: number; group?: string | null }

function entriesOf(model: Model, list: AttributeEntry[]): Entry[] {
  const entries = list.map((x) => (typeof x === 'string' ? { code: x } : x))
  if (new Set(entries.map((e) => e.code)).size !== entries.length) throw new InvalidError('un attribut apparaît deux fois dans la liste')
  return entries.map((e) => {
    const a = model.byCode.attributes.get(e.code)
    if (!a) throw new InvalidError(`attribut « ${e.code} » inconnu`)
    return { id: a.id, group: e.group }
  })
}

/**
 * Les attributs du type, dans cet ordre, chacun dans son groupe. Un attribut donné par son seul code garde
 * son groupe actuel. Les plafonds (2 000 par type) sont vérifiés en base.
 */
async function setAttributes(c: pg.ClientBase, typeId: number, entries: Entry[], groups: Map<string, number>) {
  if (!entries.length) return
  const current = new Map((await c.query<{ attribute_id: number; group_id: number | null }>(
    'SELECT attribute_id, group_id FROM document_type_attribute WHERE document_type_id = $1', [typeId])).rows.map((r) => [r.attribute_id, r.group_id]))
  const groupOf = (e: Entry) => {
    if (e.group === undefined) return current.get(e.id) ?? null
    if (e.group === null) return null
    const g = groups.get(e.group)
    if (g === undefined) throw new InvalidError(`groupe « ${e.group} » inconnu dans ce type`)
    return g
  }
  await c.query(
    `INSERT INTO document_type_attribute (document_type_id, attribute_id, position, group_id)
     SELECT $1, a, o, g FROM unnest($2::int[], $3::int[]) WITH ORDINALITY u(a, g, o)
     ON CONFLICT (document_type_id, attribute_id) DO UPDATE SET position = excluded.position, group_id = excluded.group_id
     WHERE (document_type_attribute.position, document_type_attribute.group_id) IS DISTINCT FROM (excluded.position, excluded.group_id)`,
    [typeId, entries.map((e) => e.id), entries.map(groupOf)])
}

/**
 * Un attribut ne se range que dans un groupe de niveau 3 (ou sans groupe), y compris après un déplacement ou la
 * suppression d'un groupe parent. Vérifié aussi par la base, à la validation.
 */
async function assertLeafGroups(c: pg.ClientBase, typeId: number) {
  const { rows } = await c.query<{ attribute: string; grp: string; depth: number }>(
    `SELECT a.code AS attribute, g.code AS grp, attribute_group_depth(g.id) AS depth
     FROM document_type_attribute l JOIN attribute_group g ON g.id = l.group_id JOIN attribute a ON a.id = l.attribute_id
     WHERE l.document_type_id = $1 AND attribute_group_depth(g.id) <> $2 ORDER BY l.position LIMIT 6`, [typeId, LEAF_GROUP_LEVEL])
  if (!rows.length) return
  const list = rows.slice(0, 5).map((r) => `« ${r.attribute} » (groupe « ${r.grp} », niveau ${r.depth})`).join(', ')
  throw new InvalidError(`un attribut ne se range que dans un groupe de niveau ${LEAF_GROUP_LEVEL}, ou sans groupe : ${list}${rows.length > 5 ? '…' : ''}`)
}

async function groupIds(c: pg.ClientBase, typeId: number): Promise<Map<string, number>> {
  return new Map((await c.query<{ code: string; id: number }>('SELECT code, id FROM attribute_group WHERE document_type_id = $1', [typeId])).rows
    .map((r) => [r.code, r.id]))
}

/** Groupes du type, dans cet ordre ; un groupe absent est supprimé et ses attributs restent, sans groupe. */
/**
 * Arbre des groupes du type, donné en entier : l'ordre de la liste fait l'ordre entre frères. Un groupe absent
 * est supprimé ; ses attributs restent, sans groupe. Parents connus, sans boucle, trois niveaux au plus.
 */
async function setGroups(c: pg.ClientBase, model: Model, typeId: number, groups: GroupInput[]): Promise<Map<string, number>> {
  if (new Set(groups.map((g) => g.code)).size !== groups.length) throw new InvalidError('un groupe apparaît deux fois dans la liste')
  const parentOf = new Map(groups.map((g) => [g.code, g.parent ?? null]))
  for (const g of groups) {
    if (!CODE.test(g.code)) throw new InvalidError(`code de groupe « ${g.code} » invalide`)
    if (g.parent && !parentOf.has(g.parent)) throw new InvalidError(`groupe « ${g.code} » : parent « ${g.parent} » absent de la liste`)
    let depth = 1
    const seen = new Set([g.code])
    for (let p = g.parent ?? null; p !== null; p = parentOf.get(p) ?? null) {
      if (seen.has(p)) throw new InvalidError(`groupes : boucle entre « ${[...seen].join(' », « ')} »`)
      seen.add(p)
      if (++depth > MAX_GROUP_DEPTH) throw new InvalidError(`groupe « ${g.code} » : ${MAX_GROUP_DEPTH} niveaux au plus sous le type`)
    }
  }
  await c.query('DELETE FROM attribute_group WHERE document_type_id = $1 AND NOT (code = ANY($2))', [typeId, groups.map((g) => g.code)])
  for (const [i, g] of groups.entries()) {
    await c.query(
      `INSERT INTO attribute_group (document_type_id, code, labels, position) VALUES ($1, $2, $3, $4)
       ON CONFLICT (document_type_id, code) DO UPDATE SET labels = excluded.labels, position = excluded.position`,
      [typeId, g.code, labelsOf(model, g.labels ?? {}), i + 1])
  }
  // Parents posés une fois tous les groupes créés : un parent peut suivre son enfant dans la liste.
  await c.query(
    `UPDATE attribute_group g SET parent_id = p.id FROM unnest($2::text[], $3::text[]) u(code, parent)
     LEFT JOIN attribute_group p ON p.document_type_id = $1 AND p.code = u.parent
     WHERE g.document_type_id = $1 AND g.code = u.code AND g.parent_id IS DISTINCT FROM p.id`,
    [typeId, groups.map((g) => g.code), groups.map((g) => g.parent ?? null)])
  return groupIds(c, typeId)
}

/** Complétudes du type, dans cet ordre, avec leurs attributs (qui doivent appartenir au type). */
async function setCompleteness(c: pg.ClientBase, model: Model, typeId: number, list: CompletenessInput[]) {
  const linkTypes = new Map((await c.query<{ code: string; id: number }>('SELECT code, id FROM link_type WHERE document_type_id = $1', [typeId])).rows
    .map((r) => [r.code, r.id]))
  if (new Set(list.map((x) => x.code)).size !== list.length) throw new InvalidError('une complétude apparaît deux fois dans la liste')
  const { rows: links } = await c.query<{ attribute_id: number }>('SELECT attribute_id FROM document_type_attribute WHERE document_type_id = $1', [typeId])
  const ofType = new Set(links.map((l) => l.attribute_id))
  await c.query('DELETE FROM completeness WHERE document_type_id = $1 AND NOT (code = ANY($2))', [typeId, list.map((x) => x.code)])
  for (const [i, x] of list.entries()) {
    if (!CODE.test(x.code)) throw new InvalidError(`code de complétude « ${x.code} » invalide`)
    const ids = x.attributes.map((code) => {
      const a = model.byCode.attributes.get(code)
      if (!a || !ofType.has(a.id)) throw new InvalidError(`complétude « ${x.code} » : attribut « ${code} » absent du type`)
      return a.id
    })
    const { rows: [row] } = await c.query<{ id: number }>(
      `INSERT INTO completeness (document_type_id, code, labels, position) VALUES ($1, $2, $3, $4)
       ON CONFLICT (document_type_id, code) DO UPDATE SET labels = excluded.labels, position = excluded.position RETURNING id`,
      [typeId, x.code, labelsOf(model, x.labels ?? {}), i + 1])
    await c.query('DELETE FROM completeness_attribute WHERE completeness_id = $1', [row!.id])
    await c.query('INSERT INTO completeness_attribute SELECT $1, $2, unnest($3::int[]) ON CONFLICT DO NOTHING', [row!.id, typeId, ids])
    const links = x.links ?? []
    for (const l of links) {
      if (!linkTypes.has(l.type)) throw new InvalidError(`complétude « ${x.code} » : type de lien « ${l.type} » absent du type`)
      if (!Number.isInteger(l.minimum) || l.minimum < 1) throw new InvalidError(`complétude « ${x.code} » : au moins 1 lien « ${l.type} » attendu`)
    }
    await c.query('DELETE FROM completeness_link WHERE completeness_id = $1', [row!.id])
    await c.query('INSERT INTO completeness_link SELECT $1, $2, l, m FROM unnest($3::int[], $4::int[]) u(l, m) ON CONFLICT DO NOTHING',
      [row!.id, typeId, links.map((l) => linkTypes.get(l.type)), links.map((l) => l.minimum)])
  }
  // Les taux sont dans l'index (filtrables) : les produits du type sont réindexés.
  await c.query('INSERT INTO outbox (product_id) SELECT id FROM product WHERE document_type_id = $1', [typeId])
}

/**
 * Types de lien du type, dans cet ordre. Un type de lien supprimé retire ses liens des fiches (nouvelle version,
 * historique). La cible d'un type de lien qui a déjà des liens ne change plus.
 */
async function setLinkTypes(c: pg.ClientBase, model: Model, typeId: number, list: LinkTypeInput[], author: string) {
  if (new Set(list.map((x) => x.code)).size !== list.length) throw new InvalidError('un type de lien apparaît deux fois dans la liste')
  const current = model.typeLinks.get(typeId) ?? []
  const removed = current.filter((l) => !list.some((x) => x.code === l.code))
  for (const l of removed) {
    const { rows } = await c.query<{ product_id: number }>('SELECT DISTINCT product_id FROM product_link WHERE link_type_id = $1 ORDER BY 1', [l.id])
    const products = rows.map((r) => r.product_id)
    if (products.length) {
      await c.query('SELECT id FROM product WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE', [products])
      const { rows: versions } = await c.query<{ id: number; version: number }>(
        'UPDATE product SET version = version + 1, updated_at = now() WHERE id = ANY($1::bigint[]) RETURNING id, version', [products])
      await c.query(`INSERT INTO change_log (product_id, version, author, changes) SELECT * FROM unnest($1::bigint[], $2::int[], $3::text[], $4::jsonb[])`,
        [versions.map((v) => v.id), versions.map((v) => v.version), versions.map(() => author), versions.map(() => JSON.stringify([{ unlinked: `type de lien « ${l.code} » supprimé` }]))])
      await c.query('INSERT INTO outbox (product_id) SELECT unnest($1::bigint[])', [products])
    }
    await c.query('DELETE FROM link_type WHERE id = $1', [l.id])
  }
  for (const [i, x] of list.entries()) {
    if (!CODE.test(x.code)) throw new InvalidError(`code de type de lien « ${x.code} » invalide`)
    if (x.target !== 'product' && x.target !== 'asset') throw new InvalidError(`type de lien « ${x.code} » : cible « product » ou « asset » attendue`)
    let targetType: number | null = null
    if (x.targetType) {
      const t = model.byCode.types.get(x.targetType)
      if (x.target !== 'product' || !t || (t.kind !== 'product' && t.kind !== 'variant')) throw new InvalidError(`type de lien « ${x.code} » : type de produit ou de variante cible « ${x.targetType} » inconnu`)
      targetType = t.id
    }
    if (x.maxItems != null && (!Number.isInteger(x.maxItems) || x.maxItems < 1)) throw new InvalidError(`type de lien « ${x.code} » : nombre maximal entier ≥ 1 attendu`)
    const existing = current.find((l) => l.code === x.code)
    if (existing && existing.target !== x.target) {
      const { rows } = await c.query(LINK_TABLES.map((t) => `(SELECT 1 FROM ${t} WHERE link_type_id = $1 LIMIT 1)`).join(' UNION ALL '), [existing.id])
      if (rows.length) throw new ConflictError(`type de lien « ${x.code} » : des liens existent, sa cible ne change plus`)
    }
    await c.query(
      `INSERT INTO link_type (document_type_id, code, labels, position, target, target_type_id, max_items) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (document_type_id, code) DO UPDATE SET labels = excluded.labels, position = excluded.position, target = excluded.target,
         target_type_id = excluded.target_type_id, max_items = excluded.max_items`,
      [typeId, x.code, labelsOf(model, x.labels ?? {}), i + 1, x.target, targetType, x.maxItems ?? null])
  }
}

/** Retirer des attributs d'une complétude change le taux de tous les produits du type : ils sont réindexés. */
async function reindexCompleteness(c: pg.ClientBase, model: Model, typeIds: number[], attributeIds: number[]) {
  const touched = typeIds.filter((id) => model.completeness.get(id)?.some((x) => x.attributes.some((a) => attributeIds.includes(a))))
  if (touched.length) await c.query('INSERT INTO outbox (product_id) SELECT id FROM product WHERE document_type_id = ANY($1)', [touched])
}

/**
 * Règles admises selon le type de données, comme dans l'ancien PIM : longueur maximale d'un texte ;
 * minimum, maximum et décimales d'un nombre ; bornes d'une date. Une règle absente ne s'applique pas.
 */
function rulesOf(dataType: DataType, rules: RulesInput): Rules {
  const allowed: Record<DataType, (keyof Rules)[]> = {
    text: ['maxLength'], number: ['min', 'max', 'decimals'], date: ['min', 'max'], option: [], options: [], boolean: []
  }
  const out: Rules = {}
  for (const [key, value] of Object.entries(rules) as [keyof Rules, unknown][]) {
    if (value === null || value === undefined) continue
    if (!allowed[dataType].includes(key)) throw new InvalidError(`règle « ${key} » sans objet pour le type ${dataType}`)
    const integer = (min: number) => {
      if (!Number.isInteger(value) || (value as number) < min) throw new InvalidError(`règle « ${key} » : entier ≥ ${min} attendu`)
      return value as number
    }
    if (key === 'maxLength') out.maxLength = integer(1)
    else if (key === 'decimals') out.decimals = Math.min(integer(0), 10)
    else if (dataType === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new InvalidError(`règle « ${key} » : nombre attendu`)
      out[key] = value
    } else {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new InvalidError(`règle « ${key} » : date AAAA-MM-JJ attendue`)
      out[key] = value
    }
  }
  if (out.min !== undefined && out.max !== undefined && out.min > out.max) throw new InvalidError('règles : le minimum dépasse le maximum')
  return out
}

function labelsOf(model: Model, labels: Labels): Labels
function labelsOf(model: Model, labels: Labels, split: Labels): { kept: Labels; cleared: string[] }
function labelsOf(model: Model, labels: Labels, split?: Labels): Labels | { kept: Labels; cleared: string[] } {
  const r = textsOf(model, labels, 'libellé', 255)
  return split ? r : r.kept
}

/** Textes par langue, contrôlés et sans espaces au bord ; les langues vides sont à retirer. */
function textsOf(model: Model, texts: Labels, what: string, max: number): { kept: Labels; cleared: string[] } {
  const kept: Labels = {}
  const cleared: string[] = []
  for (const [locale, value] of Object.entries(texts)) {
    if (!model.byCode.locales.has(locale)) throw new InvalidError(`langue « ${locale} » inconnue (${what})`)
    const text = value.trim()
    if (text.length > max) throw new InvalidError(`${what} trop long en « ${locale} » (${max} caractères au plus)`)
    if (text) kept[locale] = text
    else cleared.push(locale)
  }
  return { kept, cleared }
}

export async function listChannels(t: Tenant) {
  return withTenant(t, async (c) => (await c.query<{ code: string }>('SELECT code FROM channel ORDER BY code')).rows)
}
