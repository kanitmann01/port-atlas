import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildMiningProposal, type MinedEntry, minedEntrySignature } from '../../swarm/mining.ts'
import type { PlannedSlice } from '../../swarm/planning.ts'
import { writeMiningProposal } from '../../swarm/proposals.ts'
import { EventLog } from '../events/log.ts'
import { decideProposal, type ReviewDecisionOptions } from '../review/decide.ts'
import { loadFeatures } from './features.ts'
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
  it('accepting a mined proposal records one discovered feature per entry, with stable never-reused ids and zero items (ticket #146)', () => {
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
    expect(result.createdFeatureIds).toEqual(['DF-001', 'DF-002'])
    expect(result.skippedMinedEntries).toEqual([])
    // No port items are created: only the seeded F-007 stands.
    expect(readdirSync(join(workspace.registryDir, 'items'))).toEqual(['F-007.json'])
    const features = loadFeatures(workspace.registryDir)
    expect(features.map((feature) => [feature.id, feature.title, feature.tier])).toEqual([
      ['DF-001', 'Ask questions', 'tier0'],
      ['DF-002', 'Composer calls send', 'tier2'],
    ])
    expect(features[0]).toMatchObject({
      signature: minedEntrySignature(entry({})),
      sourceNodeIds: ['agent-desk:Capability/ask'],
      evidence: ['docs/ask.md:3'],
      confidence: 0.9,
      proposalKey: `${RUN}/P-001`,
      acceptedAt: AT,
      acceptedBy: 'owner',
    })
    // Confidence is triage colour on the feature: no item, no proof, no Done.
    expect(loadPortItems(workspace.registryDir).map((loaded) => loaded.id)).toEqual(['F-007'])

    // A repeat accept completes without recording a second feature.
    const repeat = decideProposal(workspace.options(), `${RUN}/P-001`, { action: 'accept' })
    expect(repeat.createdFeatureIds).toEqual([])
    expect(repeat.skippedMinedEntries.map((skip) => skip.reason)).toEqual([
      'already-covered',
      'already-covered',
    ])
    expect(loadFeatures(workspace.registryDir).map((feature) => feature.id)).toEqual([
      'DF-001',
      'DF-002',
    ])
  })

  it('records a feature even when a seeded item already traces the same capability, and seeding never blocks mining (ticket #146)', () => {
    const workspace = throwaway()
    seededCapability(workspace.registryDir, 'F-001', 'agent-desk:Capability/ask')
    minedProposal(workspace, [entry({})])

    const result = decideProposal(workspace.options(), `${RUN}/P-001`, { action: 'accept' })

    expect(result.createdFeatureIds).toEqual(['DF-001'])
    expect(result.skippedMinedEntries).toEqual([])
    expect(loadFeatures(workspace.registryDir).map((feature) => feature.id)).toEqual(['DF-001'])
    expect(loadPortItems(workspace.registryDir).map((item) => item.id)).toEqual(['F-001'])
  })

  it('preserves a cross-tier entry sharing nodes with an earlier entry, and skips only an exact signature repeat (ticket #146)', () => {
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

    expect(result.createdFeatureIds).toEqual(['DF-001', 'DF-002'])
    expect(result.skippedMinedEntries).toEqual([])
    const created = loadFeatures(workspace.registryDir)
    expect(created.map((feature) => feature.title)).toEqual([
      'Parse things broadly',
      'Parser stream pipeline',
    ])
    expect(created[1]?.sourceNodeIds).toEqual([
      'agent-desk:Symbol/shared',
      'agent-desk:Symbol/pipeline',
    ])
    expect(loadPortItems(workspace.registryDir)).toEqual([])

    // The same entry arriving again in a later proposal has an exact
    // signature already recorded, so only it is skipped.
    minedProposal(workspace, [pipeline], 'P-002')
    const repeat = decideProposal(workspace.options(), `${RUN}/P-002`, { action: 'accept' })
    expect(repeat.createdFeatureIds).toEqual([])
    expect(repeat.skippedMinedEntries).toEqual([
      {
        title: 'Parser stream pipeline',
        sourceNodeIds: ['agent-desk:Symbol/shared', 'agent-desk:Symbol/pipeline'],
        reason: 'already-covered',
      },
    ])
  })

  it('preserves partially overlapping same-tier entries forward and in reverse, recording every distinct signature (ticket #146)', () => {
    const entries = [
      entry({
        tier: 'tier2',
        title: 'Nodes a and b',
        sourceNodeIds: ['agent-desk:Symbol/a', 'agent-desk:Symbol/b'],
      }),
      entry({
        tier: 'tier2',
        title: 'Nodes b and c',
        sourceNodeIds: ['agent-desk:Symbol/b', 'agent-desk:Symbol/c'],
      }),
      entry({
        tier: 'tier2',
        title: 'Nodes a and c',
        sourceNodeIds: ['agent-desk:Symbol/a', 'agent-desk:Symbol/c'],
      }),
      entry({
        tier: 'tier2',
        title: 'Node b alone',
        sourceNodeIds: ['agent-desk:Symbol/b'],
      }),
      entry({
        tier: 'tier1',
        title: 'Node b at tier 1',
        sourceNodeIds: ['agent-desk:Symbol/b'],
      }),
    ]
    const expectedSignatures = entries.map((item) => minedEntrySignature(item)).sort()

    for (const ordered of [entries, [...entries].reverse()]) {
      const workspace = throwaway()
      minedProposal(workspace, ordered)
      const result = decideProposal(workspace.options(), `${RUN}/P-001`, { action: 'accept' })
      expect(result.createdFeatureIds).toEqual(['DF-001', 'DF-002', 'DF-003', 'DF-004', 'DF-005'])
      expect(result.skippedMinedEntries).toEqual([])
      const recorded = loadFeatures(workspace.registryDir)
      expect(recorded.map((feature) => feature.signature).sort()).toEqual(expectedSignatures)
      expect(loadPortItems(workspace.registryDir)).toEqual([])

      // Idempotent repeat: no new features, same signatures stand.
      const repeat = decideProposal(workspace.options(), `${RUN}/P-001`, { action: 'accept' })
      expect(repeat.createdFeatureIds).toEqual([])
      expect(loadFeatures(workspace.registryDir)).toHaveLength(5)
    }
  })

  it('dedupes an exact signature repeated within one proposal and normalizes repeated node ids', () => {
    const workspace = throwaway()
    const repeated = entry({
      tier: 'tier2',
      title: 'Repeated nodes',
      sourceNodeIds: ['agent-desk:Symbol/x', 'agent-desk:Symbol/x', 'agent-desk:Symbol/y'],
    })
    // Built directly: the mining proposal builder already drops repeats.
    const result = acceptMinedProposal({
      registryDir: workspace.registryDir,
      proposal: {
        schemaVersion: 1,
        id: 'P-001',
        kind: 'feature',
        runId: RUN,
        title: 'Repeated nodes',
        sourceEvidence: [],
        targetEvidence: [],
        rationale: '',
        content: {
          entries: [repeated, repeated].map((item) => ({
            tier: item.tier,
            title: item.title,
            area: item.area,
            sourceNodeIds: item.sourceNodeIds,
            evidence: item.evidence,
            confidence: item.confidence,
          })),
        },
        quotedExcerpts: [],
        decision: 'pending',
        createdAt: AT,
      },
      acceptedBy: 'owner',
      now: () => new Date(AT),
    })

    expect(result.createdFeatureIds).toEqual(['DF-001'])
    expect(result.skipped).toEqual([
      {
        title: 'Repeated nodes',
        sourceNodeIds: ['agent-desk:Symbol/x', 'agent-desk:Symbol/y'],
        reason: 'already-covered',
      },
    ])
    expect(loadFeatures(workspace.registryDir)[0]?.sourceNodeIds).toEqual([
      'agent-desk:Symbol/x',
      'agent-desk:Symbol/y',
    ])
  })

  it('excludes the unknown-fallback bucket like seeding does, without consuming its other nodes', () => {
    const workspace = throwaway()
    minedProposal(workspace, [
      entry({
        title: 'Unknown section',
        area: 'unknown',
        sourceNodeIds: ['agent-desk:Capability/unknown', 'agent-desk:Symbol/shared'],
      }),
      entry({
        tier: 'tier1',
        title: 'Ask screen component',
        sourceNodeIds: ['agent-desk:Screen/main'],
        evidence: ['src/ask.py:1'],
      }),
      entry({
        tier: 'tier2',
        title: 'Shared symbol entry',
        sourceNodeIds: ['agent-desk:Symbol/shared'],
        evidence: ['src/ask.py:9'],
      }),
    ])

    const result = decideProposal(workspace.options(), `${RUN}/P-001`, { action: 'accept' })

    // The valid entry sharing the bucket entry's non-unknown node is recorded.
    expect(result.createdFeatureIds).toEqual(['DF-001', 'DF-002'])
    expect(result.skippedMinedEntries).toEqual([
      {
        title: 'Unknown section',
        sourceNodeIds: ['agent-desk:Capability/unknown', 'agent-desk:Symbol/shared'],
        reason: 'unknown-bucket',
      },
    ])
    expect(loadFeatures(workspace.registryDir).map((feature) => feature.title)).toEqual([
      'Ask screen component',
      'Shared symbol entry',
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
    expect(result).toEqual({ mined: false, createdFeatureIds: [], skipped: [] })
    expect(existsSync(join(workspace.registryDir, 'items'))).toBe(false)
    expect(existsSync(join(workspace.registryDir, 'features.json'))).toBe(false)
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

  it('excludes a re-proposed entry whose only difference is a repeated node id (review important 6)', () => {
    const workspace = throwaway()
    const rejected = entry({
      tier: 'tier2',
      title: 'Repeated nodes',
      sourceNodeIds: ['agent-desk:Symbol/x', 'agent-desk:Symbol/x', 'agent-desk:Symbol/y'],
    })
    const clean = entry({
      tier: 'tier2',
      title: 'Repeated nodes',
      sourceNodeIds: ['agent-desk:Symbol/x', 'agent-desk:Symbol/y'],
    })
    expect(minedEntrySignature(rejected)).toBe(minedEntrySignature(clean))
    minedProposal(workspace, [rejected])
    decideProposal(workspace.options(), `${RUN}/P-001`, {
      action: 'reject',
      reason: 'Node ids repeat',
    })
    const signatures = rejectedMiningSignatures({
      cacheDir: workspace.cacheDir,
      eventLog: workspace.eventLog,
    })
    const later = buildMiningProposal({
      id: 'P-001',
      runId: 'run-later',
      slice: SLICE,
      answer: { entries: [clean] },
      createdAt: AT,
      excludedSignatures: signatures,
    })
    expect(later.excluded).toBe(1)
    expect(later.proposal).toBeNull()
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
