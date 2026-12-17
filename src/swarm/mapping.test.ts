import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EventLog } from '../core/events/log.ts'
import { loadPortItems, savePortItem } from '../core/registry/items.ts'
import { acceptMappingProposal } from '../core/registry/mapping.ts'
import { deriveStatus, proofBlockers } from '../core/status/engine.ts'
import { SliceCache } from './cache.ts'
import {
  buildMappingProposal,
  type MappingAnswer,
  type MappingConformanceEntry,
  mappingAnswerSchema,
  mappingConformanceSignature,
  mappingContentSchema,
  mappingInstruction,
  UNAVAILABLE_TIER_REASON,
} from './mapping.ts'
import { OpenCodeRunner } from './opencode.ts'
import { type PlannedSlice, TARGET_EVIDENCE_UNAVAILABLE_REASON } from './planning.ts'
import { startRun } from './run.ts'
import { createRunnerStub } from './stub.test-utils.ts'

const ENTRY: MappingConformanceEntry = {
  tier: 'tier1',
  outcome: 'matched',
  sourcePointer: 'alpha:Screen/main',
  targetPointer: 'beta:Screen/main',
  evidence: ['src/ask.py:42'],
}

type TierName = MappingConformanceEntry['tier']

const ALL_TIERS: readonly TierName[] = ['tier0', 'tier1', 'tier2', 'tier3']

const DEFAULT_ENTRIES: Record<TierName, MappingConformanceEntry> = {
  tier0: {
    tier: 'tier0',
    outcome: 'matched',
    sourcePointer: 'alpha:Capability/ask',
    targetPointer: 'beta:Capability/ask',
    evidence: ['src/ask.py:1'],
  },
  tier1: ENTRY,
  tier2: {
    tier: 'tier2',
    outcome: 'matched',
    sourcePointer: 'alpha:Symbol/ask',
    targetPointer: 'beta:Symbol/ask',
    evidence: ['src/ask.py:2'],
  },
  tier3: {
    tier: 'tier3',
    outcome: 'matched',
    sourcePointer: 'alpha:DataPoint/ask',
    targetPointer: 'beta:DataPoint/ask',
    evidence: ['src/ask.py:3'],
  },
}

/** A four-tier conformance list with selected tiers replaced for a case. */
function completeConformance(
  overrides: Partial<Record<TierName, unknown>> = {},
): MappingConformanceEntry[] {
  return ALL_TIERS.map(
    (tier) =>
      (overrides[tier] === undefined
        ? DEFAULT_ENTRIES[tier]
        : overrides[tier]) as MappingConformanceEntry,
  )
}

function missingEntry(tier: TierName): MappingConformanceEntry {
  return {
    tier,
    outcome: 'missing',
    sourcePointer: 'alpha:File/src/ask.py',
    evidence: ['src/ask.py:1'],
  }
}

const ANSWER: MappingAnswer = {
  itemId: 'F-001',
  conformance: completeConformance(),
  trackedBy: [{ number: 261, kind: 'pr' as const }],
  flows: [
    {
      id: 'sign-in',
      name: 'Sign in',
      steps: [
        {
          index: 1,
          text: 'Open the sign-in screen',
          evidence: { repository: 'alpha', path: 'docs/PRD.md', startLine: 3, endLine: 5 },
        },
      ],
    },
  ],
  rationale: 'the window wires to the same screen',
}

/** A mapping answer as one JSON text event, in OpenCode output shape. */
function textEvent(answer: unknown): string {
  return `console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: JSON.stringify(${JSON.stringify(answer)}) } }))`
}

const VALID_BEHAVIOUR = textEvent(ANSWER)

/** Invalid on the first call (a matched entry with no target pointer), valid on the second. */
const RETRY_BEHAVIOUR = `
const calls = fs.readFileSync(logPath, 'utf8').trim().split('\\n').length
const bad = { itemId: 'F-001', conformance: [{ tier: 'tier1', outcome: 'matched', sourcePointer: 'alpha:Screen/main', evidence: ['src/ask.py:42'] }] }
const good = ${JSON.stringify(ANSWER)}
const answer = JSON.stringify(calls === 1 ? bad : good)
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: answer } }))
`

const RETRY_MISSING_TIER_BEHAVIOUR = `
const calls = fs.readFileSync(logPath, 'utf8').trim().split('\\n').length
const bad = ${JSON.stringify({
  ...ANSWER,
  conformance: ANSWER.conformance.filter((entry) => entry.tier !== 'tier2'),
})}
const good = ${JSON.stringify(ANSWER)}
const answer = JSON.stringify(calls === 1 ? bad : good)
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: answer } }))
`

const MISSING_TIER_BEHAVIOUR = textEvent({
  ...ANSWER,
  conformance: ANSWER.conformance.filter((entry) => entry.tier !== 'tier2'),
})

