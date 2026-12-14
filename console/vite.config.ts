import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'
import { defineConfig } from 'vite'
import { consoleSourceHash, writeConsoleStamp } from '../src/server/console-freshness.ts'

const consoleRoot = fileURLToPath(new URL('.', import.meta.url))

// React Fast Refresh injects an inline preamble in dev, so the dev server needs
// 'unsafe-inline' for scripts. The built console keeps the strict policy.
const contentSecurityPolicy = (): Plugin => {
  let isDev = false
  return {
    name: 'port-atlas:content-security-policy',
    configResolved(config) {
      isDev = config.command === 'serve'
    },
    transformIndexHtml() {
      const directives = [
        "default-src 'self'",
        isDev ? "script-src 'self' 'unsafe-inline'" : "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
      ]
      return [
        {
          tag: 'meta',
          attrs: {
            'http-equiv': 'Content-Security-Policy',
            content: directives.join('; '),
          },
          injectTo: 'head-prepend' as const,
        },
      ]
    },
  }
}

// Stamp the build with hashes of the console sources and of the built
// assets (tickets #169, #173): closeBundle runs after the bundle is fully
// written, so writeConsoleStamp binds the source hash to the final asset
// files. Serve recomputes both and refuses a stale bundle coded instead
// of silently presenting an old console as current.
const buildStamp = (): Plugin => ({
  name: 'port-atlas:build-stamp',
  closeBundle() {
    const outDir = fileURLToPath(new URL('dist', import.meta.url))
    const hash = consoleSourceHash(consoleRoot)
    if (hash !== null) writeConsoleStamp(outDir, hash)
  },
})

export default defineConfig({
  root: consoleRoot,
  plugins: [react(), tailwindcss(), contentSecurityPolicy(), buildStamp()],
  build: {
    outDir: fileURLToPath(new URL('dist', import.meta.url)),
    emptyOutDir: true,
  },
})
