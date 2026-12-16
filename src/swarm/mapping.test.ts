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
    evidence: ['docs/ask.md:1'],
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

function testSlice(): PlannedSlice {
  return {
    key: 'mapping:alpha:Item/F-001',
    title: 'Ask panel',
    nodeIds: ['alpha:Screen/main'],
    files: [{ path: 'src/ask.py', text: 'class Ask:\n    pass\n' }],
    targetFiles: [{ path: 'src/ask.ts', text: 'export class Ask {}\n' }],
    report: {
      filesIncluded: 2,
      filesCut: 0,
      charsIncluded: 40,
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

  it('requires a target pointer unless the entry is missing', () => {
    const noTarget = { ...ENTRY, targetPointer: undefined }
    expect(
      mappingAnswerSchema.safeParse({
        ...ANSWER,
        conformance: completeConformance({ tier1: noTarget }),
      }).success,
    ).toBe(false)
    const missing = { ...ENTRY, outcome: 'missing', targetPointer: undefined }
    expect(
      mappingAnswerSchema.safeParse({
        ...ANSWER,
        conformance: completeConformance({ tier1: missing }),
      }).success,
    ).toBe(true)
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

  it('tells the agent an unextracted tier is excepted, never matched or missing', () => {
    const instruction = mappingInstruction({ sourceName: 'alpha', targetName: 'beta' })
    expect(instruction).toContain(UNAVAILABLE_TIER_REASON)
    expect(instruction).toContain('unavailable, not matched and not missing')
    expect(instruction).toContain('navigation candidates only')
  })

  it('tells the agent an excepted unavailable tier still copies a real target pointer (ticket #177)', () => {
    const instruction = mappingInstruction({ sourceName: 'alpha', targetName: 'beta' })
    expect(instruction).toContain('copies its target pointer verbatim')
    expect(instruction).toContain('the item File node')
    expect(instruction).toContain(TARGET_EVIDENCE_UNAVAILABLE_REASON)
    expect(instruction).toContain('targetNodeIndex section is empty')
  })

  it('downgrades a matched claim on an unextracted tier to excepted with the recorded reason', () => {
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
      { tier: 'tier0', fromOutcome: 'matched', toOutcome: 'excepted' },
    ])
    const content = mappingContentSchema.parse(built.proposal?.content)
    expect(content.conformance.find((entry) => entry.tier === 'tier0')?.outcome).toBe('excepted')
    expect(content.conformance.find((entry) => entry.tier === 'tier2')?.outcome).toBe('matched')
    expect(content.exceptions).toEqual([
      {
        tier: 'tier0',
        sourceBehaviour: 'source tier not extracted',
        targetDifference: 'target tier not extracted',
        reason: UNAVAILABLE_TIER_REASON,
      },
    ])
    expect(built.proposal?.rationale).toContain('tier0 matched->excepted')
  })

  it('drops a missing claim with no target pointer on an unextracted tier instead of fabricating one', () => {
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
      { tier: 'tier1', fromOutcome: 'missing', toOutcome: 'dropped' },
    ])
    expect(built.proposal).toBeNull()
    expect(built.answerRefusal?.missingTiers).toEqual(['tier1'])
    expect(built.answerRefusal?.issues.join(' ')).toContain('tier1')
  })

  it('normalizes an excepted claim on an unextracted tier to the exact reason, keeping pointers (ticket #148 review minor 17)', () => {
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
    expect(built.unavailableTiers).toEqual([])
    const content = mappingContentSchema.parse(built.proposal?.content)
    expect(content.conformance[0]?.outcome).toBe('excepted')
    expect(content.conformance[0]?.targetPointer).toBe('beta:Capability/ask')
    expect(content.exceptions?.[0]?.reason).toBe(UNAVAILABLE_TIER_REASON)
    expect(content.exceptions?.[0]?.sourceBehaviour).toBe('old capability')
  })

  it('downgrades on target-side unavailability alone (ticket #148 review)', () => {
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
      { tier: 'tier2', fromOutcome: 'matched', toOutcome: 'excepted' },
    ])
    const content = mappingContentSchema.parse(built.proposal?.content)
    expect(content.conformance.find((entry) => entry.tier === 'tier2')?.outcome).toBe('excepted')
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

  it('acceptance end to end: the synthesized exception stays unapproved and blocks Done (ticket #148 review)', () => {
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
    expect(item.proof.tiers.find((tier) => tier.tier === 'tier0')?.outcome).toBe('excepted')
    expect(item.proof.exceptions.find((exception) => exception.tier === 'tier0')?.approver).toBe(
      undefined,
    )
    expect(
      proofBlockers(item.proof).some((blocker) =>
        blocker.includes('excepted without an approved exception'),
      ),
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
          evidence: ['src/ask.py:0'],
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
    expect(bundle.content).toEqual([{ path: 'src/ask.py', text: 'class Ask:\n    pass\n' }])
    expect(bundle.targetContent).toEqual([{ path: 'src/ask.ts', text: 'export class Ask {}\n' }])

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
      { tier: 'tier0', fromOutcome: 'matched', toOutcome: 'excepted' },
      { tier: 'tier1', fromOutcome: 'matched', toOutcome: 'excepted' },
    ])
    const written = JSON.parse(
      readFileSync(join(cacheDir, 'proposals', 'ports_to', 'run-1', 'P-001.json'), 'utf8'),
    ) as { content: MappingAnswer; rationale: string }
    expect(written.content.conformance[0]?.outcome).toBe('excepted')
    expect(written.rationale).toContain('tier1 matched->excepted')
    const events = readFileSync(join(cacheDir, '..', 'registry', 'events.jsonl'), 'utf8')
    expect(events).toContain('unavailableTiers')
    expect(events).toContain('tier1')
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

  it('drops missing claims against an empty target side with the named reason, never recording missing', () => {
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
    expect(built.proposal).toBeNull()
    expect(built.unavailableTiers).toEqual([
      {
        tier: 'tier0',
        fromOutcome: 'missing',
        toOutcome: 'dropped',
        reason: TARGET_EVIDENCE_UNAVAILABLE_REASON,
      },
      {
        tier: 'tier1',
        fromOutcome: 'missing',
        toOutcome: 'dropped',
        reason: TARGET_EVIDENCE_UNAVAILABLE_REASON,
      },
      {
        tier: 'tier2',
        fromOutcome: 'missing',
        toOutcome: 'dropped',
        reason: TARGET_EVIDENCE_UNAVAILABLE_REASON,
      },
      {
        tier: 'tier3',
        fromOutcome: 'missing',
        toOutcome: 'dropped',
        reason: TARGET_EVIDENCE_UNAVAILABLE_REASON,
      },
    ])
  })

  it('refuses the incomplete proposal after empty-target drops and names the dropped progress', () => {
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
        toOutcome: 'dropped',
        reason: TARGET_EVIDENCE_UNAVAILABLE_REASON,
      },
      {
        tier: 'tier2',
        fromOutcome: 'missing',
        toOutcome: 'dropped',
        reason: TARGET_EVIDENCE_UNAVAILABLE_REASON,
      },
      {
        tier: 'tier3',
        fromOutcome: 'missing',
        toOutcome: 'dropped',
        reason: TARGET_EVIDENCE_UNAVAILABLE_REASON,
      },
    ])
    expect(built.proposal).toBeNull()
    expect(built.answerRefusal?.missingTiers).toEqual(['tier0', 'tier2', 'tier3'])
    const issues = built.answerRefusal?.issues.join(' ') ?? ''
    expect(issues).toContain(`tier2 missing->dropped (${TARGET_EVIDENCE_UNAVAILABLE_REASON})`)
    expect(issues).toContain('tier0, tier2, tier3')
  })

  it('records the empty-target reason for a doubly unavailable tier (ticket #181 precedence)', () => {
    // Tier 0 is unextracted on both sides and the slice carries no target
    // nodes at all: the pointer-less missing claim drops with the
    // empty-target reason (the more specific absence), never recorded as
    // missing and never with the extraction reason.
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
    expect(built.answerRefusal?.missingTiers).toEqual(['tier0', 'tier1', 'tier2', 'tier3'])
    expect(built.unavailableTiers).toEqual([
      {
        tier: 'tier0',
        fromOutcome: 'missing',
        toOutcome: 'dropped',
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