function lines(count: number, prefix = 'line'): string {
  return `${Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`).join('\n')}\n`
}

function testSlice(): PlannedSlice {
  return {
    key: 'mapping:alpha:Item/F-001',
    title: 'Ask panel',
    nodeIds: ['alpha:File/src/ask.py', 'alpha:Screen/main'],
    files: [{ path: 'src/ask.py', text: lines(60) }],
    targetFiles: [{ path: 'src/ask.ts', text: lines(60, 'target') }],
    sourceRepository: 'alpha',
    targetRepository: 'beta',
    sourceFileLineCounts: { 'src/ask.py': 60 },
    targetFileLineCounts: { 'src/ask.ts': 60 },
    nodeIndex: {
      ids: [
        'alpha:File/src/ask.py',
        'alpha:Screen/main',
        'alpha:Capability/ask',
        'alpha:Symbol/ask',
        'alpha:Symbol/Ask',
        'alpha:DataPoint/ask',
      ],
      omitted: 0,
    },
    targetNodeIndex: {
      ids: [
        'beta:File/src/ask.ts',
        'beta:Screen/main',
        'beta:Capability/ask',
        'beta:Symbol/ask',
        'beta:Symbol/Ask',
        'beta:DataPoint/ask',
      ],
      omitted: 0,
    },
    report: {
      filesIncluded: 2,
      filesCut: 0,
      charsIncluded: 80,
      charsCut: 0,
      charsWindowCut: 0,
      missingPaths: [],
      pastEndCitations: [],
      truncated: false,
    },
    aliases: [],
  }
}

const SLICE = testSlice()

function setup(): { cacheDir: string; cache: SliceCache; eventLog: EventLog } {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-mapping-'))
  const cacheDir = join(dir, '.atlas')
  return {
    cacheDir,
    cache: new SliceCache(join(cacheDir, 'graph.db')),
    eventLog: new EventLog(join(dir, 'registry', 'events.jsonl')),
  }
}

describe('the mapping answer schema', () => {
  it('requires all four tiers exactly once', () => {
    expect(mappingAnswerSchema.safeParse(ANSWER).success).toBe(true)
    for (const tier of ALL_TIERS) {
      const missing = ANSWER.conformance.filter((entry) => entry.tier !== tier)
      expect(mappingAnswerSchema.safeParse({ ...ANSWER, conformance: missing }).success).toBe(false)
    }
    const duplicate = [DEFAULT_ENTRIES.tier0, ENTRY, ENTRY, DEFAULT_ENTRIES.tier3]
    expect(mappingAnswerSchema.safeParse({ ...ANSWER, conformance: duplicate }).success).toBe(false)
  })

  it('requires a target pointer for matched, mismatched and excepted entries only', () => {
    const noTarget = { ...ENTRY, targetPointer: undefined }
    expect(
      mappingAnswerSchema.safeParse({
        ...ANSWER,
        conformance: completeConformance({ tier1: noTarget }),
      }).success,
    ).toBe(false)
    for (const outcome of ['matched', 'mismatched', 'excepted'] as const) {
      const entry = {
        ...ENTRY,
        outcome,
        targetPointer: undefined,
      }
      const parsed = mappingAnswerSchema.safeParse({
        ...ANSWER,
        conformance: completeConformance({ tier1: entry }),
        ...(outcome === 'excepted'
          ? {
              exceptions: [
                {
                  tier: 'tier1',
                  sourceBehaviour: 'old',
                  targetDifference: 'new',
                  reason: 'why',
                },
              ],
            }
          : {}),
      })
      expect(parsed.success, outcome).toBe(false)
    }
    for (const entry of [
      { ...ENTRY, outcome: 'missing' as const, targetPointer: undefined },
      {
        ...ENTRY,
        outcome: 'genuinely-not-applicable' as const,
        targetPointer: undefined,
        inapplicability: {
          basis: 'no-component-layer' as const,
          evidence: ['alpha:File/src/ask.py'],
        },
      },
      {
        ...ENTRY,
        outcome: 'extraction-unavailable' as const,
        targetPointer: undefined,
        rationale: UNAVAILABLE_TIER_REASON,
      },
    ]) {
      expect(
        mappingAnswerSchema.safeParse({
          ...ANSWER,
          conformance: completeConformance({ tier1: entry }),
        }).success,
        entry.outcome,
      ).toBe(true)
    }
  })

  it('requires structured support with tier-matching basis and refuses n/a, extraction prose and arbitrary rationale', () => {
    const supported = {
      ...ENTRY,
      outcome: 'genuinely-not-applicable',
      targetPointer: undefined,
      inapplicability: {
        basis: 'no-component-layer',
        evidence: ['alpha:File/src/ask.py'],
      },
    }
    expect(
      mappingAnswerSchema.safeParse({
        ...ANSWER,
        conformance: completeConformance({ tier1: supported }),
      }).success,
    ).toBe(true)
    expect(
      mappingAnswerSchema.safeParse({
        ...ANSWER,
        conformance: completeConformance({
          tier1: {
            ...supported,
            rationale: 'No tier 1 component layer applies to the source.',
          },
        }),
      }).success,
    ).toBe(true)
    expect(
      mappingAnswerSchema.safeParse({
        ...ANSWER,
        conformance: completeConformance({
          tier1: { ...supported, approver: 'owner' },
        }),
      }).success,
    ).toBe(false)
    for (const rationale of [
      '',
      '   ',
      'n/a',
      'N/A',
      'not applicable',
      'this tier is not applicable',
      UNAVAILABLE_TIER_REASON,
      'tier not extracted on the target side',
      'the tier was not extracted on the target side',
      'The tier is not present in source/target extraction',
      'extraction failed for this tier',
      'no target nodes for this item in the current build',
      'no nodes were generated for this tier by the extraction pipeline',
      'the source did not yield any nodes for this tier',
      'the parser did not produce tier 3 nodes',
      'the tier was not captured in the graph',
      'the repository produces no Tier 1 components',
      'the scanner was never run, so there are no data points at tier3',
      'Ruby is not handled by the scanner, so there is no data point layer',
    ]) {
      expect(
        mappingAnswerSchema.safeParse({
          ...ANSWER,
          conformance: completeConformance({ tier1: { ...supported, rationale } }),
        }).success,
        String(rationale),
      ).toBe(false)
    }
    for (const [name, patch] of [
      ['missing structured support', { inapplicability: undefined }],
      [
        'wrong tier basis',
        { inapplicability: { basis: 'no-connection-layer', evidence: ['alpha:File/src/ask.py'] } },
      ],
      [
        'placeholder evidence',
        { inapplicability: { basis: 'no-component-layer', evidence: ['n/a'] } },
      ],
      [
        'short placeholder evidence',
        { inapplicability: { basis: 'no-component-layer', evidence: ['x'] } },
      ],
      [
        'word placeholder evidence',
        { inapplicability: { basis: 'no-component-layer', evidence: ['the'] } },
      ],
      ['blank evidence', { inapplicability: { basis: 'no-component-layer', evidence: ['   '] } }],
    ] as const) {
      expect(
        mappingAnswerSchema.safeParse({
          ...ANSWER,
          conformance: completeConformance({ tier1: { ...supported, ...patch } }),
        }).success,
        name,
      ).toBe(false)
    }
  })

  it('records mismatched and extraction-unavailable entries as distinct answers', () => {
    const mismatched = { ...ENTRY, outcome: 'mismatched' as const }
    expect(
      mappingAnswerSchema.safeParse({
        ...ANSWER,
        conformance: completeConformance({ tier1: mismatched }),
      }).success,
    ).toBe(true)
    const unavailable = {
      ...ENTRY,
      outcome: 'extraction-unavailable' as const,
      targetPointer: undefined,
      rationale: UNAVAILABLE_TIER_REASON,
    }
    const parsed = mappingAnswerSchema.safeParse({
      ...ANSWER,
      conformance: completeConformance({ tier1: unavailable }),
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.conformance.find((entry) => entry.tier === 'tier1')).toMatchObject({
        outcome: 'extraction-unavailable',
        rationale: UNAVAILABLE_TIER_REASON,
      })
    }
  })

  it('refuses parity and confidence fields anywhere: confidence is never conformance', () => {
    expect(
      mappingAnswerSchema.safeParse({
        ...ANSWER,
        conformance: completeConformance({ tier1: { ...ENTRY, parity: 'full' } }),
      }).success,
    ).toBe(false)
    expect(
      mappingAnswerSchema.safeParse({
        ...ANSWER,
        conformance: completeConformance({ tier1: { ...ENTRY, confidence: 0.9 } }),
      }).success,
    ).toBe(false)
    expect(mappingAnswerSchema.safeParse({ ...ANSWER, parity: 'full' }).success).toBe(false)
  })

  it('requires an exception for an excepted entry, with no approver field', () => {
    const excepted = { ...ENTRY, outcome: 'excepted' }
    const completeExcepted = completeConformance({ tier1: excepted })
    expect(
      mappingAnswerSchema.safeParse({ itemId: 'F-001', conformance: completeExcepted }).success,
    ).toBe(false)
    const withException = {
      itemId: 'F-001',
      conformance: completeExcepted,
      exceptions: [
        {
          tier: 'tier1',
          sourceBehaviour: 'old opens a dialog',
          targetDifference: 'new opens a panel',
          reason: 'the shell has no dialog host',
        },
      ],
    }
    expect(mappingAnswerSchema.safeParse(withException).success).toBe(true)
    const approved = {
      ...withException,
      exceptions: [{ ...withException.exceptions[0], approver: 'owner' }],
    }
    expect(mappingAnswerSchema.safeParse(approved).success).toBe(false)
  })

  it('refuses flow evidence from target future-goals documents', () => {
    const northStar = {
      ...ANSWER,
      flows: [
        {
          id: 'sign-in',
          name: 'Sign in',
          steps: [
            {
              index: 1,
              text: 'Open it',
              evidence: { repository: 'beta', path: 'NORTH_STAR.md', startLine: 1, endLine: 2 },
            },
          ],
        },
      ],
    }
    expect(mappingAnswerSchema.safeParse(northStar).success).toBe(false)
  })

  it('names the configured pair and the source-only flow rule, and stays generic without one', () => {
    expect(mappingInstruction({ sourceName: 'alpha', targetName: 'beta' })).toContain(
      'port of alpha to beta',
    )
    expect(mappingInstruction()).toContain('port of the source repository to the target repository')
    expect(mappingInstruction()).toContain('source behaviour only')
    expect(mappingInstruction()).toContain('confidence is never')
  })

  it('states the exact node id format with pair examples for both sides', () => {
    const named = mappingInstruction({ sourceName: 'alpha', targetName: 'beta' })
    expect(named).toContain('<repository>:<Kind>/<local>')
    expect(named).toContain('alpha:File/')
    expect(named).toContain('alpha:Symbol/')
    expect(named).toContain('alpha:Module/')
    expect(named).toContain('beta:File/')
    expect(named).toContain('beta:Symbol/')
    expect(named).toContain('nodeIndex')
    expect(named).toContain('targetNodeIndex')
    expect(named).toContain('verbatim')
    expect(named).toContain('never use a bare file path as a node id')
    const generic = mappingInstruction()
    expect(generic).toContain('<source-repository>:File/')
    expect(generic).toContain('<target-repository>:File/')
  })

  it('prefers the source twin over a compiled twin with the same stem (ticket #181)', () => {
    const instruction = mappingInstruction({ sourceName: 'alpha', targetName: 'beta' })
    expect(instruction).toContain('prefer the source twin')
    expect(instruction).toContain('.ts file beside its compiled .js output')
    expect(instruction).toContain('.tsx, .mts')
    expect(instruction).toContain('never the compiled .js, .jsx, .mjs or .cjs twin')
    expect(instruction).toContain('unless no source twin is named')
  })

  it('names all four tiers in the instruction and refuses a missing tier', () => {
    const instruction = mappingInstruction({ sourceName: 'alpha', targetName: 'beta' })
    expect(instruction).toContain('tier0, tier1, tier2 and tier3')
    expect(instruction).toContain('An answer missing any tier is refused')
  })

  it('drops entries a rejected proposal already carries, by signature', () => {
    const allSignatures = new Set(
      ANSWER.conformance.map((entry) => mappingConformanceSignature('F-001', entry)),
    )
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: SLICE,
      answer: ANSWER,
      createdAt: '2026-12-13T10:00:00.000Z',
      excludedSignatures: allSignatures,
    })
    expect(built.proposal).toBeNull()
    expect(built.excluded).toBe(4)
    const kept = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: SLICE,
      answer: ANSWER,
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    expect(kept.proposal?.kind).toBe('ports_to')
    expect(kept.proposal?.parity).toBeUndefined()
    expect(kept.proposal?.confidence).toBeUndefined()
    expect(kept.proposal?.targetEvidence).toContain('beta:Screen/main')
  })

  it('refuses an incomplete answer at the builder, reporting missing tiers and writing nothing', () => {
    const incomplete = {
      ...ANSWER,
      conformance: ANSWER.conformance.filter((entry) => entry.tier !== 'tier2'),
    }
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: SLICE,
      answer: incomplete as MappingAnswer,
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    expect(built.proposal).toBeNull()
    expect(built.answerRefusal?.missingTiers).toEqual(['tier2'])
    expect(built.unavailableTiers).toEqual([])
    expect(built.droppedPointers).toEqual([])
  })

  it('refuses malformed or null answers at the builder without throwing', () => {
    const nullAnswer = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: SLICE,
      answer: null as unknown as MappingAnswer,
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    expect(nullAnswer.proposal).toBeNull()
    expect(nullAnswer.answerRefusal?.missingTiers).toEqual(['tier0', 'tier1', 'tier2', 'tier3'])
    expect(nullAnswer.answerRefusal?.issues.length).toBeGreaterThan(0)
    const missingConformance = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: SLICE,
      answer: { itemId: 'F-001' } as unknown as MappingAnswer,
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    expect(missingConformance.proposal).toBeNull()
    expect(missingConformance.answerRefusal?.missingTiers).toEqual([
      'tier0',
      'tier1',
      'tier2',
      'tier3',
    ])
  })

  it('refuses fabricated inapplicability evidence, including all four tiers self-certified with invented pointers', () => {
    const bases = {
      tier0: 'no-capability-layer',
      tier1: 'no-component-layer',
      tier2: 'no-connection-layer',
      tier3: 'no-data-point-layer',
    } as const
    const conformance = ALL_TIERS.map((tier) => ({
      tier,
      outcome: 'genuinely-not-applicable' as const,
      sourcePointer: 'alpha:File/src/ask.py',
      evidence: ['src/ask.py:1'],
      inapplicability: {
        basis: bases[tier],
        evidence: ['agent-desk:File/does-not-exist.ts'],
      },
    }))
    expect(mappingAnswerSchema.safeParse({ itemId: 'F-001', conformance }).success).toBe(true)
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: SLICE,
      answer: { itemId: 'F-001', conformance } as MappingAnswer,
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    expect(built.proposal).toBeNull()
    expect(built.answerRefusal?.issues).toHaveLength(4)
    expect(built.answerRefusal?.issues.join(' ')).toContain('Inapplicability evidence')
    expect(built.answerRefusal?.issues.join(' ')).toContain('does-not-exist.ts')
  })

  it('refuses ungrounded ordinary conformance evidence and never persists it', () => {
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: SLICE,
      answer: {
        ...ANSWER,
        conformance: completeConformance({
          tier1: { ...ENTRY, evidence: ['src/ghost.py:42'] },
        }),
      },
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    expect(built.proposal).toBeNull()
    const issues = built.answerRefusal?.issues.join(' ') ?? ''
    expect(issues).toContain('Conformance evidence for tier1 is not grounded in this slice')
    expect(issues).toContain('src/ghost.py:42')
  })

  it('refuses ungrounded source and target pointers instead of storing ghost pointers', () => {
    for (const { sourcePointer, targetPointer, droppedPointers } of [
      {
        sourcePointer: 'src/ghost.py:42',
        targetPointer: 'src/ghost.ts:4',
        droppedPointers: [
          { tier: 'tier1' as const, side: 'source' as const, pointer: 'src/ghost.py:42' },
          { tier: 'tier1' as const, side: 'target' as const, pointer: 'src/ghost.ts:4' },
        ],
      },
      {
        sourcePointer: 'alpha:src/ghost.py:42',
        targetPointer: 'beta:src/ghost.ts:4',
        droppedPointers: [
          { tier: 'tier1' as const, side: 'source' as const, pointer: 'alpha:src/ghost.py:42' },
          { tier: 'tier1' as const, side: 'target' as const, pointer: 'beta:src/ghost.ts:4' },
        ],
      },
      {
        sourcePointer: 'src/ask.py:999',
        targetPointer: 'src/ask.ts:1',
        droppedPointers: [
          { tier: 'tier1' as const, side: 'source' as const, pointer: 'src/ask.py:999' },
        ],
      },
      {
        sourcePointer: 'src/ask.py:1',
        targetPointer: 'src/ask.ts:999',
        droppedPointers: [
          { tier: 'tier1' as const, side: 'target' as const, pointer: 'src/ask.ts:999' },
        ],
      },
      {
        sourcePointer: 'made-up:src/ask.py:1',
        targetPointer: 'made-up:src/ask.ts:1',
        droppedPointers: [
          { tier: 'tier1' as const, side: 'source' as const, pointer: 'made-up:src/ask.py:1' },
          { tier: 'tier1' as const, side: 'target' as const, pointer: 'made-up:src/ask.ts:1' },
        ],
      },
    ]) {
      const built = buildMappingProposal({
        id: 'P-001',
        runId: 'run-1',
        slice: SLICE,
        answer: {
          ...ANSWER,
          conformance: completeConformance({
            tier1: {
              tier: 'tier1',
              outcome: 'matched',
              sourcePointer,
              targetPointer,
              evidence: ['src/ask.py:1'],
            },
          }),
        },
        createdAt: '2026-12-13T10:00:00.000Z',
      })
      expect(built.proposal, `${sourcePointer} -> ${targetPointer}`).toBeNull()
      const issues = built.answerRefusal?.issues.join(' ') ?? ''
      for (const dropped of droppedPointers) {
        expect(issues, dropped.pointer).toContain(dropped.pointer)
      }
      expect(built.answerRefusal?.missingTiers).toEqual(['tier1'])
      expect(built.droppedPointers).toEqual(droppedPointers)
    }
  })

  it('accepts source and target file pointers grounded with repository identity and line bounds', () => {
    for (const [sourcePointer, targetPointer] of [
      ['src/ask.py:1', 'src/ask.ts:4'],
      ['alpha:src/ask.py:2', 'beta:src/ask.ts:3'],
      ['alpha:File/src/ask.py', 'beta:File/src/ask.ts'],
    ] as const) {
      const built = buildMappingProposal({
        id: 'P-001',
        runId: 'run-1',
        slice: SLICE,
        answer: {
          ...ANSWER,
          conformance: completeConformance({
            tier1: {
              tier: 'tier1',
              outcome: 'matched',
              sourcePointer,
              targetPointer,
              evidence: ['src/ask.py:1'],
            },
          }),
        },
        createdAt: '2026-12-13T10:00:00.000Z',
      })
      if (built.proposal === null) {
        throw new Error(built.answerRefusal?.issues.join('; '))
      }
      const content = mappingContentSchema.parse(built.proposal.content)
      const tier1 = content.conformance.find((entry) => entry.tier === 'tier1')
      expect(tier1?.sourcePointer).toBe(sourcePointer)
      expect(tier1?.targetPointer).toBe(targetPointer)
      const sourceRecord = content.evidenceGrounding?.find(
        (record) => record.pointer === sourcePointer,
      )
      const targetRecord = content.evidenceGrounding?.find(
        (record) => record.pointer === targetPointer,
      )
      expect(sourceRecord).toMatchObject({ repository: 'alpha', side: 'source' })
      expect(targetRecord).toMatchObject({ repository: 'beta', side: 'target' })
    }
  })

  it('refuses an invented repository token or out-of-range line pointer in inapplicability evidence', () => {
    const entry = (evidence: string) => ({
      tier: 'tier0' as const,
      outcome: 'genuinely-not-applicable' as const,
      sourcePointer: 'alpha:File/src/ask.py',
      evidence: ['src/ask.py:1'],
      inapplicability: { basis: 'no-capability-layer' as const, evidence: [evidence] },
    })
    for (const evidence of ['bogus:File/src/ask.py', 'src/ask.py:999999']) {
      const built = buildMappingProposal({
        id: 'P-001',
        runId: 'run-1',
        slice: SLICE,
        answer: {
          itemId: 'F-001',
          conformance: completeConformance({ tier0: entry(evidence) }),
        } as MappingAnswer,
        createdAt: '2026-12-13T10:00:00.000Z',
      })
      expect(built.proposal, evidence).toBeNull()
      expect(built.answerRefusal?.issues.join(' '), evidence).toContain(
        'Inapplicability evidence for tier0 is not in this slice',
      )
    }
  })

  it('keeps a historical incomplete stored content readable while refusing it as a new answer', () => {
    const historical = {
      itemId: 'F-004',
      conformance: [DEFAULT_ENTRIES.tier0, DEFAULT_ENTRIES.tier1, DEFAULT_ENTRIES.tier3],
      rationale: 'tier2 claimed matched but omitted',
    }
    const parsed = mappingContentSchema.safeParse(historical)
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.conformance.map((entry) => entry.tier)).toEqual([
        'tier0',
        'tier1',
        'tier3',
      ])
    }
    expect(mappingAnswerSchema.safeParse(historical).success).toBe(false)
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: SLICE,
      answer: historical as MappingAnswer,
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    expect(built.proposal).toBeNull()
    expect(built.answerRefusal?.missingTiers).toEqual(['tier2'])
  })
})

describe('unavailable tiers (ticket #148)', () => {
  const librarySlice: PlannedSlice = {
    ...SLICE,
    tierAvailability: { source: ['tier2', 'tier3'], target: ['tier2', 'tier3'] },
  }

  it('tells the agent an unextracted tier is extraction-unavailable, never matched, missing or excepted', () => {
    const instruction = mappingInstruction({ sourceName: 'alpha', targetName: 'beta' })
    expect(instruction).toContain(UNAVAILABLE_TIER_REASON)
    expect(instruction).toContain('unavailable, not matched and not missing')
    expect(instruction).toContain('record it extraction-unavailable with the rationale')
    expect(instruction).toContain('mismatched, genuinely-not-applicable')
    expect(instruction).toContain('navigation candidates only')
  })

  it('tells the agent the six outcomes and that unavailable entries need no target pointer (ticket #177)', () => {
    const instruction = mappingInstruction({ sourceName: 'alpha', targetName: 'beta' })
    expect(instruction).toContain('matched, mismatched')
    expect(instruction).toContain('genuinely-not-applicable')
    expect(instruction).toContain('extraction-unavailable')
    expect(instruction).toContain('missing, or excepted')
    expect(instruction).toContain('copied verbatim')
    expect(instruction).toContain('need no target pointer')
    expect(instruction).toContain('never a match and never')
    expect(instruction).toContain(
      'genuinely-not-applicable requires structured support, never a free-text rationale',
    )
    expect(instruction).toContain('structured "inapplicability"')
    expect(instruction).toContain('no-capability-layer')
    expect(instruction).toContain('no-data-point-layer')
    expect(instruction).toContain('listed in this bundle')
    expect(instruction).toContain('canonical product string')
    expect(instruction).toContain('owner approves')
    expect(instruction).toContain('no approver here')
    expect(instruction).toContain('"n/a", vague phrases, placeholder evidence')
    expect(instruction).toContain('repository identity and line bounds')
    expect(instruction).toContain(TARGET_EVIDENCE_UNAVAILABLE_REASON)
    expect(instruction).toContain('targetNodeIndex section is empty')
  })

  it('normalizes a matched claim on an unextracted tier to extraction-unavailable with the recorded reason', () => {
    const slice: PlannedSlice = {
      ...librarySlice,
      tierAvailability: {
        source: ['tier1', 'tier2', 'tier3'],
        target: ['tier1', 'tier2', 'tier3'],
      },
    }
    const answer: MappingAnswer = {
      itemId: 'F-001',
      conformance: completeConformance({
        tier0: {
          tier: 'tier0',
          outcome: 'matched',
          sourcePointer: 'alpha:Capability/ask',
          targetPointer: 'beta:Capability/ask',
          evidence: ['src/ask.py:1'],
        },
        tier2: {
          tier: 'tier2',
          outcome: 'matched',
          sourcePointer: 'alpha:Symbol/Ask',
          targetPointer: 'beta:Symbol/Ask',
          evidence: ['src/ask.py:2'],
        },
      }),
    }
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice,
      answer,
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    expect(built.unavailableTiers).toEqual([
      { tier: 'tier0', fromOutcome: 'matched', toOutcome: 'extraction-unavailable' },
    ])
    const content = mappingContentSchema.parse(built.proposal?.content)
    expect(content.conformance.find((entry) => entry.tier === 'tier0')?.outcome).toBe(
      'extraction-unavailable',
    )
    expect(content.conformance.find((entry) => entry.tier === 'tier0')?.rationale).toBe(
      UNAVAILABLE_TIER_REASON,
    )
    expect(content.conformance.find((entry) => entry.tier === 'tier2')?.outcome).toBe('matched')
    expect(content.exceptions).toBeUndefined()
    expect(built.proposal?.rationale).toContain('tier0 matched->extraction-unavailable')
  })

  it('normalizes a missing claim on an unextracted tier to extraction-unavailable with no pointer fabricated', () => {
    const slice: PlannedSlice = {
      ...librarySlice,
      tierAvailability: {
        source: ['tier0', 'tier2', 'tier3'],
        target: ['tier0', 'tier2', 'tier3'],
      },
    }
    const answer: MappingAnswer = {
      itemId: 'F-001',
      conformance: completeConformance({
        tier1: {
          tier: 'tier1',
          outcome: 'missing',
          sourcePointer: 'alpha:Screen/main',
          evidence: ['src/ask.py:1'],
        },
      }),
    }
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice,
      answer,
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    expect(built.unavailableTiers).toEqual([
      { tier: 'tier1', fromOutcome: 'missing', toOutcome: 'extraction-unavailable' },
    ])
    if (built.proposal === null) throw new Error('expected the normalized proposal')
    const content = mappingContentSchema.parse(built.proposal.content)
    const tier1 = content.conformance.find((entry) => entry.tier === 'tier1')
    expect(tier1?.outcome).toBe('extraction-unavailable')
    expect(tier1?.targetPointer).toBeUndefined()
    expect(tier1?.rationale).toBe(UNAVAILABLE_TIER_REASON)
    expect(content.conformance).toHaveLength(4)
  })

  it('normalizes an excepted claim on an unextracted tier to extraction-unavailable, keeping pointers and dropping the exception', () => {
    const slice: PlannedSlice = {
      ...librarySlice,
      tierAvailability: {
        source: ['tier1', 'tier2', 'tier3'],
        target: ['tier1', 'tier2', 'tier3'],
      },
    }
    const answer: MappingAnswer = {
      itemId: 'F-001',
      conformance: completeConformance({
        tier0: {
          tier: 'tier0',
          outcome: 'excepted',
          sourcePointer: 'alpha:Capability/ask',
          targetPointer: 'beta:Capability/ask',
          evidence: ['src/ask.py:1'],
        },
      }),
      exceptions: [
        {
          tier: 'tier0',
          sourceBehaviour: 'old capability',
          targetDifference: 'none extracted',
          reason: 'the library has no capability layer',
        },
      ],
    }
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice,
      answer,
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    expect(built.unavailableTiers).toEqual([
      { tier: 'tier0', fromOutcome: 'excepted', toOutcome: 'extraction-unavailable' },
    ])
    const content = mappingContentSchema.parse(built.proposal?.content)
    expect(content.conformance[0]?.outcome).toBe('extraction-unavailable')
    expect(content.conformance[0]?.targetPointer).toBe('beta:Capability/ask')
    expect(content.conformance[0]?.rationale).toBe(UNAVAILABLE_TIER_REASON)
    expect(content.exceptions).toBeUndefined()
  })

  it('replaces unrelated agent rationale on an unavailable tier with the recorded extraction reason', () => {
    const answer: MappingAnswer = {
      itemId: 'F-001',
      conformance: completeConformance({
        tier0: {
          ...missingEntry('tier0'),
          rationale: 'the target team chose a different design for this screen',
        },
      }),
    }
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: librarySlice,
      answer,
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    if (built.proposal === null) throw new Error('expected a normalized proposal')
    const content = mappingContentSchema.parse(built.proposal.content)
    const tier0 = content.conformance.find((entry) => entry.tier === 'tier0')
    expect(tier0?.outcome).toBe('extraction-unavailable')
    expect(tier0?.rationale).toBe(UNAVAILABLE_TIER_REASON)
    expect(tier0?.rationale).not.toContain('different design')
  })

  it('does not retain unrelated agent rationale that merely mentions an extractor, version or go', () => {
    for (const rationale of [
      'the extractor output was ignored because the target team chose a different design for this screen',
      'the extractor output was not used because the target team implemented a different design in v2.0',
      'Extraction of this tier did not run because we will go with the default design',
    ]) {
      const answer: MappingAnswer = {
        itemId: 'F-001',
        conformance: completeConformance({
          tier0: { ...missingEntry('tier0'), rationale },
        }),
      }
      const built = buildMappingProposal({
        id: 'P-001',
        runId: 'run-1',
        slice: librarySlice,
        answer,
        createdAt: '2026-12-13T10:00:00.000Z',
      })
      if (built.proposal === null) throw new Error('expected a normalized proposal')
      const content = mappingContentSchema.parse(built.proposal.content)
      const tier0 = content.conformance.find((entry) => entry.tier === 'tier0')
      expect(tier0?.outcome, rationale).toBe('extraction-unavailable')
      expect(tier0?.rationale, rationale).toBe(UNAVAILABLE_TIER_REASON)
      expect(tier0?.rationale, rationale).not.toContain('different design')
      expect(tier0?.rationale, rationale).not.toContain('default design')
    }
  })

  it('fills the recorded extraction reason on an existing extraction-unavailable claim with no rationale', () => {
    const slice: PlannedSlice = {
      ...librarySlice,
      tierAvailability: {
        source: ['tier1', 'tier2', 'tier3'],
        target: ['tier1', 'tier2', 'tier3'],
      },
    }
    const answer: MappingAnswer = {
      itemId: 'F-001',
      conformance: completeConformance({
        tier0: {
          tier: 'tier0',
          outcome: 'extraction-unavailable',
          sourcePointer: 'alpha:File/src/ask.py',
          evidence: ['src/ask.py:1'],
        },
      }),
    }
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice,
      answer,
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    expect(built.unavailableTiers).toEqual([])
    if (built.proposal === null) throw new Error('expected a proposal')
    const content = mappingContentSchema.parse(built.proposal.content)
    const tier0 = content.conformance.find((entry) => entry.tier === 'tier0')
    expect(tier0?.outcome).toBe('extraction-unavailable')
    expect(tier0?.rationale).toBe(UNAVAILABLE_TIER_REASON)
  })

  it('keeps concrete specific extraction reasons already recorded on an extraction-unavailable entry', () => {
    const precise = 'scanner skipped Ruby files'
    const unsupported = 'unsupported language: Ruby'
    const concrete = 'tier 3 not extracted because Ruby unsupported'
    const compound = 'scanner skipped Ruby files; tier not extracted'
    const answer: MappingAnswer = {
      itemId: 'F-001',
      conformance: completeConformance({
        tier0: {
          tier: 'tier0',
          outcome: 'extraction-unavailable',
          sourcePointer: 'alpha:File/src/ask.py',
          evidence: ['src/ask.py:1'],
          rationale: precise,
        },
        tier1: {
          tier: 'tier1',
          outcome: 'extraction-unavailable',
          sourcePointer: 'alpha:File/src/ask.py',
          evidence: ['src/ask.py:1'],
          rationale: concrete,
        },
        tier2: {
          tier: 'tier2',
          outcome: 'extraction-unavailable',
          sourcePointer: 'alpha:File/src/ask.py',
          evidence: ['src/ask.py:1'],
          rationale: compound,
        },
        tier3: {
          tier: 'tier3',
          outcome: 'extraction-unavailable',
          sourcePointer: 'alpha:File/src/ask.py',
          evidence: ['src/ask.py:1'],
          rationale: unsupported,
        },
      }),
    }
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: SLICE,
      answer,
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    if (built.proposal === null) throw new Error('expected a proposal')
    const content = mappingContentSchema.parse(built.proposal.content)
    expect(content.conformance.find((entry) => entry.tier === 'tier0')?.rationale).toBe(precise)
    expect(content.conformance.find((entry) => entry.tier === 'tier1')?.rationale).toBe(concrete)
    expect(content.conformance.find((entry) => entry.tier === 'tier2')?.rationale).toBe(compound)
    expect(content.conformance.find((entry) => entry.tier === 'tier3')?.rationale).toBe(unsupported)
  })

  it('normalizes a new excepted claim carrying the legacy extraction-gap reason to extraction-unavailable', () => {
    const answer: MappingAnswer = {
      itemId: 'F-001',
      conformance: completeConformance({
        tier0: { ...DEFAULT_ENTRIES.tier0, outcome: 'excepted' },
      }),
      exceptions: [
        {
          tier: 'tier0',
          sourceBehaviour: 'source tier not extracted',
          targetDifference: 'target tier not extracted',
          reason: UNAVAILABLE_TIER_REASON,
        },
      ],
    }
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: SLICE,
      answer,
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    expect(built.unavailableTiers).toEqual([
      { tier: 'tier0', fromOutcome: 'excepted', toOutcome: 'extraction-unavailable' },
    ])
    const content = mappingContentSchema.parse(built.proposal?.content)
    expect(content.conformance.find((entry) => entry.tier === 'tier0')?.outcome).toBe(
      'extraction-unavailable',
    )
    expect(content.conformance.find((entry) => entry.tier === 'tier0')?.rationale).toBe(
      UNAVAILABLE_TIER_REASON,
    )
    expect(content.exceptions).toBeUndefined()
  })

  it('keeps genuinely-not-applicable distinct from extraction failure even on an unextracted tier', () => {
    const slice: PlannedSlice = {
      ...librarySlice,
      tierAvailability: {
        source: ['tier1', 'tier2', 'tier3'],
        target: ['tier1', 'tier2', 'tier3'],
      },
    }
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice,
      answer: {
        itemId: 'F-001',
        conformance: completeConformance({
          tier0: {
            tier: 'tier0',
            outcome: 'genuinely-not-applicable',
            sourcePointer: 'alpha:File/src/ask.py',
            evidence: ['src/ask.py:1'],
            inapplicability: {
              basis: 'no-capability-layer',
              evidence: ['alpha:File/src/ask.py'],
            },
          },
        }),
      },
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    expect(built.unavailableTiers).toEqual([])
    const content = mappingContentSchema.parse(built.proposal?.content)
    expect(content.conformance[0]).toMatchObject({
      outcome: 'genuinely-not-applicable',
      inapplicability: {
        basis: 'no-capability-layer',
        evidence: ['alpha:File/src/ask.py'],
      },
    })
    expect(content.conformance[0]?.sourcePointer).toBe('alpha:File/src/ask.py')
  })

  it('normalizes on target-side unavailability alone (ticket #148 review)', () => {
    const targetOnlySlice: PlannedSlice = {
      ...SLICE,
      tierAvailability: {
        source: ['tier0', 'tier1', 'tier2', 'tier3'],
        target: ['tier0', 'tier1', 'tier3'],
      },
    }
    const answer: MappingAnswer = {
      itemId: 'F-001',
      conformance: completeConformance({
        tier2: {
          tier: 'tier2',
          outcome: 'matched',
          sourcePointer: 'alpha:Symbol/Ask',
          targetPointer: 'beta:Symbol/Ask',
          evidence: ['src/ask.py:2'],
        },
      }),
    }
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: targetOnlySlice,
      answer,
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    expect(built.unavailableTiers).toEqual([
      { tier: 'tier2', fromOutcome: 'matched', toOutcome: 'extraction-unavailable' },
    ])
    const content = mappingContentSchema.parse(built.proposal?.content)
    expect(content.conformance.find((entry) => entry.tier === 'tier2')?.outcome).toBe(
      'extraction-unavailable',
    )
  })

  it('drops a fabricated target pointer on an unavailable tier (ticket #148 review)', () => {
    const indexedSlice: PlannedSlice = {
      ...librarySlice,
      tierAvailability: {
        source: ['tier1', 'tier2', 'tier3'],
        target: ['tier1', 'tier2', 'tier3'],
      },
      targetNodeIndex: { ids: ['beta:File/src/ask.ts'], omitted: 0 },
    }
    const answer: MappingAnswer = {
      itemId: 'F-001',
      conformance: completeConformance({
        tier0: {
          tier: 'tier0',
          outcome: 'matched',
          sourcePointer: 'alpha:Capability/ask',
          targetPointer: 'beta:Capability/ask',
          evidence: ['src/ask.py:1'],
        },
        tier1: { ...DEFAULT_ENTRIES.tier1, targetPointer: 'beta:File/src/ask.ts' },
        tier2: { ...DEFAULT_ENTRIES.tier2, targetPointer: 'beta:File/src/ask.ts' },
        tier3: { ...DEFAULT_ENTRIES.tier3, targetPointer: 'beta:File/src/ask.ts' },
      }),
    }
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: indexedSlice,
      answer,
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    expect(built.unavailableTiers).toEqual([
      { tier: 'tier0', fromOutcome: 'matched', toOutcome: 'dropped' },
    ])
    expect(built.fabricatedTargetPointers).toEqual([
      { tier: 'tier0', targetPointer: 'beta:Capability/ask' },
    ])
    expect(built.proposal).toBeNull()
    expect(built.answerRefusal?.missingTiers).toEqual(['tier0'])
    expect(built.answerRefusal?.issues.join(' ')).toContain('tier0')
  })

  it('acceptance end to end: extraction-unavailable stays distinct and blocks Done (decision D35)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'atlas-mapping-accept-'))
    const registryDir = join(dir, 'registry')
    savePortItem(registryDir, {
      schemaVersion: 1,
      id: 'F-001',
      title: 'Ask panel',
      area: 'ask',
      parity: 'none',
      sourceNodeIds: ['alpha:Screen/main'],
      links: [],
      tickets: [],
    })
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: librarySlice,
      answer: {
        itemId: 'F-001',
        conformance: completeConformance(),
      },
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    if (built.proposal === null) throw new Error('expected a proposal')
    const accepted = acceptMappingProposal({ registryDir, proposal: built.proposal })
    expect(accepted.conformanceItemIds).toEqual(['F-001'])
    const item = loadPortItems(registryDir)[0]
    if (item?.proof === undefined) throw new Error('expected a proof record')
    expect(item.proof.tiers.find((tier) => tier.tier === 'tier0')?.outcome).toBe(
      'extraction-unavailable',
    )
    expect(item.proof.tiers.find((tier) => tier.tier === 'tier1')?.outcome).toBe(
      'extraction-unavailable',
    )
    expect(item.proof.tiers.find((tier) => tier.tier === 'tier0')?.rationale).toBe(
      UNAVAILABLE_TIER_REASON,
    )
    expect(item.proof.exceptions).toEqual([])
    expect(
      proofBlockers(item.proof).some((blocker) => blocker.includes('extraction-unavailable')),
    ).toBe(true)
    expect(deriveStatus(item, []).status).not.toBe('verified')
  })
})

describe('pointer validation on every tier (ticket #158)', () => {
  it('drops fabricated source and target pointers on available tiers, keeping valid entries', () => {
    const slice: PlannedSlice = {
      ...SLICE,
      nodeIndex: { ids: ['alpha:Screen/main', 'alpha:Symbol/Ask'], omitted: 0 },
      targetNodeIndex: { ids: ['beta:Screen/main'], omitted: 0 },
    }
    const answer: MappingAnswer = {
      itemId: 'F-001',
      conformance: [
        {
          tier: 'tier0',
          outcome: 'matched',
          sourcePointer: 'alpha:Screen/main',
          targetPointer: 'beta:Screen/main',
          evidence: ['src/ask.py:1'],
        },
        {
          tier: 'tier1',
          outcome: 'matched',
          sourcePointer: 'alpha:Screen/main',
          targetPointer: 'beta:Screen/main',
          evidence: ['src/ask.py:1'],
        },
        {
          tier: 'tier2',
          outcome: 'matched',
          sourcePointer: 'alpha:Symbol/Ask',
          targetPointer: 'beta:Symbol/Ghost',
          evidence: ['src/ask.py:2'],
        },
        {
          tier: 'tier3',
          outcome: 'matched',
          sourcePointer: 'alpha:DataPoint/ghost',
          targetPointer: 'beta:Screen/main',
          evidence: ['src/ask.py:3'],
        },
      ],
    }
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice,
      answer,
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    expect(built.unavailableTiers).toEqual([])
    expect(built.droppedPointers).toEqual([
      { tier: 'tier2', side: 'target', pointer: 'beta:Symbol/Ghost' },
      { tier: 'tier3', side: 'source', pointer: 'alpha:DataPoint/ghost' },
    ])
    expect(built.fabricatedTargetPointers).toEqual([
      { tier: 'tier2', targetPointer: 'beta:Symbol/Ghost' },
    ])
    expect(built.fabricatedSourcePointers).toEqual([
      { tier: 'tier3', sourcePointer: 'alpha:DataPoint/ghost' },
    ])
    expect(built.proposal).toBeNull()
    expect(built.answerRefusal?.missingTiers).toEqual(['tier2', 'tier3'])
    const issues = built.answerRefusal?.issues.join(' ') ?? ''
    expect(issues).toContain('fabricated target pointer')
    expect(issues).toContain('fabricated source pointer')
  })

  it('drops a direct-excepted entry on an unavailable tier when its target pointer is fabricated', () => {
    const slice: PlannedSlice = {
      ...SLICE,
      tierAvailability: {
        source: ['tier1', 'tier2', 'tier3'],
        target: ['tier1', 'tier2', 'tier3'],
      },
      targetNodeIndex: { ids: ['beta:File/src/ask.ts'], omitted: 0 },
    }
    const answer: MappingAnswer = {
      itemId: 'F-001',
      conformance: completeConformance({
        tier0: {
          tier: 'tier0',
          outcome: 'excepted',
          sourcePointer: 'alpha:Capability/ask',
          targetPointer: 'beta:Capability/ask',
          evidence: ['src/ask.py:1'],
        },
        tier1: { ...DEFAULT_ENTRIES.tier1, targetPointer: 'beta:File/src/ask.ts' },
        tier2: { ...DEFAULT_ENTRIES.tier2, targetPointer: 'beta:File/src/ask.ts' },
        tier3: { ...DEFAULT_ENTRIES.tier3, targetPointer: 'beta:File/src/ask.ts' },
      }),
      exceptions: [
        {
          tier: 'tier0',
          sourceBehaviour: 'old capability',
          targetDifference: 'none extracted',
          reason: 'the library has no capability layer',
        },
      ],
    }
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice,
      answer,
      createdAt: '2026-12-13T10:00:00.000Z',
    })
    expect(built.unavailableTiers).toEqual([
      { tier: 'tier0', fromOutcome: 'excepted', toOutcome: 'dropped' },
    ])
    expect(built.fabricatedTargetPointers).toEqual([
      { tier: 'tier0', targetPointer: 'beta:Capability/ask' },
    ])
    expect(built.droppedPointers).toEqual([
      { tier: 'tier0', side: 'target', pointer: 'beta:Capability/ask' },
    ])
    expect(built.proposal).toBeNull()
    expect(built.answerRefusal?.missingTiers).toEqual(['tier0'])
  })
})

describe('a mapping run', () => {
  it('sends source and target slices and writes a ports_to proposal', async () => {
    const { cacheDir, cache, eventLog } = setup()
    const stub = createRunnerStub({ behaviour: VALID_BEHAVIOUR })
    const result = await startRun({
      runId: 'run-1',
      task: 'mapping',
      slices: [SLICE],
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-1'),
      cacheDir,
      cache,
      eventLog,
      pair: { sourceName: 'alpha', targetName: 'beta' },
    }).result

    expect(result.outcome).toBe('succeeded')
    expect(result.slices[0]?.proposalId).toBe('P-001')
    const bundle = JSON.parse(stub.calls()[0]?.stdin ?? '') as {
      task: string
      content: Array<{ path: string }>
      targetContent: Array<{ path: string }>
    }
    expect(bundle.task).toBe('mapping')
    expect(bundle.content).toEqual(SLICE.files)
    expect(bundle.targetContent).toEqual(SLICE.targetFiles)

    expect(readdirSync(join(cacheDir, 'proposals', 'ports_to', 'run-1'))).toEqual(['P-001.json'])
    const written = JSON.parse(
      readFileSync(join(cacheDir, 'proposals', 'ports_to', 'run-1', 'P-001.json'), 'utf8'),
    ) as { kind: string; decision: string; item: string; content: typeof ANSWER }
    expect(written.kind).toBe('ports_to')
    expect(written.decision).toBe('pending')
    expect(written.item).toBe('F-001')
    expect(written.content.conformance[0]?.outcome).toBe('matched')
    cache.close()
  })

  it('retries a slice whose answer fails the schema exactly once', async () => {
    const { cacheDir, cache, eventLog } = setup()
    const stub = createRunnerStub({ behaviour: RETRY_BEHAVIOUR })
    const result = await startRun({
      runId: 'run-1',
      task: 'mapping',
      slices: [SLICE],
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-1'),
      cacheDir,
      cache,
      eventLog,
    }).result

    expect(result.outcome).toBe('succeeded')
    expect(result.slices[0]?.attempts).toBe(2)
    expect(stub.calls()).toHaveLength(2)
    cache.close()
  })

  it('retries a missing-tier answer once and writes no proposal when it stays incomplete', async () => {
    const { cacheDir, cache, eventLog } = setup()
    const stub = createRunnerStub({ behaviour: MISSING_TIER_BEHAVIOUR })
    const result = await startRun({
      runId: 'run-1',
      task: 'mapping',
      slices: [SLICE],
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-1'),
      cacheDir,
      cache,
      eventLog,
    }).result

    expect(result.outcome).toBe('partial')
    expect(result.failed).toEqual(['mapping:alpha:Item/F-001'])
    expect(result.slices[0]?.attempts).toBe(2)
    expect(result.slices[0]?.proposalId).toBeUndefined()
    expect(result.slices[0]?.reason).toContain('tier2')
    expect(existsSync(join(cacheDir, 'proposals', 'ports_to', 'run-1'))).toBe(false)
    cache.close()
  })

  it('accepts a complete answer on the retry after a missing tier', async () => {
    const { cacheDir, cache, eventLog } = setup()
    const stub = createRunnerStub({ behaviour: RETRY_MISSING_TIER_BEHAVIOUR })
    const result = await startRun({
      runId: 'run-1',
      task: 'mapping',
      slices: [SLICE],
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-1'),
      cacheDir,
      cache,
      eventLog,
    }).result

    expect(result.outcome).toBe('succeeded')
    expect(result.slices[0]?.attempts).toBe(2)
    expect(result.slices[0]?.proposalId).toBe('P-001')
    expect(stub.calls()).toHaveLength(2)
    cache.close()
  })

  it('fails a mapping slice whose answer would build an incomplete proposal and never caches it', async () => {
    const { cacheDir, cache, eventLog } = setup()
    const stub = createRunnerStub({ behaviour: VALID_BEHAVIOUR })
    const result = await startRun({
      runId: 'run-1',
      task: 'mapping',
      slices: [SLICE],
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-1'),
      cacheDir,
      cache,
      eventLog,
      excludedMappingEntries: new Set([
        mappingConformanceSignature('F-001', DEFAULT_ENTRIES.tier2),
      ]),
    }).result

    expect(result.outcome).toBe('partial')
    expect(result.failed).toEqual(['mapping:alpha:Item/F-001'])
    expect(result.slices[0]?.state).toBe('failed')
    expect(result.slices[0]?.attempts).toBe(2)
    expect(result.slices[0]?.proposalId).toBeUndefined()
    const reason = result.slices[0]?.reason ?? ''
    expect(reason).toContain('ATLAS_RUNNER_OUTPUT_INVALID')
    expect(reason).toContain('mapping answer refused')
    expect(reason).toContain('tier2')
    expect(cache.findByDigest('mapping', result.slices[0]?.digest ?? '')).toBeNull()
    expect(existsSync(join(cacheDir, 'proposals', 'ports_to', 'run-1'))).toBe(false)
    cache.close()
  })

  it('carries unavailable-tier handling on the slice result and the event log (ticket #148 review)', async () => {
    const { cacheDir, cache, eventLog } = setup()
    const stub = createRunnerStub({ behaviour: VALID_BEHAVIOUR })
    const slice: PlannedSlice = {
      ...SLICE,
      tierAvailability: { source: ['tier2', 'tier3'], target: ['tier2', 'tier3'] },
    }
    const result = await startRun({
      runId: 'run-1',
      task: 'mapping',
      slices: [slice],
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-1'),
      cacheDir,
      cache,
      eventLog,
    }).result
    expect(result.outcome).toBe('succeeded')
    expect(result.slices[0]?.unavailableTiers).toEqual([
      { tier: 'tier0', fromOutcome: 'matched', toOutcome: 'extraction-unavailable' },
      { tier: 'tier1', fromOutcome: 'matched', toOutcome: 'extraction-unavailable' },
    ])
    const written = JSON.parse(
      readFileSync(join(cacheDir, 'proposals', 'ports_to', 'run-1', 'P-001.json'), 'utf8'),
    ) as { content: MappingAnswer; rationale: string }
    expect(written.content.conformance[0]?.outcome).toBe('extraction-unavailable')
    expect(written.rationale).toContain('tier1 matched->extraction-unavailable')
    const events = readFileSync(join(cacheDir, '..', 'registry', 'events.jsonl'), 'utf8')
    expect(events).toContain('unavailableTiers')
    expect(events).toContain('extraction-unavailable')
    cache.close()
  })
})

describe('empty target evidence (ticket #177)', () => {
  const emptySlice: PlannedSlice = {
    ...SLICE,
    targetFiles: [],
    targetNodeIndex: { ids: [], omitted: 0 },
    targetEvidenceUnavailable: TARGET_EVIDENCE_UNAVAILABLE_REASON,
    tierAvailability: { source: ['tier2', 'tier3'], target: ['tier2', 'tier3'] },
  }

  it('records empty-target claims as extraction-unavailable with the named reason, never recording missing', () => {
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: emptySlice,
      answer: {
        itemId: 'F-001',
        conformance: [
          missingEntry('tier0'),
          missingEntry('tier1'),
          missingEntry('tier2'),
          missingEntry('tier3'),
        ],
        rationale: 'the bundle carries no target nodes for this item',
      },
      createdAt: '2026-12-14T10:00:00.000Z',
    })
    if (built.proposal === null) throw new Error('expected an extraction-unavailable proposal')
    expect(built.unavailableTiers).toEqual([
      {
        tier: 'tier0',
        fromOutcome: 'missing',
        toOutcome: 'extraction-unavailable',
        reason: TARGET_EVIDENCE_UNAVAILABLE_REASON,
      },
      {
        tier: 'tier1',
        fromOutcome: 'missing',
        toOutcome: 'extraction-unavailable',
        reason: TARGET_EVIDENCE_UNAVAILABLE_REASON,
      },
      {
        tier: 'tier2',
        fromOutcome: 'missing',
        toOutcome: 'extraction-unavailable',
        reason: TARGET_EVIDENCE_UNAVAILABLE_REASON,
      },
      {
        tier: 'tier3',
        fromOutcome: 'missing',
        toOutcome: 'extraction-unavailable',
        reason: TARGET_EVIDENCE_UNAVAILABLE_REASON,
      },
    ])
    const content = mappingContentSchema.parse(built.proposal.content)
    expect(content.conformance.every((entry) => entry.outcome === 'extraction-unavailable')).toBe(
      true,
    )
    expect(content.conformance.every((entry) => entry.targetPointer === undefined)).toBe(true)
    expect(
      content.conformance.every((entry) => entry.rationale === TARGET_EVIDENCE_UNAVAILABLE_REASON),
    ).toBe(true)
  })

  it('fills the recorded empty-target reason on existing extraction-unavailable entries and replaces unrelated rationale', () => {
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: emptySlice,
      answer: {
        itemId: 'F-001',
        conformance: completeConformance({
          tier0: {
            tier: 'tier0',
            outcome: 'extraction-unavailable',
            sourcePointer: 'alpha:File/src/ask.py',
            evidence: ['src/ask.py:1'],
          },
          tier1: {
            tier: 'tier1',
            outcome: 'extraction-unavailable',
            sourcePointer: 'alpha:File/src/ask.py',
            evidence: ['src/ask.py:1'],
            rationale: 'the target team chose a different design for this screen',
          },
          tier2: missingEntry('tier2'),
          tier3: missingEntry('tier3'),
        }),
      },
      createdAt: '2026-12-14T10:00:00.000Z',
    })
    if (built.proposal === null) throw new Error('expected a complete normalized proposal')
    const content = mappingContentSchema.parse(built.proposal.content)
    for (const entry of content.conformance) {
      expect(entry.outcome).toBe('extraction-unavailable')
      expect(entry.rationale).toBe(TARGET_EVIDENCE_UNAVAILABLE_REASON)
    }
    expect(built.unavailableTiers.map((note) => note.tier)).toEqual(['tier2', 'tier3'])
  })

  it('replaces capitalized or prefixed generic extraction reasons with the empty-target reason', () => {
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice: emptySlice,
      answer: {
        itemId: 'F-001',
        conformance: completeConformance({
          tier0: missingEntry('tier0'),
          tier1: {
            ...missingEntry('tier1'),
            rationale: 'The tier was not extracted on the target side',
          },
          tier2: {
            ...missingEntry('tier2'),
            rationale: 'The tier is not present in source/target extraction',
          },
          tier3: {
            tier: 'tier3',
            outcome: 'extraction-unavailable',
            sourcePointer: 'alpha:File/src/ask.py',
            evidence: ['src/ask.py:1'],
            rationale:
              'the extractor output was ignored because the target team chose a different design for this screen',
          },
        }),
      },
      createdAt: '2026-12-14T10:00:00.000Z',
    })
    if (built.proposal === null) throw new Error('expected a complete normalized proposal')
    const content = mappingContentSchema.parse(built.proposal.content)
    for (const entry of content.conformance) {
      expect(entry.outcome).toBe('extraction-unavailable')
      expect(entry.rationale).toBe(TARGET_EVIDENCE_UNAVAILABLE_REASON)
    }
  })

  it('records an available-tier missing claim on an empty target side as extraction-unavailable too', () => {
    const slice: PlannedSlice = {
      ...emptySlice,
      nodeIds: [...emptySlice.nodeIds, 'beta:File/src/ask.ts'],
      tierAvailability: {
        source: ['tier1', 'tier2', 'tier3'],
        target: ['tier1', 'tier2', 'tier3'],
      },
    }
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice,
      answer: {
        itemId: 'F-001',
        conformance: completeConformance({
          tier0: missingEntry('tier0'),
          tier1: {
            tier: 'tier1',
            outcome: 'matched',
            sourcePointer: 'alpha:Screen/main',
            targetPointer: 'beta:File/src/ask.ts',
            evidence: ['src/ask.py:42'],
          },
          tier2: missingEntry('tier2'),
          tier3: missingEntry('tier3'),
        }),
      },
      createdAt: '2026-12-14T10:00:00.000Z',
    })
    expect(built.unavailableTiers).toEqual([
      {
        tier: 'tier0',
        fromOutcome: 'missing',
        toOutcome: 'extraction-unavailable',
        reason: TARGET_EVIDENCE_UNAVAILABLE_REASON,
      },
      {
        tier: 'tier1',
        fromOutcome: 'matched',
        toOutcome: 'extraction-unavailable',
        reason: TARGET_EVIDENCE_UNAVAILABLE_REASON,
      },
      {
        tier: 'tier2',
        fromOutcome: 'missing',
        toOutcome: 'extraction-unavailable',
        reason: TARGET_EVIDENCE_UNAVAILABLE_REASON,
      },
      {
        tier: 'tier3',
        fromOutcome: 'missing',
        toOutcome: 'extraction-unavailable',
        reason: TARGET_EVIDENCE_UNAVAILABLE_REASON,
      },
    ])
    if (built.proposal === null) throw new Error('expected a complete normalized proposal')
    const content = mappingContentSchema.parse(built.proposal.content)
    expect(content.conformance.every((entry) => entry.outcome === 'extraction-unavailable')).toBe(
      true,
    )
    expect(built.proposal.rationale).toContain('tier1 matched->extraction-unavailable')
  })

  it('records the empty-target reason for a doubly unavailable tier (ticket #181 precedence)', () => {
    // Tier 0 is unextracted on both sides and the slice carries no target
    // nodes at all: its missing claim normalizes to extraction-unavailable
    // with the empty-target reason, never recorded as missing and never
    // with the extraction reason.
    const slice: PlannedSlice = {
      ...emptySlice,
      tierAvailability: { source: ['tier2', 'tier3'], target: ['tier2', 'tier3'] },
    }
    const answer: MappingAnswer = {
      itemId: 'F-001',
      conformance: completeConformance({ tier0: missingEntry('tier0') }),
    }
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice,
      answer,
      excludedSignatures: new Set(
        answer.conformance
          .filter((entry) => entry.tier !== 'tier0')
          .map((entry) => mappingConformanceSignature('F-001', entry)),
      ),
      createdAt: '2026-12-14T10:00:00.000Z',
    })
    expect(built.proposal).toBeNull()
    expect(built.answerRefusal?.missingTiers).toEqual(['tier1', 'tier2', 'tier3'])
    expect(built.unavailableTiers).toEqual([
      {
        tier: 'tier0',
        fromOutcome: 'missing',
        toOutcome: 'extraction-unavailable',
        reason: TARGET_EVIDENCE_UNAVAILABLE_REASON,
      },
    ])
    expect(built.answerRefusal?.issues.join(' ')).toContain('rejection memory excluded')
  })

  it('keeps a genuine missing claim when the target index names real nodes', () => {
    const slice: PlannedSlice = {
      ...SLICE,
      targetNodeIndex: { ids: ['beta:File/src/ask.ts'], omitted: 0 },
    }
    const built = buildMappingProposal({
      id: 'P-001',
      runId: 'run-1',
      slice,
      answer: {
        itemId: 'F-001',
        conformance: completeConformance({
          tier0: missingEntry('tier0'),
          tier1: missingEntry('tier1'),
          tier2: missingEntry('tier2'),
          tier3: missingEntry('tier3'),
        }),
      },
      createdAt: '2026-12-14T10:00:00.000Z',
    })
    expect(built.unavailableTiers).toEqual([])
    const content = mappingContentSchema.parse(built.proposal?.content)
    expect(content.conformance.find((entry) => entry.tier === 'tier2')?.outcome).toBe('missing')
  })
})
