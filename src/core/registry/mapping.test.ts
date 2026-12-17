import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { MappingContent } from '../../shared/proposal.ts'
import {
  buildMappingProposal,
  type MappingAnswer,
  mappingConformanceSignature,
} from '../../swarm/mapping.ts'
import type { PlannedSlice } from '../../swarm/planning.ts'
import { deriveBoardState } from '../board/derive.ts'
import { approveProofInapplicability } from '../board/store.ts'
import { decideProposal } from '../review/decide.ts'
import { reviewWorkspace, writeProposalFixture } from '../review/fixture.test-utils.ts'
import { proofBlockers } from '../status/engine.ts'
import { loadFlows } from './flows.ts'
import { findPortItem, savePortItem } from './items.ts'
import { acceptMappingProposal, mappingContentOf, rejectedMappingSignatures } from './mapping.ts'

const CONTENT: MappingContent = {
  itemId: 'F-001',
  conformance: [
    {
      tier: 'tier1',
      outcome: 'excepted',
      sourcePointer: 'agent-desk:Screen/main',
      targetPointer: 'nexuus-bot:Screen/main',
      evidence: ['agent-desk:Screen/main'],
    },
    {
      tier: 'tier3',
      outcome: 'missing',
      sourcePointer: 'agent-desk:DataPoint/zoom',
      evidence: ['agent-desk:DataPoint/zoom'],
    },
  ],
  exceptions: [
    {
      tier: 'tier1',
      sourceBehaviour: 'old opens a modal dialog',
      targetDifference: 'new opens a panel',
      reason: 'the shell has no dialog host',
    },
  ],
  trackedBy: [{ number: 261, kind: 'pr', rationale: 'the port PR' }],
  flows: [
    {
      id: 'sign-in',
      name: 'Sign in',
      steps: [
        {
          index: 1,
          text: 'Open the sign-in screen',
          evidence: { repository: 'agent-desk', path: 'docs/PRD.md', startLine: 3, endLine: 5 },
        },
      ],
    },
  ],
}

function seedItem(registryDir: string): void {
  savePortItem(registryDir, {
    schemaVersion: 1,
    id: 'F-001',
    title: 'Ask panel',
    area: 'ask',
    parity: 'partial',
    sourceNodeIds: ['agent-desk:Screen/main'],
    evidence: ['agent-desk:File/src/ask.py'],
    links: [],
    tickets: [],
  })
}

function seedReviewWorkspaceFiles(root: string): void {
  mkdirSync(join(root, 'agent-desk', 'src'), { recursive: true })
  mkdirSync(join(root, 'nexuus-bot'), { recursive: true })
  writeFileSync(join(root, 'agent-desk', 'src', 'ask.py'), 'ask 1\nask 2\nask 3\n', 'utf8')
  writeFileSync(
    join(root, 'atlas.config.json'),
    JSON.stringify({
      schemaVersion: 1,
      repositories: [
        {
          name: 'agent-desk',
          path: join(root, 'agent-desk'),
          role: 'source',
          github: { owner: 'kanitmann01', name: 'agent-desk' },
        },
        {
          name: 'nexuus-bot',
          path: join(root, 'nexuus-bot'),
          role: 'target',
          github: { owner: 'kanitmann01', name: 'nexuus-bot' },
        },
      ],
      adapters: { substrate: 'graphify' },
      runner: 'hermes',
    }),
    'utf8',
  )
}

function mappingProposal(cacheDir: string, runId = 'run-1', id = 'P-001') {
  const path = writeProposalFixture(cacheDir, {
    runId,
    id,
    kind: 'ports_to',
    createdAt: '2026-12-13T10:00:00.000Z',
    item: 'F-001',
    content: JSON.parse(JSON.stringify(CONTENT)),
  })
  return path
}

