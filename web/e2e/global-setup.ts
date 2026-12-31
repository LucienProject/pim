import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const state = fileURLToPath(new URL('./.state', import.meta.url))

/** Client de démonstration de 3 000 produits, indexé, son administrateur, et un jeton à accès complet. */
export default function setup() {
  const cli = (...args: string[]) => execFileSync('node', ['src/cli.ts', ...args, '--tenant', 'web'], {
    cwd: root, env: { ...process.env, PIM_PREFIX: 'pimweb' }, encoding: 'utf8'
  })
  cli('seed', '--products', '3000', '--locales', '2')
  cli('index')
  mkdirSync(state, { recursive: true })
  writeFileSync(`${state}/token`, cli('token', '--name', 'e2e').trim().split('\n')[0]!)
  writeFileSync(`${state}/password`, cli('admin', '--email', 'admin@e2e.test', '--name', 'Admin E2E', '--reset').trim().split('\n')[1]!)
  // Espace créé par le parcours d'inscription lors d'un passage précédent.
  execFileSync('node', ['src/cli.ts', 'drop', '--tenant', 'atelier_e2e'], { cwd: root, env: { ...process.env, PIM_PREFIX: 'pimweb' } })
}
