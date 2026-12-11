import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { canonicalJson, type Json } from '../../shared/json.ts'

/**
 * Write one JSON record atomically: a temporary sibling renamed into place, so
 * a crash never leaves half a file. Keys are sorted, so equal records always
 * print the same and git diffs stay small.
 */
export function writeJsonAtomic(path: string, value: Json): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.tmp`
  writeFileSync(temporary, `${canonicalJson(value)}\n`, 'utf8')
  renameSync(temporary, path)
}