function writeMappingContent(
  cacheDir: string,
  content: MappingContent,
  runId = 'run-1',
  id = 'P-001',
): string {
  return writeProposalFixture(cacheDir, {
    runId,
    id,
    kind: 'ports_to',
    createdAt: '2026-12-13T10:00:00.000Z',
    item: 'F-001',
    content: JSON.parse(JSON.stringify(content)),
  })
}

function proposalFromFile(path: string): never {
  return JSON.parse(readFileSync(path, 'utf8')) as never
}

/**
 * The live #166 shape (ticket #170): three distinct tier3 exceptions plus
 * excepted tier0 and tier1, whose reasons say those tiers are not present
 * in extraction (the not-present rule documented in src/swarm/mapping.ts).
 */
const MULTI_CONTENT: MappingContent = {
  itemId: 'F-001',
  conformance: [
    {
      tier: 'tier0',
      outcome: 'excepted',
      sourcePointer: 'agent-desk:File/parser.py',
      targetPointer: 'nexuus-bot:File/parser.ts',
      evidence: ['agent-desk:File/parser.py'],
    },
    {
      tier: 'tier1',
      outcome: 'excepted',
      sourcePointer: 'agent-desk:File/parser.py',
      targetPointer: 'nexuus-bot:File/parser.ts',
      evidence: ['agent-desk:File/parser.py'],
    },
    {
      tier: 'tier2',
      outcome: 'matched',
      sourcePointer: 'agent-desk:Symbol/parse',
      targetPointer: 'nexuus-bot:Symbol/parse',
      evidence: ['agent-desk:Symbol/parse'],
    },
    {
      tier: 'tier3',
      outcome: 'excepted',
      sourcePointer: 'agent-desk:DataPoint/zoom',
      targetPointer: 'nexuus-bot:DataPoint/zoom',
      evidence: ['agent-desk:DataPoint/zoom'],
    },
  ],
  exceptions: [
    {
      tier: 'tier3',
      sourceBehaviour: 'NamedTuple and IO types',
      targetDifference: 'plain object and string',
      reason: 'TypeScript has no NamedTuple or IO type',
    },
    {
      tier: 'tier3',
      sourceBehaviour: 'Python re and unicode escapes',
      targetDifference: 'sticky RegExp flags',
      reason: 'the target regex dialect differs',
    },
    {
      tier: 'tier3',
      sourceBehaviour: 'snake_case field names',
      targetDifference: 'camelCase field names',
      reason: 'target naming convention',
    },
    {
      tier: 'tier0',
      sourceBehaviour: 'source tier not extracted',
      targetDifference: 'target tier not extracted',
      reason: 'tier not present in source/target extraction',
    },
    {
      tier: 'tier1',
      sourceBehaviour: 'source tier not extracted',
      targetDifference: 'target tier not extracted',
      reason: 'tier not present in source/target extraction',
    },
  ],
}

