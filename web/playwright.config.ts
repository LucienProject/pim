import { defineConfig } from '@playwright/test'

// Une API et une application dédiées aux tests : préfixe pimweb, ports à part, fichiers dans e2e/.state.
const API = 'http://127.0.0.1:3999'
export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  workers: 1,
  reporter: [['list']],
  globalSetup: './e2e/global-setup.ts',
  use: { baseURL: 'http://127.0.0.1:4999', locale: 'fr-FR', viewport: { width: 1440, height: 900 } },
  webServer: [
    {
      command: 'node --enable-source-maps ../dist/api/main.js', url: `${API}/v1/health`, reuseExistingServer: false,
      env: { PORT: '3999', PIM_PREFIX: 'pimweb', PIM_EXPORTS: 'e2e/.state/exports', PIM_IMPORTS: 'e2e/.state/imports', PIM_MEDIA: 'e2e/.state/media' }
    },
    {
      // Worker : exports, imports et effacements. Il n'écoute aucun port : rien à attendre. L'import des médias télécharge
      // ici depuis un serveur local du parcours : adresses internes permises pour ces essais seulement.
      command: 'node ../src/cli.ts worker',
      env: { PIM_PREFIX: 'pimweb', PIM_EXPORTS: 'e2e/.state/exports', PIM_IMPORTS: 'e2e/.state/imports', PIM_MEDIA: 'e2e/.state/media', PIM_IMPORT_PRIVATE_URLS: '1' }
    },
    { command: 'npx vite preview --port 4999 --strictPort --host 127.0.0.1', url: 'http://127.0.0.1:4999', env: { PIM_API: API } }
  ]
})
