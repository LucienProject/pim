// Liens d'un produit, d'un nœud ou d'une valeur de liste vers des produits ou des médias, par type de lien
// (défini sur le type de document du propriétaire), ordonnés. Mêmes règles pour tous : cibles existantes et du
// bon type, nombre maximal, pas de doublon, pas de lien vers soi-même.
import type pg from 'pg'
import { canEdit, type Access } from './access.ts'
import { InvalidError } from './errors.ts'
import type { Model } from './model.ts'

/** Liens par type de lien : codes des produits ou des médias liés, dans l'ordre. Une liste remplace celle du type. */
export type LinksInput = Record<string, string[]>

export const LINKS = {
  product: { table: 'product_link', owner: 'product_id' },
  category: { table: 'category_link', owner: 'category_id' },
  option: { table: 'option_link', owner: 'option_id' },
  asset: { table: 'asset_link', owner: 'asset_id' }
} as const
export const LINK_TABLES = Object.values(LINKS).map((s) => s.table)
export type LinkStore = (typeof LINKS)[keyof typeof LINKS]
/** Propriétaire des liens : son identifiant, son type de document, et son code produit (lien vers soi-même). */
export type LinkOwner = { id: number; typeId: number | null; productCode?: string; assetCode?: string }

type LinkRow = { link_type_id: number; code: string }

export async function readLinks(c: pg.ClientBase, store: LinkStore, ownerId: number): Promise<LinkRow[]> {
  return (await c.query<LinkRow>(
    `SELECT l.link_type_id, coalesce(p.code, a.code) AS code FROM ${store.table} l
     LEFT JOIN product p ON p.id = l.target_product_id LEFT JOIN asset a ON a.id = l.target_asset_id
     WHERE l.${store.owner} = $1 ORDER BY l.link_type_id, l.position`, [ownerId])).rows
}

/** Codes liés par code de type de lien, et nombre de liens par type (pour la complétude). */
export function groupLinks(model: Model, rows: LinkRow[]): { links: Record<string, string[]>; counts: Map<number, number> } {
  const links: Record<string, string[]> = {}
  const counts = new Map<number, number>()
  for (const l of rows) {
    const type = model.linkTypes.get(l.link_type_id)
    if (!type) continue
    ;(links[type.code] ??= []).push(l.code)
    counts.set(l.link_type_id, (counts.get(l.link_type_id) ?? 0) + 1)
  }
  return { links, counts }
}

/**
 * Remplace les liens des types donnés (les autres types ne changent pas). Les cibles doivent exister :
 * un produit hors des branches du profil est introuvable pour lui, comme ailleurs. Rend l'historique.
 */
export async function writeLinks(c: pg.ClientBase, model: Model, store: LinkStore, owner: LinkOwner, input: LinksInput, access?: Access): Promise<object[]> {
  const history: object[] = []
  if (!Object.keys(input).length) return history
  if (owner.typeId === null) throw new InvalidError('sans type, aucun lien possible')
  const before = await readLinks(c, store, owner.id)
  for (const [code, targets] of Object.entries(input)) {
    const type = model.typeLinks.get(owner.typeId)?.find((l) => l.code === code)
    if (!type) throw new InvalidError(`type de lien « ${code} » absent de ce type de document`)
    if (new Set(targets).size !== targets.length) throw new InvalidError(`liens « ${code} » : une cible apparaît deux fois`)
    if (type.maxItems !== null && targets.length > type.maxItems) throw new InvalidError(`liens « ${code} » : ${type.maxItems} au plus`)
    let ids: number[]
    if (type.target === 'asset') {
      if (owner.assetCode !== undefined && targets.includes(owner.assetCode)) throw new InvalidError(`liens « ${code} » : un média ne se lie pas à lui-même`)
      const { rows } = await c.query<{ id: number; code: string }>('SELECT id, code FROM asset WHERE code = ANY($1)', [targets])
      const byCode = new Map(rows.map((r) => [r.code, r.id]))
      const unknown = targets.filter((x) => !byCode.has(x))
      if (unknown.length) throw new InvalidError(`liens « ${code} » : média(s) introuvable(s) ${unknown.join(', ')}`)
      ids = targets.map((x) => byCode.get(x)!)
    } else {
      if (owner.productCode !== undefined && targets.includes(owner.productCode)) throw new InvalidError(`liens « ${code} » : un produit ne se lie pas à lui-même`)
      const { rows } = await c.query<{ id: number; code: string; document_type_id: number; category_id: number | null }>(
        // Une variante suit les droits de son produit.
        `SELECT p.id, p.code, p.document_type_id, coalesce(p.category_id, pp.category_id) AS category_id
         FROM product p LEFT JOIN product pp ON pp.id = p.parent_id WHERE p.code = ANY($1)`, [targets])
      const byCode = new Map(rows.filter((r) => !access || access.all || canEdit(model, access, r.category_id)).map((r) => [r.code, r]))
      const unknown = targets.filter((x) => !byCode.has(x))
      if (unknown.length) throw new InvalidError(`liens « ${code} » : produit(s) introuvable(s) ${unknown.join(', ')}`)
      if (type.targetTypeId !== null) {
        const wrong = targets.filter((x) => byCode.get(x)!.document_type_id !== type.targetTypeId)
        if (wrong.length) throw new InvalidError(`liens « ${code} » : ${wrong.join(', ')} n'est pas un produit « ${model.types.get(type.targetTypeId)!.code} »`)
      }
      ids = targets.map((x) => byCode.get(x)!.id)
    }
    const previous = before.filter((l) => l.link_type_id === type.id).map((l) => l.code)
    if (sameList(previous, targets)) continue
    await replaceLinks(c, store, owner.id, type.id, type.target, ids)
    history.push({ links: { type: code, before: previous, after: targets } })
  }
  return history
}

export async function replaceLinks(c: pg.ClientBase, store: LinkStore, ownerId: number, linkTypeId: number, target: 'product' | 'asset', ids: number[]) {
  const column = target === 'asset' ? 'target_asset_id' : 'target_product_id'
  await c.query(`DELETE FROM ${store.table} WHERE ${store.owner} = $1 AND link_type_id = $2`, [ownerId, linkTypeId])
  await c.query(`INSERT INTO ${store.table} (${store.owner}, link_type_id, ${column}, position) SELECT $1, $2, t, o FROM unnest($3::bigint[]) WITH ORDINALITY u(t, o)`,
    [ownerId, linkTypeId, ids])
}

export const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i])