describe('cross-mapping acceptance', () => {
  it('records conformance, an unapproved exception, a ticket hint and a confirmed flow', () => {
    const { cacheDir, registryDir, eventLog } = reviewWorkspace()
    seedItem(registryDir)
    mappingProposal(cacheDir)

    const result = decideProposal({ cacheDir, registryDir, eventLog }, 'run-1/P-001', {
      action: 'accept',
    })

    expect(result.conformanceItemIds).toEqual(['F-001'])
    expect(result.acceptedFlowIds).toEqual(['agent-desk:Flow/sign-in'])
    expect(result.skippedMappingEntries).toEqual([])
    const item = findPortItem(registryDir, 'F-001')
    // No parity value is set by acceptance, and nothing is marked done.
    expect(item?.parity).toBe('partial')
    expect(item?.proof?.ownerConfirmation).toBeUndefined()
    expect(item?.proof?.behaviourChecks).toEqual([])
    expect(item?.proof?.tiers).toEqual([
      {
        tier: 'tier1',
        outcome: 'excepted',
        sourcePointer: 'agent-desk:Screen/main',
        targetPointer: 'nexuus-bot:Screen/main',
      },
      {
        tier: 'tier3',
        outcome: 'missing',
        sourcePointer: 'agent-desk:DataPoint/zoom',
      },
    ])
    // The exception lands unapproved: the proof detail gate approves it later.
    expect(item?.proof?.exceptions).toEqual([
      {
        tier: 'tier1',
        sourceBehaviour: 'old opens a modal dialog',
        targetDifference: 'new opens a panel',
        reason: 'the shell has no dialog host',
      },
    ])
    expect(item?.tickets).toEqual([{ number: 261, kind: 'pr' }])
    const flows = loadFlows(registryDir)
    expect(flows).toHaveLength(1)
    expect(flows[0]?.provenance).toBe('confirmed')
    expect(flows[0]?.steps[0]?.text).toBe('Open the sign-in screen')
    expect(flows[0]?.steps[0]?.itemId).toBe('F-001')
  })

  it('strips a prior ownerConfirmation when re-accepting mapping onto existing proof', () => {
    const { cacheDir, registryDir } = reviewWorkspace()
    savePortItem(registryDir, {
      schemaVersion: 1,
      id: 'F-001',
      title: 'Ask panel',
      area: 'ask',
      parity: 'partial',
      sourceNodeIds: ['agent-desk:Screen/main'],
      links: [],
      tickets: [],
      proof: {
        behaviourChecks: [],
        tiers: [],
        exceptions: [],
        ownerConfirmation: { by: 'owner', at: '2026-12-13T10:00:00.000Z' },
      },
    })
    const path = mappingProposal(cacheDir)
    const proposal = JSON.parse(readFileSync(path, 'utf8')) as never
    const result = acceptMappingProposal({ registryDir, proposal })
    expect(result.conformanceItemIds).toEqual(['F-001'])
    const item = findPortItem(registryDir, 'F-001')
    expect(item?.proof?.ownerConfirmation).toBeUndefined()
    expect(item?.proof?.tiers).toHaveLength(2)
  })

  it('is idempotent on a repeated accept completed from the log', () => {
    const { cacheDir, registryDir, eventLog } = reviewWorkspace()
    seedItem(registryDir)
    mappingProposal(cacheDir)
    const options = { cacheDir, registryDir, eventLog }
    decideProposal(options, 'run-1/P-001', { action: 'accept' })
    const again = decideProposal(options, 'run-1/P-001', { action: 'accept' })
    expect(again.conformanceItemIds).toEqual(['F-001'])
    expect(findPortItem(registryDir, 'F-001')?.tickets).toEqual([{ number: 261, kind: 'pr' }])
    expect(loadFlows(registryDir)).toHaveLength(1)
  })

  it('skips conformance for an unknown item without inventing one', () => {
    const { cacheDir, registryDir } = reviewWorkspace()
    const path = mappingProposal(cacheDir)
    const proposal = JSON.parse(readFileSync(path, 'utf8')) as never
    const result = acceptMappingProposal({ registryDir, proposal })
    expect(result.mapped).toBe(true)
    expect(result.conformanceItemIds).toEqual([])
    expect(result.skipped).toEqual([{ label: 'F-001', reason: 'unknown-item' }])
    expect(findPortItem(registryDir, 'F-001')).toBeNull()
  })

  it('applies nothing to a generic ports_to proposal', () => {
    const { cacheDir, registryDir } = reviewWorkspace()
    seedItem(registryDir)
    const path = writeProposalFixture(cacheDir, {
      runId: 'run-9',
      id: 'P-001',
      kind: 'ports_to',
      createdAt: '2026-12-13T10:00:00.000Z',
      content: { summary: 'ports to the target' },
    })
    const proposal = JSON.parse(readFileSync(path, 'utf8')) as never
    expect(mappingContentOf(proposal)).toBeNull()
    expect(acceptMappingProposal({ registryDir, proposal }).mapped).toBe(false)
  })

  it('keeps a rejected proposal with its reason and never re-proposes its entries', () => {
    const { cacheDir, registryDir, eventLog } = reviewWorkspace()
    seedItem(registryDir)
    const path = mappingProposal(cacheDir)
    const options = { cacheDir, registryDir, eventLog }
    decideProposal(options, 'run-1/P-001', { action: 'reject', reason: 'wrong tier split' })

    const kept = JSON.parse(readFileSync(path, 'utf8')) as {
      decision: string
      note?: string
      content: typeof CONTENT
    }
    expect(kept.decision).toBe('rejected')
    expect(kept.note).toBe('wrong tier split')
    expect(kept.content.itemId).toBe('F-001')
    expect(findPortItem(registryDir, 'F-001')?.proof).toBeUndefined()

    const signatures = rejectedMappingSignatures({ cacheDir, eventLog })
    expect(signatures.size).toBe(4)
    const slice: PlannedSlice = {
      key: 'mapping:agent-desk:Item/F-001',
      title: 'Ask panel',
      nodeIds: [
        'agent-desk:Screen/main',
        'agent-desk:DataPoint/zoom',
        'agent-desk:Capability/ask',
        'agent-desk:Symbol/ask',
      ],
      files: [{ path: 'src/ask.py', text: 'class Ask:\n    pass\n' }],
      sourceRepository: 'agent-desk',
      sourceFileLineCounts: { 'src/ask.py': 2 },
      nodeIndex: {
        ids: [
          'agent-desk:Screen/main',
          'agent-desk:DataPoint/zoom',
          'agent-desk:Capability/ask',
          'agent-desk:Symbol/ask',
        ],
        omitted: 0,
      },
      report: {
        filesIncluded: 1,
        filesCut: 0,
        charsIncluded: 20,
        charsCut: 0,
        charsWindowCut: 0,
        missingPaths: [],
        pastEndCitations: [],
        truncated: false,
      },
      aliases: [],
    }
    const tier1 = CONTENT.conformance.find((entry) => entry.tier === 'tier1')
    const tier3 = CONTENT.conformance.find((entry) => entry.tier === 'tier3')
    if (tier1 === undefined || tier3 === undefined) {
      throw new Error('expected the incomplete historical fixture to keep tier1 and tier3')
    }
    const tier0Filler = {
      tier: 'tier0' as const,
      outcome: 'missing' as const,
      sourcePointer: 'agent-desk:Capability/ask',
      evidence: ['agent-desk:Capability/ask'],
    }
    const tier2Filler = {
      tier: 'tier2' as const,
      outcome: 'missing' as const,
      sourcePointer: 'agent-desk:Symbol/ask',
      evidence: ['agent-desk:Symbol/ask'],
    }
    const answer: MappingAnswer = {
      ...CONTENT,
      conformance: [tier0Filler, tier1, tier2Filler, tier3],
    }
    const allExcluded = new Set([
      ...signatures,
      mappingConformanceSignature(answer.itemId, tier0Filler),
      mappingConformanceSignature(answer.itemId, tier2Filler),
    ])
    const rebuilt = buildMappingProposal({
      id: 'P-002',
      runId: 'run-2',
      slice,
      answer,
      createdAt: '2026-12-13T11:00:00.000Z',
      excludedSignatures: allExcluded,
    })
    expect(rebuilt.proposal).toBeNull()
    expect(rebuilt.excluded).toBe(6)
  })

  it('keeps historical incomplete stored content readable in review and registry reads', () => {
    const { cacheDir, registryDir } = reviewWorkspace()
    seedItem(registryDir)
    // The F-004 shape: tier2 omitted from an accepted historical record.
    const historical: MappingContent = {
      itemId: 'F-001',
      conformance: [
        {
          tier: 'tier0',
          outcome: 'matched',
          sourcePointer: 'agent-desk:Capability/ask',
          targetPointer: 'nexuus-bot:Capability/ask',
          evidence: ['agent-desk:Capability/ask'],
        },
        {
          tier: 'tier1',
          outcome: 'matched',
          sourcePointer: 'agent-desk:Screen/main',
          targetPointer: 'nexuus-bot:Screen/main',
          evidence: ['agent-desk:Screen/main'],
        },
        {
          tier: 'tier3',
          outcome: 'matched',
          sourcePointer: 'agent-desk:DataPoint/zoom',
          targetPointer: 'nexuus-bot:DataPoint/zoom',
          evidence: ['agent-desk:DataPoint/zoom'],
        },
      ],
      rationale: 'tier2 claimed matched but omitted',
    }
    const path = writeMappingContent(cacheDir, historical)
    const proposal = proposalFromFile(path)
    const content = mappingContentOf(proposal)
    expect(content?.conformance.map((entry) => entry.tier)).toEqual(['tier0', 'tier1', 'tier3'])
    const accepted = acceptMappingProposal({ registryDir, proposal })
    expect(accepted.conformanceItemIds).toEqual(['F-001'])
    expect(findPortItem(registryDir, 'F-001')?.proof?.tiers.map((tier) => tier.tier)).toEqual([
      'tier0',
      'tier1',
      'tier3',
    ])
  })
})

