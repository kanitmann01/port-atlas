import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildMiningProposal, type MinedEntry, minedEntrySignature } from '../../swarm/mining.ts'
import type { PlannedSlice } from '../../swarm/planning.ts'
import { writeMiningProposal } from '../../swarm/proposals.ts'
import { EventLog } from '../events/log.ts'
import { decideProposal, type ReviewDecisionOptions } from '../review/decide.ts'
import { loadPortItems, savePortItem } from './items.ts'
import { acceptMinedProposal, rejectedMiningSignatures } from './mining.ts'

const RUN = 'run-20261213T100000Z-aaaa'
const AT = '2026-12-13T12:00:00.000Z'

const entry = (fields: Partial<MinedEntry>): MinedEntry => ({
  tier: 'tier0',
  title: 'Ask questions',
  area: 'ask',
  sourceNodeIds: ['agent-desk:Capability/ask'],
  evidence: ['docs/ask.md:3'],
  confidence: 0.9,
  ...fields,
})

const SLICE: PlannedSlice = {
  key: 'mining:agent-desk:Screen/main',
  title: 'Main',
  nodeIds: ['agent-desk:Screen/main'],
  files: [{ path: 'src/ask.py', text: 'class Ask:\n    pass\n' }],
  report: {
    filesIncluded: 1,
    filesCut: 0,
    charsIncluded: 21,
    charsCut: 0,
    charsWindowCut: 0,
    missingPaths: [],
    pastEndCitations: [],
    truncated: false,
  },
  aliases: [],
}

function throwaway() {
  const root = mkdtempSync(join(tmpdir(), 'atlas-mining-accept-'))
  const cacheDir = join(root, '.atlas')
  const registryDir = join(root, 'registry')
  const eventLog = new EventLog(join(registryDir, 'events.jsonl'))
  const options = (): ReviewDecisionOptions => ({
    cacheDir,
    registryDir,
    eventLog,
    now: () => new Date(AT),
  })
  return { root, cacheDir, registryDir, eventLog, options }
}

/** Write one mined feature proposal through the real proposal builder and writer. */
function minedProposal(
  workspace: ReturnType<typeof throwaway>,
  entries: MinedEntry[],
  id = 'P-001',
  runId = RUN,
): string {
  const built = buildMiningProposal({
    id,
    runId,
    slice: SLICE,
    answer: { entries },
    createdAt: AT,
  })
  if (built.proposal === null) throw new Error('test proposal was fully excluded')
  return writeMiningProposal(workspace.cacheDir, runId, built.proposal)
}

/** A deterministic Tier 0 seeded item, exactly as ticket #120 writes one. */
function seededCapability(registryDir: string, id: string, nodeId: string): void {
  savePortItem(registryDir, {
    schemaVersion: 1,
    id,
    title: 'Ask questions',
    area: 'ask',
    parity: 'none',
    sourceNodeIds: [nodeId],
    links: [],
    tickets: [],
  })
}

