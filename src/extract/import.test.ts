import { describe, expect, it } from 'vitest'
import type { Provenance } from '../shared/vocab.ts'
import { mergeImported } from './build.ts'

function record(provenance: Provenance, id = 'x'): { id: string; provenance: Provenance } {
  return { id, provenance }
}

describe('mergeImported', () => {
  // The rule: a parsed fact wins over a proposal whichever side it is on,
  // otherwise the record already present wins, and only an id the base did
  // not have counts as imported.
  it.each([
    ['no base, a parsed import', null, 'parsed', 'parsed', true],
    ['no base, a proposed import', null, 'proposed', 'proposed', true],
    ['parsed base, parsed import', 'parsed', 'parsed', 'parsed', false],
    ['parsed base, proposed import', 'parsed', 'proposed', 'parsed', false],
    ['proposed base, parsed import', 'proposed', 'parsed', 'parsed', false],
    ['proposed base, proposed import', 'proposed', 'proposed', 'proposed', false],
  ] as const)(
    '%s keeps one record',
    (_name, base: Provenance | null, incoming: Provenance, survivor: Provenance, imported: boolean) => {
      const merged = mergeImported(base === null ? [] : [record(base)], [record(incoming)])
      expect(merged.records).toHaveLength(1)
      expect(merged.records[0]?.provenance).toBe(survivor)
      expect(merged.importedIds.has('x')).toBe(imported)
      expect(merged.duplicateBaseIds).toEqual([])
    },
  )

  it.each([
    ['parsed then proposed', 'parsed', 'proposed', 'parsed', []],
    ['proposed then parsed', 'proposed', 'parsed', 'parsed', []],
    ['parsed then parsed', 'parsed', 'parsed', 'parsed', ['x']],
    ['proposed then proposed', 'proposed', 'proposed', 'proposed', ['x']],
  ] as const)(
    'resolves a duplicate base id (%s)',
    (_name, first: Provenance, second: Provenance, survivor: Provenance, duplicates: readonly string[]) => {
      const merged = mergeImported([record(first), record(second)], [])
      expect(merged.records).toHaveLength(1)
      expect(merged.records[0]?.provenance).toBe(survivor)
      expect(merged.duplicateBaseIds).toEqual(duplicates)
    },
  )
})
