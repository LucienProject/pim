const ES = process.env.ES_URL ?? 'http://127.0.0.1:59200'
export const INDEX = process.env.ES_INDEX ?? 'products'

export async function es<T = any>(method: string, path: string, body?: object | string): Promise<T> {
  const r = await fetch(`${ES}${path}`, {
    method,
    headers: { 'content-type': typeof body === 'string' ? 'application/x-ndjson' : 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
  })
  const text = await r.text()
  if (!r.ok) throw new Error(`Elasticsearch ${method} ${path} : ${r.status} ${text.slice(0, 500)}`)
  return JSON.parse(text) as T
}

export async function createIndex(): Promise<void> {
  await es('DELETE', `/${INDEX}?ignore_unavailable=true`)
  await es('PUT', `/${INDEX}`, {
    settings: { number_of_shards: 1, number_of_replicas: 0, refresh_interval: '30s' },
    mappings: {
      dynamic: 'strict',
      _source: { enabled: false },
      properties: {
        tenant_id: { type: 'integer' },
        product_id: { type: 'long' },
        type_id: { type: 'integer' },
        version: { type: 'integer' },
        // Un seul champ pour tous les attributs et toutes les langues : le mapping ne grossit jamais.
        f: { type: 'flattened' }
      }
    }
  })
}

export type Hits = { total: number; items: { id: number; version: number }[] }

/** Exécute plusieurs requêtes sur la même vue figée de l'index. `total` est exact, `items` limité à `size`. */
export async function searchAll(pit: string, queries: object[], size: number): Promise<Hits[]> {
  const body = queries.map((query) => '{}\n' + JSON.stringify({
    size, query, pit: { id: pit, keep_alive: '10m' }, _source: false, track_total_hits: true,
    docvalue_fields: ['version'], sort: [{ product_id: 'asc' }]
  }) + '\n').join('')
  const r = await es('POST', '/_msearch', body)
  return r.responses.map((x: any): Hits => {
    if (x.error || x.timed_out || x._shards.failed) {
      throw new Error(`Elasticsearch : réponse partielle ${JSON.stringify(x.error ?? '').slice(0, 300)}`)
    }
    return { total: x.hits.total.value, items: x.hits.hits.map((h: any) => ({ id: h.sort[0], version: h.fields.version[0] })) }
  })
}
