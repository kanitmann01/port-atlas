import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadPortItems } from './items.ts'

const dirs: string[] = []

function tempRegistry(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-items-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

const validItem = {
  schemaVersion: 1,
  id: 'F-012',
  title: 'Ask flow',
  area: 'Ask',
  parity: 'none',
  sourceNodeIds: [],
  links: [],
  tickets: [],
}

describe('loadPortItems', () => {
  it('returns an empty list when the items folder does not exist', () => {
    expect(loadPortItems(tempRegistry())).toEqual([])
  })

  it('reads item files in name order and ignores other files', () => {
    const registry = tempRegistry()
    const dir = join(registry, 'items')
    mkdirSync(dir)
    writeFileSync(join(dir, 'F-012.json'), JSON.stringify(validItem))
    writeFileSync(join(dir, 'notes.txt'), 'not an item')
    expect(loadPortItems(registry).map((item) => item.id)).toEqual(['F-012'])
  })

  it('refuses an item file that does not match the schema', () => {
    const registry = tempRegistry()
    const dir = join(registry, 'items')
    mkdirSync(dir)
    writeFileSync(join(dir, 'F-012.json'), JSON.stringify({ ...validItem, parity: 'done' }))
    expect(() => loadPortItems(registry)).toThrow(/F-012\.json/)
  })

  it('refuses an item file that is not JSON', () => {
    const registry = tempRegistry()
    const dir = join(registry, 'items')
    mkdirSync(dir)
    writeFileSync(join(dir, 'F-012.json'), '{broken')
    expect(() => loadPortItems(registry)).toThrow(/F-012\.json/)
  })
})
