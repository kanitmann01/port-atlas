import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { canonicalJson, type Json } from '../../shared/json.ts'

let writeCount = 0

/**
 * A temporary sibling unique to this process and this write, so two writers
 * (a decision and a swarm retry, say) never share one file.
 */
export function temporaryPath(path: string): string {
  writeCount += 1
  return `${path}.${process.pid}.${writeCount}.tmp`
}

/**
 * Write one JSON record atomically: a temporary sibling renamed into place, so
 * a crash never leaves half a file. Keys are sorted, so equal records always
 * print the same and git diffs stay small.
 */
export function writeJsonAtomic(path: string, value: Json): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = temporaryPath(path)
  writeFileSync(temporary, `${canonicalJson(value)}\n`, 'utf8')
  try {
    renameSync(temporary, path)
  } catch (error) {
    // The target never changes on a failed rename; do not leave the temp behind.
    rmSync(temporary, { force: true })
    throw error
  }
}