describe('mapping exception sets (ticket #170)', () => {
  it('persists every same-tier exception one acceptance carries', () => {
    const { cacheDir, registryDir } = reviewWorkspace()
    seedItem(registryDir)
    const path = writeMappingContent(cacheDir, MULTI_CONTENT)

    const result = acceptMappingProposal({ registryDir, proposal: proposalFromFile(path) })

    expect(result.skipped).toEqual([])
    const item = findPortItem(registryDir, 'F-001')
    expect(item?.proof?.exceptions).toEqual(MULTI_CONTENT.exceptions)
    expect(item?.proof?.exceptions?.filter((exception) => exception.tier === 'tier3')).toHaveLength(
      3,
    )
  })

  it('dedupes an identical exception once and names the repeat as a skip', () => {
    const { cacheDir, registryDir, eventLog } = reviewWorkspace()
    seedItem(registryDir)
    const repeated = MULTI_CONTENT.exceptions?.[2]
    if (repeated === undefined) throw new Error('expected a tier3 exception fixture')
    const content: MappingContent = {
      itemId: 'F-001',
      conformance: [
        {
          tier: 'tier3',
          outcome: 'excepted',
          sourcePointer: 'agent-desk:DataPoint/zoom',
          targetPointer: 'nexuus-bot:DataPoint/zoom',
          evidence: ['agent-desk:DataPoint/zoom'],
        },
      ],
      exceptions: [
        repeated,
        { ...repeated },
        {
          tier: 'tier3',
          sourceBehaviour: 'snake_case field names',
          targetDifference: 'camelCase field names',
          reason: 'a different reason makes a distinct exception',
        },
      ],
    }
    writeMappingContent(cacheDir, content)

    const result = decideProposal({ cacheDir, registryDir, eventLog }, 'run-1/P-001', {
      action: 'accept',
    })

    expect(result.skippedMappingEntries).toEqual([
      {
        label: 'tier3 camelCase field names',
        reason: 'duplicate-exception',
        detail: 'target naming convention',
      },
    ])
    expect(findPortItem(registryDir, 'F-001')?.proof?.exceptions).toEqual([
      repeated,
      {
        tier: 'tier3',
        sourceBehaviour: 'snake_case field names',
        targetDifference: 'camelCase field names',
        reason: 'a different reason makes a distinct exception',
      },
    ])
  })

  it('replaces a named tier exception set atomically on re-mapping and names removals', () => {
    const { cacheDir, registryDir } = reviewWorkspace()
    seedItem(registryDir)
    const first = writeMappingContent(cacheDir, MULTI_CONTENT, 'run-1', 'P-001')
    acceptMappingProposal({ registryDir, proposal: proposalFromFile(first) })

    const replacement: MappingContent = {
      itemId: 'F-001',
      conformance: [
        {
          tier: 'tier2',
          outcome: 'matched',
          sourcePointer: 'agent-desk:Symbol/parse',
          targetPointer: 'nexuus-bot:Symbol/parse',
          evidence: ['agent-desk:Symbol/parse'],
        },
        {
          tier: 'tier3',
          outcome: 'excepted',
          sourcePointer: 'agent-desk:DataPoint/zoom',
          targetPointer: 'nexuus-bot:DataPoint/zoom',
          evidence: ['agent-desk:DataPoint/zoom'],
        },
      ],
      exceptions: [
        {
          tier: 'tier3',
          sourceBehaviour: 'snake_case field names',
          targetDifference: 'PascalCase type names',
          reason: 're-mapped naming difference',
        },
      ],
    }
    const second = writeMappingContent(cacheDir, replacement, 'run-2', 'P-001')
    const result = acceptMappingProposal({ registryDir, proposal: proposalFromFile(second) })

    // Prior tier3 exceptions are replaced as one set and each is named;
    // tier0 and tier1 exceptions ride forward because this proposal does
    // not name those tiers.
    expect(result.skipped).toEqual([
      {
        label: 'tier3 plain object and string',
        reason: 'replaced-exception',
        detail: 'TypeScript has no NamedTuple or IO type',
      },
      {
        label: 'tier3 sticky RegExp flags',
        reason: 'replaced-exception',
        detail: 'the target regex dialect differs',
      },
      {
        label: 'tier3 camelCase field names',
        reason: 'replaced-exception',
        detail: 'target naming convention',
      },
    ])
    const item = findPortItem(registryDir, 'F-001')
    expect(item?.proof?.exceptions?.map((exception) => exception.targetDifference)).toEqual([
      'target tier not extracted',
      'target tier not extracted',
      'PascalCase type names',
    ])
    expect(item?.proof?.exceptions?.map((exception) => exception.tier)).toEqual([
      'tier0',
      'tier1',
      'tier3',
    ])

    // Re-accepting the same replacement writes the same state and removes
    // nothing further: dropped entries are not resurrected or re-reported.
    const again = acceptMappingProposal({ registryDir, proposal: proposalFromFile(second) })
    expect(again.skipped).toEqual([])
    expect(findPortItem(registryDir, 'F-001')?.proof?.exceptions).toEqual(item?.proof?.exceptions)
  })

  it('keeps an approval only for the identical exception, never for a changed reason', () => {
    const { cacheDir, registryDir } = reviewWorkspace()
    savePortItem(registryDir, {
      schemaVersion: 1,
      id: 'F-001',
      title: 'Ask panel',
      area: 'ask',
      parity: 'partial',
      sourceNodeIds: ['agent-desk:Screen/main'],
      links: [],
      tickets: [],
      proof: {
        behaviourChecks: [],
        tiers: [
          {
            tier: 'tier3',
            outcome: 'excepted',
            sourcePointer: 'agent-desk:DataPoint/zoom',
            targetPointer: 'nexuus-bot:DataPoint/zoom',
          },
        ],
        exceptions: [
          {
            tier: 'tier3',
            sourceBehaviour: 'old opens a modal dialog',
            targetDifference: 'new opens a panel',
            reason: 'the shell has no dialog host',
            approver: 'owner',
          },
          {
            tier: 'tier3',
            sourceBehaviour: 'snake_case field names',
            targetDifference: 'camelCase field names',
            reason: 'original reason',
            approver: 'owner',
          },
        ],
      },
    })
    const content: MappingContent = {
      itemId: 'F-001',
      conformance: [
        {
          tier: 'tier3',
          outcome: 'excepted',
          sourcePointer: 'agent-desk:DataPoint/zoom',
          targetPointer: 'nexuus-bot:DataPoint/zoom',
          evidence: ['agent-desk:DataPoint/zoom'],
        },
      ],
      exceptions: [
        {
          tier: 'tier3',
          sourceBehaviour: 'old opens a modal dialog',
          targetDifference: 'new opens a panel',
          reason: 'the shell has no dialog host',
        },
        {
          tier: 'tier3',
          sourceBehaviour: 'snake_case field names',
          targetDifference: 'camelCase field names',
          reason: 'revised reason',
        },
      ],
    }
    const path = writeMappingContent(cacheDir, content)

    const result = acceptMappingProposal({ registryDir, proposal: proposalFromFile(path) })

    expect(result.skipped).toEqual([
      {
        label: 'tier3 camelCase field names',
        reason: 'replaced-exception',
        detail: 'original reason',
      },
    ])
    expect(findPortItem(registryDir, 'F-001')?.proof?.exceptions).toEqual([
      {
        tier: 'tier3',
        sourceBehaviour: 'old opens a modal dialog',
        targetDifference: 'new opens a panel',
        reason: 'the shell has no dialog host',
        approver: 'owner',
      },
      {
        tier: 'tier3',
        sourceBehaviour: 'snake_case field names',
        targetDifference: 'camelCase field names',
        reason: 'revised reason',
      },
    ])
  })

  it('accepts the six distinct outcomes verbatim without prose and blocks mismatched, missing and extraction-unavailable', () => {
    const { root, cacheDir, registryDir } = reviewWorkspace()
    seedReviewWorkspaceFiles(root)
    seedItem(registryDir)
    const content: MappingContent = {
      itemId: 'F-001',
      conformance: [
        {
          tier: 'tier0',
          outcome: 'genuinely-not-applicable',
          sourcePointer: 'agent-desk:File/src/ask.py',
          evidence: ['agent-desk:File/src/ask.py'],
          inapplicability: {
            basis: 'no-capability-layer',
            evidence: ['agent-desk:File/src/ask.py'],
          },
        },
        {
          tier: 'tier1',
          outcome: 'mismatched',
          sourcePointer: 'agent-desk:Screen/main',
          targetPointer: 'nexuus-bot:Screen/other',
          evidence: ['agent-desk:Screen/main'],
        },
        {
          tier: 'tier2',
          outcome: 'extraction-unavailable',
          sourcePointer: 'agent-desk:Symbol/parse',
          evidence: ['agent-desk:Symbol/parse'],
          rationale: 'tier not present in source/target extraction',
        },
        {
          tier: 'tier3',
          outcome: 'missing',
          sourcePointer: 'agent-desk:DataPoint/zoom',
          evidence: ['agent-desk:DataPoint/zoom'],
        },
      ],
    }
    const path = writeMappingContent(cacheDir, content)
    const result = acceptMappingProposal({ registryDir, proposal: proposalFromFile(path) })
    expect(result.conformanceItemIds).toEqual(['F-001'])
    const item = findPortItem(registryDir, 'F-001')
    expect(item?.proof?.tiers).toEqual([
      {
        tier: 'tier0',
        outcome: 'genuinely-not-applicable',
        sourcePointer: 'agent-desk:File/src/ask.py',
        inapplicability: {
          basis: 'no-capability-layer',
          evidence: ['agent-desk:File/src/ask.py'],
        },
      },
      {
        tier: 'tier1',
        outcome: 'mismatched',
        sourcePointer: 'agent-desk:Screen/main',
        targetPointer: 'nexuus-bot:Screen/other',
      },
      {
        tier: 'tier2',
        outcome: 'extraction-unavailable',
        sourcePointer: 'agent-desk:Symbol/parse',
        rationale: 'tier not present in source/target extraction',
      },
      {
        tier: 'tier3',
        outcome: 'missing',
        sourcePointer: 'agent-desk:DataPoint/zoom',
      },
    ])
    const blockers = item?.proof === undefined ? [] : proofBlockers(item.proof)
    expect(blockers.join('; ')).toContain('is mismatched')
    expect(blockers.join('; ')).toContain('is extraction-unavailable')
    expect(blockers.join('; ')).toContain('is missing expected functionality')
    expect(blockers.join('; ')).toContain(
      'Tier 0 capability (tier0) is genuinely-not-applicable without owner approval of its structured support',
    )
    expect(blockers.join('; ')).not.toContain('structured support required')
    if (item === null) throw new Error('expected the seeded item')
    expect(deriveBoardState(item, undefined).column).toBe('blocked')
    approveProofInapplicability({
      registryDir,
      itemId: 'F-001',
      by: 'Dana',
      tier: 'tier0',
      now: () => new Date('2026-12-13T11:00:00.000Z'),
    })
    const approvedItem = findPortItem(registryDir, 'F-001')
    expect(approvedItem?.proof?.tiers.find((tier) => tier.tier === 'tier0')?.approver).toBe('Dana')
    const afterApproval = approvedItem?.proof === undefined ? [] : proofBlockers(approvedItem.proof)
    expect(afterApproval.join('; ')).not.toContain('Tier 0 capability')
  })

  it('keeps a historical vague genuinely-not-applicable mapping readable but blocks it instead of auto-passing', () => {
    const { cacheDir, registryDir } = reviewWorkspace()
    seedItem(registryDir)
    const content: MappingContent = {
      itemId: 'F-001',
      conformance: [
        {
          tier: 'tier0',
          outcome: 'genuinely-not-applicable',
          sourcePointer: 'agent-desk:File/src/ask.py',
          evidence: ['agent-desk:File/src/ask.py'],
          rationale: 'n/a',
        },
        ...(['tier1', 'tier2', 'tier3'] as const).map((tier) => ({
          tier,
          outcome: 'matched' as const,
          sourcePointer: `agent-desk:${tier}`,
          targetPointer: `nexuus-bot:${tier}`,
          evidence: [`agent-desk:${tier}`],
        })),
      ],
    }
    const path = writeMappingContent(cacheDir, content)
    acceptMappingProposal({ registryDir, proposal: proposalFromFile(path) })
    const item = findPortItem(registryDir, 'F-001')
    expect(item?.proof?.tiers.find((tier) => tier.tier === 'tier0')?.rationale).toBe('n/a')
    expect(
      item?.proof?.tiers.find((tier) => tier.tier === 'tier0')?.inapplicability,
    ).toBeUndefined()
    const board = deriveBoardState(item as NonNullable<typeof item>, undefined)
    expect(board.column).toBe('blocked')
    expect(board.blockers.join('; ')).toContain(
      'Tier 0 capability (tier0) is genuinely-not-applicable without a supporting rationale',
    )
    expect(board.blockers.join('; ')).toContain('structured support required')
  })

  it('keeps historical Migration 1/2 stored excepted outcomes readable, not reclassified, and blocks the legacy extraction gap', () => {
    const { cacheDir, registryDir } = reviewWorkspace()
    seedItem(registryDir)
    const path = writeMappingContent(cacheDir, MULTI_CONTENT)
    acceptMappingProposal({ registryDir, proposal: proposalFromFile(path) })

    const item = findPortItem(registryDir, 'F-001')
    if (item === null) throw new Error('expected the seeded item')
    // Stored evidence keeps its historical `excepted` outcomes untouched.
    expect(item.proof?.tiers.find((tier) => tier.tier === 'tier0')?.outcome).toBe('excepted')
    expect(item.proof?.tiers.find((tier) => tier.tier === 'tier1')?.outcome).toBe('excepted')
    const board = deriveBoardState(item, undefined)
    expect(board.column).toBe('blocked')
    expect(board.blockers.join('; ')).toContain(
      'Tier 3 data points (tier3) is excepted without an approved exception for tier3',
    )
    expect(board.blockers.join('; ')).toContain(
      'Tier 0 capability (tier0) is legacy excepted for an extraction gap (tier not present in source/target extraction)',
    )
    expect(board.blockers.join('; ')).toContain(
      'Tier 1 component (tier1) is legacy excepted for an extraction gap',
    )
    expect(board.blockers.join('; ')).toContain('is not approved by the owner')
  })
})
