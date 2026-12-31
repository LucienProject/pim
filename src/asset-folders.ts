// Arbre des médias, comme le catalogue des médias de l'ancien PIM : des nœuds pour ranger la médiathèque,
// distincts de l'arborescence des produits. Un média occupe au plus un nœud.
import type pg from 'pg'
import { withTenant, type Tenant } from './db.ts'
import { ConflictError, InvalidError, NotFoundError } from './errors.ts'
import { loadModel } from './model.ts'

export type FolderView = { code: string; parent: string | null; path: string; position: number; labels: Record<string, string>; media: number }
export type FolderInput = { code: string; parent?: string | null; position?: number; labels?: Record<string, string> }
export type FolderPatch = { parent?: string | null; position?: number; labels?: Record<string, string> }

const CODE = /^[A-Za-z0-9_-]{1,150}$/

/** Tous les nœuds, parents avant enfants, frères dans l'ordre (position, code) ; avec le nombre de médias rangés. */
export async function listFolders(t: Tenant): Promise<FolderView[]> {
  return withTenant(t, async (c) => (await c.query<FolderView>(
    `WITH RECURSIVE tree AS (
       SELECT id, code, parent_id, position, labels, code::text AS path, ARRAY[lpad(position::text, 10, '0') || code] AS sort FROM asset_folder WHERE parent_id IS NULL
       UNION ALL
       SELECT f.id, f.code, f.parent_id, f.position, f.labels, t.path || '/' || f.code, t.sort || (lpad(f.position::text, 10, '0') || f.code)
       FROM asset_folder f JOIN tree t ON f.parent_id = t.id)
     SELECT t.code, p.code AS parent, t.path, t.position, t.labels, (SELECT count(*)::int FROM asset a WHERE a.folder_id = t.id) AS media
     FROM tree t LEFT JOIN asset_folder p ON p.id = t.parent_id ORDER BY t.sort`)).rows)
}

export async function createFolder(t: Tenant, input: FolderInput): Promise<FolderView> {
  await withTenant(t, async (c) => {
    if (!CODE.test(input.code)) throw new InvalidError(`code de nœud « ${input.code} » invalide (lettres, chiffres, _ et -)`)
    const labels = await labelsOf(c, input.labels ?? {})
    const parent = input.parent ? await idOf(c, input.parent, 'parent') : null
    const { rowCount } = await c.query(
      `INSERT INTO asset_folder (code, parent_id, position, labels) VALUES ($1, $2, $3, $4) ON CONFLICT (code) DO NOTHING`,
      [input.code, parent, input.position ?? 0, labels])
    if (!rowCount) throw new ConflictError(`le nœud « ${input.code} » existe déjà dans l'arbre des médias`)
  })
  return findFolder(t, input.code)
}

/** Déplacer un nœud (parent) emmène ses sous-nœuds et ses médias ; une boucle est refusée par la base. */
export async function patchFolder(t: Tenant, code: string, patch: FolderPatch): Promise<FolderView> {
  await withTenant(t, async (c) => {
    const id = await idOf(c, code)
    if (patch.parent !== undefined) await c.query('UPDATE asset_folder SET parent_id = $2 WHERE id = $1', [id, patch.parent === null ? null : await idOf(c, patch.parent, 'parent')])
    if (patch.position !== undefined) await c.query('UPDATE asset_folder SET position = $2 WHERE id = $1', [id, patch.position])
    if (patch.labels) await c.query('UPDATE asset_folder SET labels = $2 WHERE id = $1', [id, await labelsOf(c, patch.labels)])
  })
  return findFolder(t, code)
}

/** Seul un nœud vide (ni sous-nœud, ni média) se supprime. */
export async function deleteFolder(t: Tenant, code: string): Promise<void> {
  await withTenant(t, async (c) => {
    const id = await idOf(c, code)
    const { rows: [n] } = await c.query<{ children: number; media: number }>(
      `SELECT (SELECT count(*)::int FROM asset_folder WHERE parent_id = $1) AS children, (SELECT count(*)::int FROM asset WHERE folder_id = $1) AS media`, [id])
    if (n!.children || n!.media) throw new ConflictError(`le nœud « ${code} » range ${n!.children} sous-nœud(s) et ${n!.media} média(s) : videz-le d'abord`)
    await c.query('DELETE FROM asset_folder WHERE id = $1', [id])
  })
}

async function findFolder(t: Tenant, code: string): Promise<FolderView> {
  const f = (await listFolders(t)).find((x) => x.code === code)
  if (!f) throw new NotFoundError(`nœud « ${code} » introuvable dans l'arbre des médias`)
  return f
}

async function idOf(c: pg.ClientBase, code: string, what?: 'parent'): Promise<number> {
  const { rows: [f] } = await c.query<{ id: number }>('SELECT id FROM asset_folder WHERE code = $1', [code])
  if (!f) {
    if (what) throw new InvalidError(`nœud parent « ${code} » introuvable dans l'arbre des médias`)
    throw new NotFoundError(`nœud « ${code} » introuvable dans l'arbre des médias`)
  }
  return f.id
}

async function labelsOf(c: pg.ClientBase, labels: Record<string, string>): Promise<Record<string, string>> {
  const model = await loadModel(c)
  const out: Record<string, string> = {}
  for (const [locale, label] of Object.entries(labels)) {
    if (!model.byCode.locales.has(locale)) throw new InvalidError(`langue « ${locale} » inconnue dans les libellés`)
    const text = label.trim()
    if (text.length > 255) throw new InvalidError(`libellé trop long en « ${locale} » (255 caractères au plus)`)
    if (text) out[locale] = text
  }
  return out
}
