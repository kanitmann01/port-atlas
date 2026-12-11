import { describe, expect, it } from 'vitest'
import { ATLAS_CODES } from '../core/errors.ts'
import { DanglingEdgesError } from '../core/graph/errors.ts'
import type { Provenance } from '../shared/vocab.ts'
import { importDanglingError, mergeImported } from './import.ts'

function record(provenance: Provenance, id = 'x'): { id: string; provenance: Provenance } {
  return { id, provenance }
}

describe('mergeImported', () => {
  // The rule: a parsed fact wins over a proposal whichever side it is on,
  // otherwise the record already present wins, and only an id the base did
  // not have counts as imported.
  it.each([
    [
      'no base, a parsed import',
      null,
      'parsed',
      'parsed',
      true,
      {
        kept: 1,
        merged: 0,
        replaced: 0,
        displaced: 0,
      },
    ],
    [
      'no base, a proposed import',
      null,
      'proposed',
      'proposed',
      true,
      {
        kept: 1,
        merged: 0,
        replaced: 0,
        displaced: 0,
      },
    ],
    [
      'parsed base, parsed import',
      'parsed',
      'parsed',
      'parsed',
      false,
      {
        kept: 0,
        merged: 1,
        replaced: 0,
        displaced: 1,
      },
    ],
    [
      'parsed base, proposed import',
      'parsed',
      'proposed',
      'parsed',
      false,
      {
        kept: 0,
        merged: 1,
        replaced: 0,
        displaced: 1,
      },
    ],
    [
      'proposed base, parsed import',
      'proposed',
      'parsed',
      'parsed',
      false,
      {
        kept: 0,
        merged: 1,
        replaced: 1,
        displaced: 0,
      },
    ],
    [
      'proposed base, proposed import',
      'proposed',
      'proposed',
      'proposed',
      false,
      {
        kept: 0,
        merged: 1,
        replaced: 0,
        displaced: 1,
      },
    ],
  ] as const)(
    '%s keeps one record',
    (_name, base: Provenance | null, incoming: Provenance, survivor: Provenance, imported: boolean, counts: {
      kept: number
      merged: number
      replaced: number
      displaced: number
    }) => {
      const merged = mergeImported(base === null ? [] : [record(base)], [record(incoming)])
      expect(merged.records).toHaveLength(1)
      expect(merged.records[0]?.provenance).toBe(survivor)
      expect(merged.importedIds.has('x')).toBe(imported)
      expect(merged.counts).toEqual(counts)
    },
  )

  it('names the first few records behind the counts', () => {
    const incoming = Array.from({ length: 7 }, (_, index) => record('parsed', `in-${index}`))
    const base = incoming.map((entry) => record('parsed', entry.id))
    const merged = mergeImported(base, incoming)
    expect(merged.counts).toEqual({ kept: 0, merged: 7, replaced: 0, displaced: 7 })
    expect(merged.displacedIds).toEqual(['in-0', 'in-1', 'in-2', 'in-3', 'in-4'])
    expect(merged.replacedIds).toEqual([])
  })

  it.each([
    ['parsed then proposed', 'parsed', 'proposed', 'parsed'],
    ['proposed then parsed', 'proposed', 'parsed', 'parsed'],
    ['parsed then parsed', 'parsed', 'parsed', 'parsed'],
    ['proposed then proposed', 'proposed', 'proposed', 'proposed'],
  ] as const)(
    'resolves a base id claimed twice (%s)',
    (_name, first: Provenance, second: Provenance, survivor: Provenance) => {
      const merged = mergeImported([record(first), record(second)], [])
      expect(merged.records).toHaveLength(1)
      expect(merged.records[0]?.provenance).toBe(survivor)
      expect(merged).not.toHaveProperty('duplicateBaseIds')
    },
  )
})

describe('importDanglingError', () => {
  const PRESERVED = 'the previous build is still current'

  function dangling(edgeIds: readonly string[]): DanglingEdgesError {
    return new DanglingEdgesError(
      edgeIds.map((edgeId) => ({
        edgeId,
        source: 'agent-desk:File/a',
        target: 'agent-desk:File/b',
        missing: ['agent-desk:File/b'],
      })),
      edgeIds.length,
    )
  }

  it('uses the import code for an edge the import wrote', () => {
    const error = importDanglingError(
      dangling(['imported-edge']),
      new Set(['imported-edge']),
      PRESERVED,
    )
    expect(error?.code).toBe(ATLAS_CODES.importDangling)
    expect(error?.message).toContain('imported-edge')
    expect(error?.why).toContain('agent-desk:File/b')
    expect(error?.preserved).toBe(PRESERVED)
  })

  it('leaves a base edge error alone', () => {
    expect(
      importDanglingError(dangling(['base-edge']), new Set(['imported-edge']), PRESERVED),
    ).toBeNull()
  })

  it('ignores errors that are not dangling edges', () => {
    expect(importDanglingError(new Error('boom'), new Set(['x']), PRESERVED)).toBeNull()
  })
})
