import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Json } from '../../shared/json.ts'
import { writeJsonAtomic } from '../registry/write.ts'
import { commitAtomicWrites } from './atomic.ts'

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-scope-atomic-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

describe('scope creation atomic writes (ticket #213)', () => {
  it('rolls back earlier item writes when a later item write fails', () => {
    const root = tempDir()
    const itemsDir = join(root, 'items')
    const first = join(itemsDir, 'F-001.json')
    const second = join(itemsDir, 'F-002.json')
    const store = join(root, 'scope-plans.json')
    let calls = 0
    let failure: unknown
    try {
      commitAtomicWrites({
        itemWrites: [
          { path: first, value: { id: 'F-001' } },
          { path: second, value: { id: 'F-002' } },
        ],
        storeWrite: { path: store, value: { schemaVersion: 1 } },
        itemsDir,
        itemsDirExisted: false,
        write: (path: string, value: Json) => {
          calls += 1
          if (calls === 2) throw new Error('disk full on second item')
          writeJsonAtomic(path, value)
        },
      })
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe('disk full on second item')
    expect(existsSync(first)).toBe(false)
    expect(existsSync(second)).toBe(false)
    expect(existsSync(store)).toBe(false)
    expect(existsSync(itemsDir)).toBe(false)
  })

  it('rolls back every item write when the plan store write fails', () => {
    const root = tempDir()
    const itemsDir = join(root, 'items')
    const first = join(itemsDir, 'F-001.json')
    const second = join(itemsDir, 'F-003.json')
    const store = join(root, 'scope-plans.json')
    expect(() =>
      commitAtomicWrites({
        itemWrites: [
          { path: first, value: { id: 'F-001' } },
          { path: second, value: { id: 'F-003' } },
        ],
        storeWrite: { path: store, value: { schemaVersion: 1 } },
        itemsDir,
        itemsDirExisted: false,
        write: (path: string, value: Json) => {
          if (path === store) throw new Error('store rename failed')
          writeJsonAtomic(path, value)
        },
      }),
    ).toThrow('store rename failed')
    expect(existsSync(first)).toBe(false)
    expect(existsSync(second)).toBe(false)
    expect(existsSync(store)).toBe(false)
    expect(existsSync(itemsDir)).toBe(false)
  })
})
