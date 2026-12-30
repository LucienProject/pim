import { parseArgs } from 'node:util'
import { exportChannel } from './exporter.ts'
import { drainOutbox, reindex } from './indexer.ts'
import { seed } from './seed.ts'
import { closeTenants, createTenant, dropTenant, openTenant } from './tenants.ts'

const USAGE = `Usage : node src/cli.ts <commande>
  create                                               crée un client vide (base et index)
  drop                                                 supprime un client, sa base et son index
  seed    --products 10000 --locales 2 --extremes 10   recrée le client et le remplit
  index                                                reconstruit l'index Elasticsearch
  drain                                                indexe les modifications en attente
  export  --channel web --out exports/web.zip [--format jsonl|csv] [--lang fr_FR,en_US] [--attributes name,color]
  Option commune : --tenant demo`

const { values: a, positionals: [command] } = parseArgs({
  allowPositionals: true,
  options: {
    tenant: { type: 'string', default: 'demo' }, products: { type: 'string', default: '10000' },
    locales: { type: 'string', default: '2' }, extremes: { type: 'string', default: '10' },
    channel: { type: 'string', default: 'web' }, out: { type: 'string', default: 'exports/web.zip' },
    format: { type: 'string', default: 'jsonl' }, lang: { type: 'string' }, attributes: { type: 'string' }
  }
})

const int = (name: string, s: string, max: number) => {
  const n = Number(s)
  if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`--${name} : entier entre 0 et ${max} attendu`)
  return n
}
const tenant = () => openTenant(a.tenant!)

const start = performance.now()
try {
  switch (command) {
    case 'seed': {
      const o = { tenant: a.tenant, products: int('products', a.products, 500_000), locales: int('locales', a.locales, 30), extremes: int('extremes', a.extremes, 1000) }
      await seed(o, console.log)
      break
    }
    case 'create': console.log(`client créé : ${(await createTenant(a.tenant!)).database}`); break
    case 'drop': await dropTenant(a.tenant!); console.log(`client « ${a.tenant} » supprimé`); break
    case 'index': console.log(`${await reindex(await tenant())} produits indexés`); break
    case 'drain': console.log(`${await drainOutbox(await tenant())} modifications traitées`); break
    case 'export': {
      if (a.format !== 'jsonl' && a.format !== 'csv') throw new Error('--format : jsonl ou csv')
      console.log(await exportChannel(await tenant(), {
        channel: a.channel, out: a.out, format: a.format, log: console.log,
        locales: a.lang?.split(','), attributes: a.attributes?.split(',')
      }))
      break
    }
    default: console.log(USAGE); process.exitCode = command ? 1 : 0
  }
  if (command) {
    console.log(`durée ${((performance.now() - start) / 1000).toFixed(1)} s, mémoire max ${Math.round(process.resourceUsage().maxRSS / 1024)} Mo`)
  }
} catch (e) {
  console.error(`Erreur : ${(e as Error).message}`)
  process.exitCode = 1
} finally {
  await closeTenants()
}
