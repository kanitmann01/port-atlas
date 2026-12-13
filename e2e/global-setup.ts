import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultConsoleDir } from '../src/server/paths.ts'

/**
 * Build the console once for every journey test, the same build the render
 * check drives. Per-test fixture workspaces are prepared in e2e/fixture.ts.
 */
export default function globalSetup(): void {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const vite = join(root, 'node_modules', 'vite', 'bin', 'vite.js')
  const result = spawnSync(
    process.execPath,
    [vite, 'build', '--config', 'console/vite.config.ts'],
    { cwd: root, stdio: 'inherit' },
  )
  if (result.status !== 0) {
    throw new Error(`vite build exited with ${result.status ?? 'no status'}`)
  }
  if (!existsSync(join(defaultConsoleDir(), 'index.html'))) {
    throw new Error('The console build wrote no index.html')
  }
}
