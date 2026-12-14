import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'
import { defineConfig } from 'vite'
import {
  CONSOLE_STAMP_FILE,
  consoleAssetHash,
  consoleSourceHash,
} from '../src/server/console-freshness.ts'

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

/**
 * The only stamp writer in the tree (ticket #173): deliberately kept here
 * in the build config instead of the shared freshness module, so no server
 * or test code path can stamp a folder without building it. That caller
 * isolation, not the hashes, is what prevents the post-#169 walkthrough
 * failure; the hashes themselves are tamper-evidence (they prove the
 * files still match what a genuine build stamped), not adversarial
 * resistance. Throws when the folder holds no asset, preserving the
 * refusal to stamp an unbuilt folder.
 */
function writeConsoleStamp(consoleDir: string, sha256: string): void {
  const assetSha256 = consoleAssetHash(consoleDir)
  if (assetSha256 === null) {
    throw new Error(`cannot stamp ${consoleDir}: it holds no built assets`)
  }
  const stamp = { version: 1, sha256, assetSha256 }
  writeFileSync(join(consoleDir, CONSOLE_STAMP_FILE), `${JSON.stringify(stamp, null, 2)}\n`)
}

// Stamp the build with hashes of the console sources and of the built
// assets (tickets #169, #173): closeBundle runs after the bundle is fully
// written, so the stamp binds the source hash to the final asset files.
// Serve recomputes both and refuses coded when either no longer matches
// the files this build stamped.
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
