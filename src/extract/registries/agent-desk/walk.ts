import { readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

/** Directories that never hold registries: VCS data, caches and dead code. */
const SKIP_DIRS = new Set([
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  'build',
  'dist',
  'archive',
  '.pytest_cache',
  '.worktrees',
])

/** Every file under the export, as sorted POSIX paths relative to its root. */
export function walkFiles(root: string): string[] {
  const files: string[] = []
  const visit = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
        visit(full)
      } else if (entry.isFile()) {
        files.push(relative(root, full).split(sep).join('/'))
      }
    }
  }
  visit(root)
  return files
}
