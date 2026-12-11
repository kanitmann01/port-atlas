import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const dirs: string[] = []

/** A fresh directory for an export fixture, removed by cleanupDirs. */
export function tempExport(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agent-desk-export-'))
  dirs.push(dir)
  return dir
}

/** Write one file of a fixture export, creating its directories. */
export function writeFile(root: string, path: string, content: string): void {
  const full = join(root, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

/** Remove every fixture directory this worker created. */
export function cleanupDirs(): void {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs.length = 0
}
