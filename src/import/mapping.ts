// Correspondance colonnes -> cibles, et lecture d'une cellule selon le type de l'attribut visé.
import type pg from 'pg'
import { InvalidError } from '../errors.ts'
import { MULTI_SEPARATOR } from '../exporter.ts'
import { assertValue, type Attribute, type Model, type Value } from '../model.ts'
import type { Cell } from './read.ts'

export type Kind = 'products' | 'categories' | 'options' | 'media'
export type Field = 'code' | 'type' | 'category' | 'parent' | 'position' | 'active' | 'attribute' | 'url' | 'file_name' | 'name' | 'folder' | 'tags' | 'ignore'
/**
 * Cible d'une colonne : un champ, un libellé ou une description traduits (arborescence, listes de valeurs), un
 * attribut (traduit ou non), ou un type de lien (« link[visuels] » : codes liés, séparés par « | »).
 */
export type Target = { field: Field } | { field: 'label' | 'description'; locale: string } | { attribute: string; locale?: string } | { link: string }
export type Mapping = Record<string, Target>

export type Options = {
  /** Type des produits créés quand le fichier n'a pas de colonne « type ». */
  type?: string
  /** Cellule vide : ne rien changer (défaut) ou effacer la valeur existante. */
  emptyValues?: 'ignore' | 'erase'
  decimalSeparator?: '.' | ','
  dateFormat?: 'YYYY-MM-DD' | 'DD/MM/YYYY' | 'MM/DD/YYYY'
  /** CSV : imposent le séparateur ou l'encodage au lieu de ceux détectés. */
  separator?: string
  encoding?: 'utf-8' | 'windows-1252'
}

const FIELDS: Record<Kind, Field[]> = {
  // parent et active : lignes de variantes (code du produit parent, état actif).
  products: ['code', 'type', 'category', 'parent', 'active', 'ignore'],
  categories: ['code', 'parent', 'position', 'active', 'type', 'ignore'],
  // Une ligne par valeur : l'attribut liste, le code de la valeur.
  options: ['attribute', 'code', 'ignore'],
  // Un média par ligne : son fichier (téléchargé depuis l'URL), son nom, son type, son nœud, ses étiquettes.
  media: ['code', 'url', 'file_name', 'name', 'type', 'folder', 'tags', 'ignore']
}
/** Noms de colonnes de l'ancien PIM (modèle predefined_value), pour reprendre ses fichiers tels quels. */
const ALIASES: Partial<Record<Kind, Record<string, Field>>> = {
  options: { attribute_code: 'attribute', value_code: 'code' },
  media: { media_code: 'code', media_name: 'name', original_filename: 'file_name', media_classification_code: 'folder', media_url: 'url' }
}
/** « value_label-fr_FR » : libellé ou description traduits, à la manière de l'ancien PIM. */
const LEGACY_TEXT = /^value_(label|description)-(.+)$/
/** « name[fr_FR] » : colonne traduite, comme dans nos exports. */
const LOCALIZED = /^(.+)\[([^\]]+)\]$/

/** Proposition à partir des noms de colonnes ; ce qui n'est pas reconnu est ignoré, et signalé. */
export function proposeMapping(model: Model, kind: Kind, header: string[]): { mapping: Mapping; unknown: string[] } {
  const attributes = new Map([...model.byCode.attributes.values()].map((a) => [a.code.toLowerCase(), a]))
  const locales = new Map([...model.byCode.locales.values()].map((l) => [l.code.toLowerCase(), l]))
  const mapping: Mapping = {}
  const unknown: string[] = []
  for (const column of header) {
    if (!column) continue
    const name = column.toLowerCase()
    const m = LOCALIZED.exec(name)
    const field = FIELDS[kind].find((f) => f === name && f !== 'ignore') ?? ALIASES[kind]?.[name]
    const legacy = kind === 'options' ? LEGACY_TEXT.exec(name) : null
    if (field) mapping[column] = { field }
    else if (legacy && locales.has(legacy[2]!)) mapping[column] = { field: legacy[1] as 'label' | 'description', locale: locales.get(legacy[2]!)!.code }
    else if (m?.[1] === 'link' && [...linkCodes(model, kind)].some((x) => x.toLowerCase() === m[2])) {
      mapping[column] = { link: [...linkCodes(model, kind)].find((x) => x.toLowerCase() === m[2])! }
    }
    else if (kind !== 'products' && m?.[1] === 'label' && locales.has(m[2]!)) mapping[column] = { field: 'label', locale: locales.get(m[2]!)!.code }
    else if (kind === 'options' && m?.[1] === 'description' && locales.has(m[2]!)) mapping[column] = { field: 'description', locale: locales.get(m[2]!)!.code }
    else if (kind === 'options') {
      // Une valeur de liste n'a pas d'attributs.
      mapping[column] = { field: 'ignore' }
      unknown.push(column)
    } else if (m && attributes.get(m[1]!)?.localizable && locales.has(m[2]!)) {
      mapping[column] = { attribute: attributes.get(m[1]!)!.code, locale: locales.get(m[2]!)!.code }
    } else if (!m && attributes.has(name) && !attributes.get(name)!.localizable) mapping[column] = { attribute: attributes.get(name)!.code }
    else {
      mapping[column] = { field: 'ignore' }
      unknown.push(column)
    }
  }
  return { mapping, unknown }
}

