import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The package root: two folders above src/server. */
export function packageRoot(): string {
  return fileURLToPath(new URL('../../', import.meta.url))
}

/** The application version, as package.json declares it. */
export function packageVersion(): string {
  const raw = JSON.parse(readFileSync(join(packageRoot(), 'package.json'), 'utf8')) as {
    version?: string
  }
  return raw.version ?? '0.0.0'
}

/** Where the built console lives: console/dist under the package root. */
export function defaultConsoleDir(): string {
  return join(packageRoot(), 'console', 'dist')
}
