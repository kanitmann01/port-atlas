import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SliceCache } from './cache.ts'

function cache(): SliceCache {
  return new SliceCache(join(mkdtempSync(join(tmpdir(), 'atlas-slices-')), 'graph.db'))
}

describe('the slice cache', () => {
  it('stores a slice record and reuses only a succeeded slice of the same task and digest', () => {
    const slices = cache()
    expect(slices.findByDigest('ontology', 'abc')).toBe(null)
    slices.save({
      key: 'k1',
      task: 'ontology',
      inputDigest: 'abc',
      state: 'succeeded',
      tokensUsed: 42,
      result: '{"ok":true}',
    })
    const found = slices.findByDigest('ontology', 'abc')
    expect(found?.result).toBe('{"ok":true}')
    expect(found?.tokensUsed).toBe(42)
    // The row's write time rides along (ticket #183): the generation a
    // later Review rejection is compared against.
    expect(found?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(slices.findByDigest('mining', 'abc')).toBe(null)
    expect(slices.findByDigest('ontology', 'other')).toBe(null)

    // A failed slice is never reused; a cached one is.
    slices.save({
      key: 'k2',
      task: 'ontology',
      inputDigest: 'def',
      state: 'failed',
      tokensUsed: 0,
      result: null,
    })
    expect(slices.findByDigest('ontology', 'def')).toBe(null)
    slices.save({
      key: 'k1',
      task: 'ontology',
      inputDigest: 'abc',
      state: 'cached',
      tokensUsed: 42,
      result: '{"ok":true}',
    })
    expect(slices.get('k1')?.state).toBe('cached')
    expect(slices.findByDigest('ontology', 'abc')?.state).toBe('cached')
    slices.close()
  })
})