/** Vérifie une correspondance saisie : colonnes du fichier, cibles existantes, colonne « code » unique et présente. */
/** Codes des types de lien des types de produit, des types de nœud ou des types de valeur, selon l'import. */
function linkCodes(model: Model, kind: Kind): Set<string> {
  const wanted = { products: ['product', 'variant'], categories: ['category'], options: ['value'], media: ['asset'] }[kind]
  return new Set([...model.linkTypes.values()].filter((l) => wanted.includes(model.types.get(l.typeId)?.kind ?? '')).map((l) => l.code))
}

/** Cellule de liens : codes séparés par « | », sans doublon. */
export function parseLinks(c: Cell): string[] {
  const codes = String(c).split(MULTI_SEPARATOR).map((x) => x.trim()).filter(Boolean)
  if (new Set(codes).size !== codes.length) throw new InvalidError('une cible apparaît deux fois')
  return codes
}

export function checkMapping(model: Model, kind: Kind, header: string[], mapping: Mapping): void {
  const errors: string[] = []
  const used = new Map<string, string>()
  for (const [column, target] of Object.entries(mapping)) {
    if (!header.includes(column)) errors.push(`colonne « ${column} » absente du fichier`)
    let key: string
    if ('link' in target) {
      if (!linkCodes(model, kind).has(target.link)) errors.push(`${column} : type de lien « ${target.link} » inconnu pour cet import`)
      key = `link|${target.link}`
    } else if ('attribute' in target) {
      if (kind === 'options') { errors.push(`${column} : une valeur de liste n'a pas d'attributs`); continue }
      const a = model.byCode.attributes.get(target.attribute)
      if (!a) { errors.push(`${column} : attribut « ${target.attribute} » inconnu`); continue }
      if (a.localizable !== (target.locale !== undefined)) errors.push(`${column} : « ${a.code} » ${a.localizable ? 'demande une langue' : "n'est pas traduisible"}`)
      if (target.locale !== undefined && !model.byCode.locales.has(target.locale)) errors.push(`${column} : langue « ${target.locale} » inconnue`)
      key = `${a.code}|${target.locale ?? ''}`
    } else if (target.field === 'label' || target.field === 'description') {
      if (target.field === 'label' && kind === 'products') errors.push(`${column} : libellé réservé à l'arborescence et aux listes de valeurs`)
      if (target.field === 'description' && kind !== 'options') errors.push(`${column} : description réservée aux listes de valeurs`)
      if (!model.byCode.locales.has(target.locale)) errors.push(`${column} : langue « ${target.locale} » inconnue`)
      key = `${target.field}|${target.locale}`
    } else {
      if (!FIELDS[kind].includes(target.field)) errors.push(`${column} : champ « ${target.field} » inconnu pour cet import`)
      if (target.field === 'ignore') continue
      key = target.field
    }
    if (used.has(key)) errors.push(`${column} et ${used.get(key)} visent la même cible`)
    used.set(key, column)
  }
  if (!used.has('code')) errors.push('aucune colonne ne donne le code')
  if (kind === 'options' && !used.has('attribute')) errors.push("aucune colonne ne donne l'attribut")
  if (errors.length) throw new InvalidError(`correspondance invalide\n- ${errors.join('\n- ')}`)
}

