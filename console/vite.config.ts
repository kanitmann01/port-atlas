import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'
import { defineConfig } from 'vite'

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

export default defineConfig({
  root: consoleRoot,
  plugins: [react(), tailwindcss(), contentSecurityPolicy()],
  build: {
    outDir: fileURLToPath(new URL('dist', import.meta.url)),
    emptyOutDir: true,
  },
})
