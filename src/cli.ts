import { parseArgs } from 'node:util'
import { exportChannel } from './exporter.ts'
import { drainOutbox, reindex } from './indexer.ts'
import { runPurges } from './purge.ts'
import { startWorker } from './worker.ts'
import { recentMails } from './mail.ts'
import { createAdmin } from './users.ts'
import { randomBytes } from 'node:crypto'
import { ensureCatalog, migrateAll, migrateTenant, migrationStatus } from './migrations.ts'
import { seed } from './seed.ts'
import { closeTenants, createTenant, dropTenant, openTenant } from './tenants.ts'
import { createToken, revokeToken } from './tokens.ts'
import { createImport, runImport, updateImport } from './import/runs.ts'
import { copyFile, mkdtemp } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'

const USAGE = `Usage : node src/cli.ts <commande>
  create                                               crée un client vide (base et index)
  drop                                                 supprime un client, sa base et son index
  migrate                                              applique les migrations à tous les clients (ou au seul --tenant)
  status                                               version de chaque client et migrations en attente
  import  --file f.csv [--kind products|categories] [--type shoes] [--empty erase] [--dry-run]
  token   --name demo [--profile chaussures]           crée un jeton d'API (affiché une seule fois)
  revoke  --name demo                                  révoque les jetons de ce nom
  seed    --products 10000 --locales 2 --extremes 10   recrée le client et le remplit
  index                                                reconstruit l'index Elasticsearch
  drain                                                indexe les modifications en attente
  export  --channel web --out exports/web.zip [--format jsonl|csv] [--lang fr_FR,en_US] [--attributes name,color]
  Option commune : --tenant <code>, « demo » par défaut`

const { values: a, positionals: [command] } = parseArgs({
  allowPositionals: true,
  options: {
    tenant: { type: 'string' }, products: { type: 'string', default: '10000' },
    locales: { type: 'string', default: '2' }, extremes: { type: 'string', default: '10' },
    channel: { type: 'string', default: 'web' }, out: { type: 'string', default: 'exports/web.zip' },
    format: { type: 'string', default: 'jsonl' }, lang: { type: 'string' }, attributes: { type: 'string' },
    name: { type: 'string', default: 'cli' }, profile: { type: 'string' }, email: { type: 'string' },
    file: { type: 'string' }, kind: { type: 'string', default: 'products' }, type: { type: 'string' },
    empty: { type: 'string' }, 'dry-run': { type: 'boolean', default: false }, reset: { type: 'boolean', default: false }
  }
})

const int = (name: string, s: string, max: number) => {
  const n = Number(s)
  if (!Number.isInteger(n) || n < 0 || n > max) throw new Error(`--${name} : entier entre 0 et ${max} attendu`)
  return n
}
const code = a.tenant ?? 'demo'
const tenant = () => openTenant(code)

const start = performance.now()
try {
  switch (command) {
    case 'seed': {
      const o = { tenant: code, products: int('products', a.products, 500_000), locales: int('locales', a.locales, 30), extremes: int('extremes', a.extremes, 1000) }
      await seed(o, console.log)
      break
    }
    case 'create': console.log(`client créé : ${(await createTenant(code)).database}`); break
    case 'drop': await dropTenant(code); console.log(`client « ${code} » supprimé`); break
    case 'import': {
      if (!a.file) throw new Error('--file obligatoire')
      if (a.kind !== 'products' && a.kind !== 'categories') throw new Error('--kind : products ou categories')
      const t = await tenant()
      const source = join(await mkdtemp(join(tmpdir(), 'pim-cli-')), 'file') // l'import déplace le fichier reçu : on lui donne une copie
      await copyFile(a.file, source)
      const draft = await createImport(t, { source, fileName: basename(a.file), kind: a.kind })
      if (draft.analysis.unknown.length) console.log(`colonnes ignorées : ${draft.analysis.unknown.join(', ')}`)
      if (a.type || a.empty) {
        await updateImport(t, draft.id, { options: { ...(a.type ? { type: a.type } : {}), ...(a.empty === 'erase' ? { emptyValues: 'erase' as const } : {}) } })
      }
      console.log(`import ${draft.id}${a['dry-run'] ? ' (vérification seulement)' : ''} :`, await runImport(t, draft.id, a['dry-run']))
      break
    }
    case 'token': console.log(await createToken(code, a.name, a.profile ?? null)); break
    case 'revoke': console.log(`${await revokeToken(code, a.name)} jeton(s) révoqué(s)`); break
    case 'migrate': {
      if (a.tenant) {
        await ensureCatalog()
        const r = await migrateTenant(a.tenant)
        console.log(`${r.code} : ${r.applied.length ? `${r.from} → ${r.to}` : `à jour (${r.to})`}`)
        break
      }
      const outcomes = await migrateAll({ log: console.log })
      const failed = outcomes.filter((r) => r.error)
      console.log(`${outcomes.length} clients, ${failed.length} en échec`)
      if (failed.length) process.exitCode = 1
      break
    }
    case 'status': {
      const s = await migrationStatus()
      console.log(`dernière migration : ${s.latest}`)
      for (const t of s.tenants) {
        console.log(`${t.code.padEnd(20)} version ${t.schema_version}${t.pending ? `, ${t.pending} en attente` : ''}${t.status === 'active' ? '' : ` (${t.status})`}`)
      }
      break
    }
    case 'index': console.log(`${await reindex(await tenant())} produits indexés`); break
    case 'drain': console.log(`${await drainOutbox(await tenant())} modifications traitées`); break
    case 'admin': {
      // Premier administrateur d'un client créé par `create` ou `seed`. Mot de passe tiré au hasard, affiché une fois.
      if (!a.email) throw new Error('--email requis')
      const password = randomBytes(12).toString('base64url')
      await createAdmin(code, a.email, a.name === 'cli' ? a.email : a.name, password, a.reset)
      console.log(`administrateur ${a.email} de « ${code} » ; mot de passe${a.reset ? '' : ' (si le compte est nouveau)'} :\n${password}`)
      break
    }
    case 'mails':
      for (const m of (await recentMails()).reverse()) console.log(`${m.created_at.toISOString()}  ${m.recipient} — ${m.subject}\n${m.body}\n`)
      break
    case 'worker': {
      // Tourne jusqu'à SIGTERM/SIGINT : cesse alors de prendre des tâches et termine celles en cours.
      const worker = await startWorker()
      console.log(`worker ${worker.id} prêt`)
      await new Promise<void>((resolve) => { process.once('SIGTERM', resolve); process.once('SIGINT', resolve) })
      console.log('arrêt : fin des tâches en cours…')
      await worker.stop()
      break
    }
    case 'purge': console.log(`${await runPurges(await tenant())} produit(s) modifié(s) par les effacements en attente`); break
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