export function checkOptions(model: Model, o: Options): void {
  const kind = o.type === undefined ? undefined : model.byCode.types.get(o.type)?.kind
  if (o.type !== undefined && kind !== 'product' && kind !== 'variant') throw new InvalidError(`type de produit ou de variante « ${o.type} » inconnu`)
}

const TRUE = new Set(['true', '1', 'oui', 'yes', 'vrai', 'x'])
const FALSE = new Set(['false', '0', 'non', 'no', 'faux'])

/** Cellule oui/non (non vide). */
export function parseBoolean(c: Cell): boolean {
  if (typeof c === 'boolean') return c
  const s = String(c).trim().toLowerCase()
  if (TRUE.has(s)) return true
  if (FALSE.has(s)) return false
  throw new InvalidError(`oui/non attendu : « ${c} »`)
}

export const isEmpty = (c: Cell) => c === null || (typeof c === 'string' && c.trim() === '')

/** Cellule -> valeur de l'attribut, ou erreur lisible. Les espaces en début et fin de texte sont retirés. */
/** Par attribut option : libellé (toutes langues) ou code, en minuscules -> code. */
export type OptionLabels = Map<number, Map<string, string>>

/** Libellés des valeurs de liste des attributs du fichier : une cellule peut porter « Rouge » plutôt que red. */
export async function loadOptionLabels(c: pg.ClientBase, attributes: Attribute[]): Promise<OptionLabels> {
  const ids = attributes.filter((a) => a.data_type === 'option' || a.data_type === 'options').map((a) => a.id)
  const out: OptionLabels = new Map(ids.map((id) => [id, new Map()]))
  if (!ids.length) return out
  const { rows } = await c.query<{ attribute_id: number; code: string; labels: Record<string, string> }>(
    'SELECT attribute_id, code, labels FROM attribute_option WHERE attribute_id = ANY($1) ORDER BY position DESC, id DESC', [ids])
  for (const o of rows) {
    const map = out.get(o.attribute_id)!
    for (const label of Object.values(o.labels)) map.set(label.trim().toLowerCase(), o.code)
    map.set(o.code.toLowerCase(), o.code)
  }
  return out
}

export function parseCell(a: Attribute, c: Cell, o: Options, labels?: OptionLabels): Value {
  let v: Value
  // Code exact, sinon code ou libellé sans tenir compte de la casse ; inconnu, la validation le refusera.
  const option = (s: string) => a.options?.has(s) ? s : labels?.get(a.id)?.get(s.toLowerCase()) ?? s
  switch (a.data_type) {
    case 'option': v = option(String(c).trim()); break
    case 'options': v = [...new Set(String(c).split(MULTI_SEPARATOR).map((x) => x.trim()).filter(Boolean).map(option))]; break
    case 'number': {
      if (typeof c === 'number') v = c
      else {
        let s = String(c).replace(/[\s\u00a0\u202f]/g, '') // espaces de milliers
        if (o.decimalSeparator === ',') s = s.replace(/\./g, '').replace(',', '.')
        v = s === '' ? NaN : Number(s)
        if (!Number.isFinite(v)) throw new InvalidError(`nombre attendu : « ${c} »`)
      }
      break
    }
    case 'boolean': v = parseBoolean(c); break
    case 'date': v = c instanceof Date ? c.toISOString().slice(0, 10) : toIsoDate(String(c).trim(), o.dateFormat ?? 'YYYY-MM-DD'); break
    default: v = c instanceof Date ? c.toISOString().slice(0, 10) : String(c).trim()
  }
  assertValue(a, v)
  return v
}

function toIsoDate(s: string, format: NonNullable<Options['dateFormat']>): string {
  if (format === 'YYYY-MM-DD') return s
  const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s)
  if (!m) throw new InvalidError(`date attendue au format ${format} : « ${s} »`)
  const [day, month] = format === 'DD/MM/YYYY' ? [m[1]!, m[2]!] : [m[2]!, m[1]!]
  return `${m[3]}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
}
