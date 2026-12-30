// Droits par branche de l'arborescence interne. Un profil voit et modifie les produits rangés sous ses
// branches, sous-nœuds compris ; les produits non rangés sont réservés aux profils à accès complet.
import type pg from 'pg'
import { ancestors, type Model } from './model.ts'
import { ForbiddenError, NotFoundError } from './errors.ts'

export type Access = { profile: string; all: boolean; branches: Set<number> }

export async function loadAccess(c: pg.ClientBase, profile: string): Promise<Access> {
  const { rows: [p] } = await c.query<{ id: number; all_categories: boolean }>(
    'SELECT id, all_categories FROM access_profile WHERE code = $1', [profile])
  if (!p) throw new NotFoundError(`profil « ${profile} » introuvable`)
  const { rows } = await c.query<{ category_id: number }>(
    'SELECT category_id FROM access_profile_category WHERE profile_id = $1', [p.id])
  return { profile, all: p.all_categories, branches: new Set(rows.map((r) => r.category_id)) }
}

/** Clause Elasticsearch à ajouter à toute recherche faite pour ce profil, ou null s'il voit tout. */
export function accessQuery(a: Access): object | null {
  if (a.all) return null
  // Chaque document porte son nœud et tous ses ancêtres : un seul terms couvre les branches entières.
  return a.branches.size ? { terms: { category: [...a.branches] } } : { match_none: {} }
}

export function canEdit(model: Model, a: Access, categoryId: number | null): boolean {
  if (a.all) return true
  return categoryId !== null && ancestors(model, categoryId).some((id) => a.branches.has(id))
}

export function assertCanEdit(model: Model, a: Access | undefined, categoryId: number | null): void {
  if (a && !canEdit(model, a, categoryId)) throw new ForbiddenError(`accès refusé au profil « ${a.profile} »`)
}
