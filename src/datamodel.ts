// Lecture du modèle de données d'un client, par code.
import { withTenant, type Tenant } from './db.ts'
import { NotFoundError } from './errors.ts'

export async function listLocales(t: Tenant) {
  return withTenant(t, async (c) => (await c.query<{ code: string; fallback: string | null }>(
    `SELECT l.code, f.code AS fallback FROM locale l LEFT JOIN locale f ON f.id = l.fallback_id ORDER BY l.id`)).rows)
}

export async function listDocumentTypes(t: Tenant) {
  return withTenant(t, async (c) => (await c.query<{ code: string; kind: string; attributes: number }>(
    `SELECT d.code, d.kind, count(a.attribute_id)::int AS attributes FROM document_type d
     LEFT JOIN document_type_attribute a ON a.document_type_id = d.id GROUP BY d.id ORDER BY d.id`)).rows)
}

export async function getDocumentType(t: Tenant, code: string) {
  return withTenant(t, async (c) => {
    const { rows: [d] } = await c.query<{ id: number; code: string; kind: string }>('SELECT id, code, kind FROM document_type WHERE code = $1', [code])
    if (!d) throw new NotFoundError(`type de document « ${code} » introuvable`)
    const { rows } = await c.query(
      `SELECT a.code, a.data_type AS "dataType", a.localizable, a.filterable FROM document_type_attribute t
       JOIN attribute a ON a.id = t.attribute_id WHERE t.document_type_id = $1 ORDER BY t.position, a.id`, [d.id])
    return { code: d.code, kind: d.kind, attributes: rows }
  })
}

/** Attributs du client par pages, dans l'ordre de création. */
export async function listAttributes(t: Tenant, after = 0, limit = 500) {
  return withTenant(t, async (c) => {
    const { rows } = await c.query<{ id: number; code: string }>(
      `SELECT id, code, data_type AS "dataType", localizable, filterable FROM attribute WHERE id > $1 ORDER BY id LIMIT $2`, [after, limit])
    return { items: rows.map(({ id, ...a }) => a), next: rows.length === limit ? String(rows.at(-1)!.id) : null }
  })
}

export async function listChannels(t: Tenant) {
  return withTenant(t, async (c) => (await c.query<{ code: string }>('SELECT code FROM channel ORDER BY code')).rows)
}