describe('mining acceptance', () => {
  it('accepting a mined proposal creates one item file per entry with stable never-reused ids', () => {
    const workspace = throwaway()
    seededCapability(workspace.registryDir, 'F-007', 'agent-desk:Capability/other')
    minedProposal(workspace, [
      entry({}),
      entry({
        tier: 'tier2',
        title: 'Composer calls send',
        sourceNodeIds: ['agent-desk:Symbol/send'],
        evidence: ['src/ask.py:42'],
      }),
    ])

    const result = decideProposal(workspace.options(), `${RUN}/P-001`, { action: 'accept' })

    expect(result.decision).toBe('accepted')
    expect(result.createdItemIds).toEqual(['F-008', 'F-009'])
    expect(result.skippedMinedEntries).toEqual([])
    expect(readdirSync(join(workspace.registryDir, 'items'))).toEqual([
      'F-007.json',
      'F-008.json',
      'F-009.json',
    ])
    const raw = readFileSync(join(workspace.registryDir, 'items', 'F-008.json'), 'utf8')
    const keys = [...raw.matchAll(/^ {2}"([^"]+)":/gm)].map((match) => match[1])
    expect(keys).toEqual([...keys].sort())
    const item = JSON.parse(raw) as {
      id: string
      parity: string
      sourceNodeIds: string[]
      tierPointers: Array<{ tier: string; pointer: string }>
      evidence: string[]
      proof?: unknown
    }
    expect(item).toMatchObject({
      id: 'F-008',
      parity: 'none',
      sourceNodeIds: ['agent-desk:Capability/ask'],
      evidence: ['docs/ask.md:3'],
    })
    expect(item.tierPointers).toEqual([
      { tier: 'tier0', pointer: 'docs/ask.md:3', sourceNodeId: 'agent-desk:Capability/ask' },
    ])
    // Acceptance creates a plain item: no proof, so confidence confers no Done.
    expect(item.proof).toBeUndefined()

    // A repeat accept completes without creating a second item for the entry.
    const repeat = decideProposal(workspace.options(), `${RUN}/P-001`, { action: 'accept' })
    expect(repeat.createdItemIds).toEqual([])
    expect(loadPortItems(workspace.registryDir).map((loaded) => loaded.id)).toEqual([
      'F-007',
      'F-008',
      'F-009',
    ])
  })

  it('does not duplicate a capability already seeded deterministically, and reports the skip', () => {
    const workspace = throwaway()
    seededCapability(workspace.registryDir, 'F-001', 'agent-desk:Capability/ask')
    minedProposal(workspace, [entry({})])

    const result = decideProposal(workspace.options(), `${RUN}/P-001`, { action: 'accept' })

    expect(result.createdItemIds).toEqual([])
    expect(result.skippedMinedEntries).toEqual([
      {
        title: 'Ask questions',
        sourceNodeIds: ['agent-desk:Capability/ask'],
        reason: 'already-covered',
      },
    ])
    expect(loadPortItems(workspace.registryDir).map((item) => item.id)).toEqual(['F-001'])
  })

  it('creates a cross-tier entry sharing nodes with an earlier tier entry, but still skips a fully covered same-tier duplicate (ticket #146)', () => {
    const workspace = throwaway()
    const pipeline = entry({
      tier: 'tier2',
      title: 'Parser stream pipeline',
      sourceNodeIds: ['agent-desk:Symbol/shared', 'agent-desk:Symbol/pipeline'],
    })
    minedProposal(workspace, [
      entry({
        tier: 'tier0',
        title: 'Parse things broadly',
        sourceNodeIds: ['agent-desk:Symbol/shared', 'agent-desk:Symbol/broad'],
      }),
      pipeline,
    ])

    const result = decideProposal(workspace.options(), `${RUN}/P-001`, { action: 'accept' })

    expect(result.createdItemIds).toEqual(['F-001', 'F-002'])
    expect(result.skippedMinedEntries).toEqual([])
    const created = loadPortItems(workspace.registryDir)
    expect(created.map((item) => item.title)).toEqual([
      'Parse things broadly',
      'Parser stream pipeline',
    ])
    expect(created[1]?.sourceNodeIds).toEqual([
      'agent-desk:Symbol/shared',
      'agent-desk:Symbol/pipeline',
    ])

    // The same tier2 entry arriving again in a later proposal is fully
    // covered at its own tier, so legitimate dedupe still skips it.
    minedProposal(workspace, [pipeline], 'P-002')
    const repeat = decideProposal(workspace.options(), `${RUN}/P-002`, { action: 'accept' })
    expect(repeat.createdItemIds).toEqual([])
    expect(repeat.skippedMinedEntries).toEqual([
      {
        title: 'Parser stream pipeline',
        sourceNodeIds: ['agent-desk:Symbol/shared', 'agent-desk:Symbol/pipeline'],
        reason: 'already-covered',
      },
    ])
  })

  it('creates a partially overlapping same-tier entry, and skips only the fully covered one (ticket #146)', () => {
    const workspace = throwaway()
    minedProposal(workspace, [
      entry({
        tier: 'tier2',
        title: 'First pipeline half',
        sourceNodeIds: ['agent-desk:Symbol/x', 'agent-desk:Symbol/y'],
      }),
      entry({
        tier: 'tier2',
        title: 'Second pipeline half',
        sourceNodeIds: ['agent-desk:Symbol/y', 'agent-desk:Symbol/z'],
      }),
      entry({
        tier: 'tier2',
        title: 'Second pipeline half again',
        sourceNodeIds: ['agent-desk:Symbol/y', 'agent-desk:Symbol/z'],
      }),
    ])

    const result = decideProposal(workspace.options(), `${RUN}/P-001`, { action: 'accept' })

    expect(result.createdItemIds).toEqual(['F-001', 'F-002'])
    expect(result.skippedMinedEntries).toEqual([
      {
        title: 'Second pipeline half again',
        sourceNodeIds: ['agent-desk:Symbol/y', 'agent-desk:Symbol/z'],
        reason: 'already-covered',
      },
    ])
  })

  it('excludes the unknown-fallback bucket like seeding does', () => {
    const workspace = throwaway()
    const proposalPath = minedProposal(workspace, [
      entry({
        title: 'Unknown section',
        area: 'unknown',
        sourceNodeIds: ['agent-desk:Capability/unknown'],
      }),
      entry({
        tier: 'tier1',
        title: 'Ask screen component',
        sourceNodeIds: ['agent-desk:Screen/main'],
        evidence: ['src/ask.py:1'],
      }),
    ])
    void proposalPath

    const result = decideProposal(workspace.options(), `${RUN}/P-001`, { action: 'accept' })

    expect(result.createdItemIds).toEqual(['F-001'])
    expect(result.skippedMinedEntries).toEqual([
      {
        title: 'Unknown section',
        sourceNodeIds: ['agent-desk:Capability/unknown'],
        reason: 'unknown-bucket',
      },
    ])
  })

  it('acceptMinedProposal reports mined false for a generic feature proposal', () => {
    const workspace = throwaway()
    const result = acceptMinedProposal({
      registryDir: workspace.registryDir,
      proposal: {
        schemaVersion: 1,
        id: 'P-001',
        kind: 'feature',
        runId: RUN,
        title: 'Ask panel',
        sourceEvidence: [],
        targetEvidence: [],
        rationale: '',
        content: { note: 'opaque content, not mined entries' },
        quotedExcerpts: [],
        decision: 'pending',
        createdAt: AT,
      },
    })
    expect(result).toEqual({ mined: false, createdIds: [], skipped: [] })
    expect(existsSync(join(workspace.registryDir, 'items'))).toBe(false)
  })

  it('keeps a rejected proposal with its reason and never re-proposes its entries', () => {
    const workspace = throwaway()
    const rejected = entry({})
    const kept = entry({
      tier: 'tier3',
      title: 'Composer text value',
      sourceNodeIds: ['agent-desk:DataPoint/text'],
      evidence: ['src/ask.py:7'],
    })
    minedProposal(workspace, [rejected])

    decideProposal(workspace.options(), `${RUN}/P-001`, {
      action: 'reject',
      reason: 'The capability is already covered by the seeded item',
    })

    const stored = JSON.parse(
      readFileSync(join(workspace.cacheDir, 'proposals', 'feature', RUN, 'P-001.json'), 'utf8'),
    ) as { decision: string; note?: string }
    expect(stored.decision).toBe('rejected')
    expect(stored.note).toBe('The capability is already covered by the seeded item')
    expect(workspace.eventLog.read().map((event) => event.kind)).toEqual(['review.rejected'])

    const signatures = rejectedMiningSignatures({
      cacheDir: workspace.cacheDir,
      eventLog: workspace.eventLog,
    })
    expect(signatures.has(minedEntrySignature(rejected))).toBe(true)

    // A later mining run drops the rejected entry and keeps the other one.
    const later = buildMiningProposal({
      id: 'P-001',
      runId: 'run-later',
      slice: SLICE,
      answer: { entries: [rejected, kept] },
      createdAt: AT,
      excludedSignatures: signatures,
    })
    expect(later.excluded).toBe(1)
    const content = later.proposal?.content as { entries: MinedEntry[] }
    expect(content.entries.map((mined) => mined.title)).toEqual(['Composer text value'])
  })

  it('refuses a reason on a non-rejection decision', () => {
    const workspace = throwaway()
    minedProposal(workspace, [entry({})])
    expect(() =>
      decideProposal(workspace.options(), `${RUN}/P-001`, { action: 'accept', reason: 'no' }),
    ).toThrow(/Cannot decide .* as requested/)
    expect(loadPortItems(workspace.registryDir)).toEqual([])
  })
})
