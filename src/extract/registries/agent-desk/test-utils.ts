import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Node, NodeRepo } from '../../../shared/contracts.ts'
import { fileNodeId } from '../../../shared/ids.ts'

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

/** The File node the substrate would emit for one export path. */
export function substrateFile(path: string, repo: NodeRepo = 'agent-desk'): Node {
  return {
    id: fileNodeId(repo, path),
    repo,
    kind: 'File',
    label: basename(path),
    file: path,
    props: {},
    provenance: 'parsed',
    extractor: 'graphify-ts',
  }
}

/** Remove every fixture directory this worker created. */
export function cleanupDirs(): void {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs.length = 0
}
