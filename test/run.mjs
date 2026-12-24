// Runs test/*.test.ts through Vite, so the tests load the same TypeScript the extension ships.
import { spawn } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const file = process.argv[2]
if (!file) {
  // One process per file: they run at the same time and share no state
  const files = readdirSync(new URL('.', import.meta.url)).filter((f) => f.endsWith('.test.ts'))
  const run = (f) =>
    new Promise((resolve) =>
      spawn(process.execPath, [fileURLToPath(import.meta.url), f], { stdio: 'inherit' }).on('close', resolve)
    )
  const codes = await Promise.all(files.map(run))
  process.exit(codes.every((code) => code === 0) ? 0 : 1)
}

const root = fileURLToPath(new URL('..', import.meta.url))
const server = await createServer({
  root,
  configFile: false,
  logLevel: 'error',
  appType: 'custom',
  server: { middlewareMode: true, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
  define: { 'import.meta.env.VITE_TMDB_READ_TOKEN': '"test"' },
  resolve: { alias: { 'webextension-polyfill': fileURLToPath(new URL('./fake-browser.ts', import.meta.url)) } },
})
await server.ssrLoadModule(`/test/${file}`)
await server.close()
