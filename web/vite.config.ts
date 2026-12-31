import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// L'API est servie sous /v1 : en développement comme en prévisualisation, on la relaie (pas de CORS à gérer).
const api = { '/v1': process.env.PIM_API ?? 'http://127.0.0.1:3000' }

export default defineConfig({
  plugins: [react()],
  server: { proxy: api },
  preview: { proxy: api }
})
