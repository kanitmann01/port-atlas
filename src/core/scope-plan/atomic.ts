import { existsSync, mkdirSync, rmSync } from 'node:fs'
import type { Json } from '../../shared/json.ts'
import { writeJsonAtomic } from '../registry/write.ts'

/**
 * Atomic multi-file registry commit for scope creation (ticket #213).
 *
 * Item files and the plan store are written through the same write helper;
 * if any write fails, every item file already written by this attempt is
 * removed and the plan store write never lands. The write and remove
 * functions are injectable so the rollback path is tested directly without
 * mocking a module.
 */

export interface AtomicWriteEntry {
  path: string
  value: Json
}

export interface AtomicCommitInput {
  itemWrites: readonly AtomicWriteEntry[]
  storeWrite: AtomicWriteEntry
  itemsDir: string
  itemsDirExisted: boolean
  write?: ((path: string, value: Json) => void) | undefined
  remove?: ((path: string) => void) | undefined
}

export function commitAtomicWrites(input: AtomicCommitInput): void {
  const write = input.write ?? writeJsonAtomic
  const remove =
    input.remove ??
    ((path: string): void => {
      try {
        rmSync(path, { force: true })
      } catch {
        // Keep removing the remaining files in the rollback.
      }
    })
  if (!input.itemsDirExisted) mkdirSync(input.itemsDir, { recursive: true })
  const written: string[] = []
  try {
    for (const entry of input.itemWrites) {
      write(entry.path, entry.value)
      written.push(entry.path)
    }
    write(input.storeWrite.path, input.storeWrite.value)
  } catch (error) {
    for (const path of written) remove(path)
    if (!input.itemsDirExisted) {
      try {
        if (existsSync(input.itemsDir)) rmSync(input.itemsDir, { recursive: true, force: true })
      } catch {
        // Every item file written by this attempt was already removed.
      }
    }
    throw error
  }
}
