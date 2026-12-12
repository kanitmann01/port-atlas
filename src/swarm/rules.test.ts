import { describe, expect, it } from 'vitest'
import {
  outcomeError,
  preflight,
  progressPercent,
  proposalId,
  retryAfterFailure,
  retryableSlices,
  runOutcome,
  sliceInputDigest,
  sliceKey,
} from './rules.ts'

describe('the retry rule', () => {
  it('retries a failed slice exactly once and then fails it', () => {
    expect(retryAfterFailure(1)).toBe('retry')
    expect(retryAfterFailure(2)).toBe('fail')
    expect(retryAfterFailure(3)).toBe('fail')
  })
})

describe('progress', () => {
  it('caps a running job at 95 percent and shows the real total when finished', () => {
    expect(progressPercent(0, 4, false)).toBe(0)
    expect(progressPercent(2, 4, false)).toBe(50)
    expect(progressPercent(4, 4, false)).toBe(95)
    expect(progressPercent(4, 4, true)).toBe(100)
    expect(progressPercent(3, 4, true)).toBe(75)
    expect(progressPercent(0, 0, true)).toBe(100)
  })
})

describe('the outcome rule', () => {
  it('ends a run succeeded, failed, partial or cancelled', () => {
    expect(
      runOutcome({ cancelled: false, slices: [{ state: 'succeeded' }, { state: 'cached' }] }),
    ).toBe('succeeded')
    expect(
      runOutcome({ cancelled: false, slices: [{ state: 'succeeded' }, { state: 'failed' }] }),
    ).toBe('partial')
    expect(
      runOutcome({
        cancelled: false,
        runError: { code: 'ATLAS_RUN_FAILED', message: 'the CLI could not start' },
        slices: [{ state: 'succeeded' }],
      }),
    ).toBe('failed')
    expect(
      runOutcome({ cancelled: true, slices: [{ state: 'succeeded' }, { state: 'queued' }] }),
    ).toBe('cancelled')
    expect(
      runOutcome({ cancelled: false, slices: [{ state: 'succeeded' }, { state: 'queued' }] }),
    ).toBe('failed')
  })

  it('treats partial as terminal: a retry is a new attempt over the failed slices only', () => {
    const slices = [
      { key: 'a', state: 'succeeded' as const },
      { key: 'b', state: 'failed' as const },
      { key: 'c', state: 'cached' as const },
      { key: 'd', state: 'failed' as const },
    ]
    expect(retryableSlices(slices).map((slice) => slice.key)).toEqual(['b', 'd'])
  })
})

describe('slice keys and input digests', () => {
  it('keys a slice by task, repository and surface, and digests exactly its input', () => {
    expect(sliceKey({ task: 'ontology', repo: 'agent-desk', kind: 'Screen', name: 'main' })).toBe(
      'ontology:agent-desk:Screen/main',
    )
    const digest = sliceInputDigest({ task: 'ontology', key: 'k', content: 'one' })
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    expect(sliceInputDigest({ task: 'ontology', key: 'k', content: 'one' })).toBe(digest)
    expect(sliceInputDigest({ task: 'ontology', key: 'k', content: 'two' })).not.toBe(digest)
    expect(sliceInputDigest({ task: 'mining', key: 'k', content: 'one' })).not.toBe(digest)
  })

  it('digests the whole task definition, so a changed task never reuses a cached result', () => {
    const base = { task: 'ontology', key: 'k', content: '{"files":[]}' }
    const definition = { instruction: 'a', schema: { x: 1 }, vocabulary: ['Screen'] }
    const digest = sliceInputDigest({ ...base, definition })
    expect(sliceInputDigest({ ...base, definition: { ...definition } })).toBe(digest)
    expect(sliceInputDigest({ ...base, definition: { ...definition, instruction: 'b' } })).not.toBe(
      digest,
    )
    expect(sliceInputDigest({ ...base, definition: { ...definition, schema: { x: 2 } } })).not.toBe(
      digest,
    )
    expect(
      sliceInputDigest({ ...base, definition: { ...definition, vocabulary: ['Panel'] } }),
    ).not.toBe(digest)
    expect(sliceInputDigest(base)).not.toBe(digest)
  })
})

describe('the preflight', () => {
  it('counts the slices, the cached ones it will skip, and estimates the tokens from content', () => {
    const plan = preflight({ sliceCount: 2, cached: 0, charsToRun: [40_000, 20_000] })
    expect(plan.estimatedTokens).toBe(15_000)
    const rerun = preflight({
      sliceCount: 10,
      cached: 2,
      charsToRun: Array.from({ length: 8 }, () => 4_000),
    })
    expect(rerun.slices).toBe(10)
    expect(rerun.cached).toBe(2)
    expect(rerun.toRun).toBe(8)
    expect(rerun.estimatedTokens).toBe(8_000)
    expect(rerun.basis).toContain('content-based')
  })
})

describe('the outcome error', () => {
  it('builds the error anatomy for every non-succeeded outcome', () => {
    const partial = outcomeError({
      outcome: 'partial',
      cached: 2,
      finished: 3,
      failed: [{ key: 'b', reason: 'schema' }, { key: 'd' }],
    })
    expect(partial?.code).toBe('ATLAS_RUN_PARTIAL')
    expect(partial?.preserved).toContain('3 finished slices')
    expect(partial?.preserved).toContain('2 cached')
    expect(partial?.preserved).toContain('b, d')
    expect(partial?.why).toContain('b: schema')

    const cancelled = outcomeError({
      outcome: 'cancelled',
      cached: 0,
      finished: 1,
      failed: [{ key: 'c' }],
    })
    expect(cancelled?.code).toBe('ATLAS_RUN_CANCELLED')
    expect(cancelled?.preserved).toContain('c')

    const failed = outcomeError({
      outcome: 'failed',
      runError: { code: 'ATLAS_RUN_FAILED', message: 'boom' },
      cached: 0,
      finished: 0,
      failed: [],
    })
    expect(failed?.code).toBe('ATLAS_RUN_FAILED')
    expect(failed?.message).toBe('boom')
    expect(failed?.preserved).toContain('0 finished slices')

    expect(outcomeError({ outcome: 'succeeded', cached: 1, finished: 2, failed: [] })).toBe(null)
  })
})

describe('proposal ids', () => {
  it('allocates P-nnn per run in slice order', () => {
    expect(proposalId(0)).toBe('P-001')
    expect(proposalId(9)).toBe('P-010')
    expect(proposalId(41)).toBe('P-042')
  })
})
