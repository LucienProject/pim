import { createApp } from './app.ts'

const app = await createApp()
app.enableShutdownHooks()
const port = Number(process.env.PORT ?? 3000)
await app.listen(port, process.env.HOST ?? '127.0.0.1')
console.log(`API PIM : http://127.0.0.1:${port}/v1`)
