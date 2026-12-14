import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { MappingContent } from '../../shared/proposal.ts'
import { buildMappingProposal } from '../../swarm/mapping.ts'
import type { PlannedSlice } from '../../swarm/planning.ts'
import { decideProposal } from '../review/decide.ts'
import { reviewWorkspace, writeProposalFixture } from '../review/fixture.test-utils.ts'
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
    links: [],
    tickets: [],
  })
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
      nodeIds: ['agent-desk:Screen/main'],
      files: [{ path: 'src/ask.py', text: 'class Ask:\n    pass\n' }],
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
    const rebuilt = buildMappingProposal({
      id: 'P-002',
      runId: 'run-2',
      slice,
      answer: CONTENT,
      createdAt: '2026-12-13T11:00:00.000Z',
      excludedSignatures: signatures,
    })
    expect(rebuilt.proposal).toBeNull()
    expect(rebuilt.excluded).toBe(4)
  })
})
