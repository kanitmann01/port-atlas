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

/**
 * Where the built console lives: console/dist under the package root,
 * unless PORT_ATLAS_CONSOLE_DIR names another built folder (the serve
 * seam tests point it at a fixture bundle; ticket 169).
 */
export function defaultConsoleDir(): string {
  const override = process.env.PORT_ATLAS_CONSOLE_DIR
  if (override !== undefined && override !== '') return override
  return join(packageRoot(), 'console', 'dist')
}
