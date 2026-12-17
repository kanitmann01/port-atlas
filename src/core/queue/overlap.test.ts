import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PortItem } from '../../shared/contracts.ts'
import { legacyProofQualification } from '../../testing/acceptance-fixture.ts'
import { migrateLegacyProofQualification } from '../board/qualification.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { savePortItem } from '../registry/items.ts'
import { assignQueuedItem, enqueueItem, loadQueueRecord } from './store.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const dirs: string[] = []

function throwawayRegistry(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-queue-overlap-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function gateCriteria() {
  return {
    revision: 1,
    entries: [
      {
        id: 'works',
        tier: 'tier2' as const,
        currentBehaviour: 'current',
        expectedBehaviour: 'expected',
        evidence: ['legacy-app:File/src/a.py'],
      },
    ],
    advisorNotes: [],
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

function completeProof() {
  return {
    behaviourChecks: [
      { kind: 'unit' as const, name: 'works', result: 'passed' as const, evidence: 'pr-1' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `legacy-app:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
    ownerConfirmation: { by: 'owner', at: ISO },
    qualification: legacyProofQualification(),
  }
}

function writeItem(registryDir: string, fields: Partial<PortItem> & { id: string }): PortItem {
  const saved = savePortItem(registryDir, {
    schemaVersion: 1,
    title: `Item ${fields.id}`,
    area: 'ask',
    parity: 'none',
    sourceNodeIds: ['legacy-app:File/src/a.py'],
    links: [],
    tickets: [],
    criteria: gateCriteria(),
    ...fields,
  })
  if (fields.proof?.qualification?.policy === 'legacy-trusted-migration') {
    return migrateLegacyProofQualification({
      registryDir,
      itemId: saved.id,
      identity: 'owner',
      by: 'owner',
    })
  }
  return saved
}

function writeRawItem(registryDir: string, fields: Partial<PortItem> & { id: string }): PortItem {
  return savePortItem(registryDir, {
    schemaVersion: 1,
    title: `Item ${fields.id}`,
    area: 'ask',
    parity: 'none',
    sourceNodeIds: ['legacy-app:File/src/a.py'],
    links: [],
    tickets: [],
    criteria: gateCriteria(),
    ...fields,
  })
}

function expectOverlap(fn: () => unknown): AtlasError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(AtlasError)
    expect((error as AtlasError).code).toBe(ATLAS_CODES.queueSourceOverlap)
    return error as AtlasError
  }
  throw new Error('expected the call to refuse')
}

const now = () => new Date(ISO)

describe('queue source exclusivity (ticket #146)', () => {
  it('refuses enqueue of a legacy pointerless item overlapping a queued item', () => {
    const registryDir = throwawayRegistry()
    writeItem(registryDir, { id: 'F-001' })
    writeItem(registryDir, { id: 'F-002' })
    enqueueItem({ registryDir, itemId: 'F-001', now })
    const refused = expectOverlap(() => enqueueItem({ registryDir, itemId: 'F-002', now }))
    expect(refused.message).toContain('F-001')
    expect(refused.message).toContain('legacy-app:File/src/a.py')
    expect(loadQueueRecord(registryDir).entries.map((entry) => entry.itemId)).toEqual(['F-001'])
  })

  it('refuses assign when the overlap appears after enqueue', () => {
    const registryDir = throwawayRegistry()
    writeItem(registryDir, { id: 'F-001' })
    const second = writeItem(registryDir, {
      id: 'F-002',
      sourceNodeIds: ['legacy-app:File/src/b.py'],
    })
    enqueueItem({ registryDir, itemId: 'F-001', now })
    enqueueItem({ registryDir, itemId: 'F-002', now })
    // The board changed under the waiting entry: F-002 now claims F-001 nodes.
    savePortItem(registryDir, { ...second, sourceNodeIds: ['legacy-app:File/src/a.py'] })
    const goal = join(registryDir, '..', 'target')
    const refused = expectOverlap(() =>
      assignQueuedItem({
        registryDir,
        itemId: 'F-002',
        agentId: 'agent-1',
        targetPath: goal,
        sourcePath: join(registryDir, 'source'),
        now,
      }),
    )
    expect(refused.message).toContain('F-001')
    expect(
      loadQueueRecord(registryDir).entries.find((entry) => entry.itemId === 'F-002')?.state,
    ).toBe('waiting')
  })

  it('releases nodes when the queued blocker is skipped by decision', () => {
    const registryDir = throwawayRegistry()
    const first = writeItem(registryDir, { id: 'F-001' })
    writeItem(registryDir, { id: 'F-002' })
    enqueueItem({ registryDir, itemId: 'F-001', now })
    savePortItem(registryDir, { ...first, decisionRefs: ['decision-3'] })
    const entry = enqueueItem({ registryDir, itemId: 'F-002', now })
    expect(entry.itemId).toBe('F-002')
  })

  it('refuses a child enqueue after its parent is queued, on disjoint nodes', () => {
    const registryDir = throwawayRegistry()
    writeItem(registryDir, { id: 'F-001', sourceNodeIds: ['legacy-app:Capability/ask'] })
    writeItem(registryDir, {
      id: 'F-002',
      parentId: 'F-001',
      sourceNodeIds: ['legacy-app:File/src/a.py'],
    })
    enqueueItem({ registryDir, itemId: 'F-001', now })
    const refused = expectOverlap(() => enqueueItem({ registryDir, itemId: 'F-002', now }))
    expect(refused.message).toContain('F-001')
  })

  it('refuses enqueue overlapping a proof-verified done item that is not queued, until it is skipped', () => {
    const registryDir = throwawayRegistry()
    const done = writeItem(registryDir, { id: 'F-001', proof: completeProof() })
    writeItem(registryDir, { id: 'F-002' })
    const refused = expectOverlap(() => enqueueItem({ registryDir, itemId: 'F-002', now }))
    expect(refused.message).toContain('F-001')
    expect(loadQueueRecord(registryDir).entries).toEqual([])

    // Skipping the done item by decision releases its nodes too.
    savePortItem(registryDir, { ...done, decisionRefs: ['decision-7'] })
    enqueueItem({ registryDir, itemId: 'F-002', now })
    expect(loadQueueRecord(registryDir).entries.map((entry) => entry.itemId)).toEqual(['F-002'])
  })

  it('refuses assign on an ancestor relation that appears after enqueue', () => {
    const registryDir = throwawayRegistry()
    writeItem(registryDir, { id: 'F-001', sourceNodeIds: ['legacy-app:Capability/ask'] })
    const child = writeItem(registryDir, {
      id: 'F-002',
      sourceNodeIds: ['legacy-app:File/src/a.py'],
    })
    enqueueItem({ registryDir, itemId: 'F-001', now })
    enqueueItem({ registryDir, itemId: 'F-002', now })
    // The parent link appears under the waiting child.
    savePortItem(registryDir, { ...child, parentId: 'F-001' })
    const refused = expectOverlap(() =>
      assignQueuedItem({
        registryDir,
        itemId: 'F-002',
        agentId: 'agent-1',
        targetPath: join(registryDir, '..', 'target'),
        sourcePath: join(registryDir, 'source'),
        now,
      }),
    )
    expect(refused.message).toContain('F-001')
    expect(
      loadQueueRecord(registryDir).entries.find((entry) => entry.itemId === 'F-002')?.state,
    ).toBe('waiting')
  })

  it('refuses assign when the overlap is a proof-verified done item', () => {
    const registryDir = throwawayRegistry()
    writeItem(registryDir, { id: 'F-001', proof: completeProof() })
    const second = writeItem(registryDir, {
      id: 'F-002',
      sourceNodeIds: ['legacy-app:File/src/b.py'],
    })
    enqueueItem({ registryDir, itemId: 'F-002', now })
    // F-002 now claims the done item's node.
    savePortItem(registryDir, { ...second, sourceNodeIds: ['legacy-app:File/src/a.py'] })
    const refused = expectOverlap(() =>
      assignQueuedItem({
        registryDir,
        itemId: 'F-002',
        agentId: 'agent-1',
        targetPath: join(registryDir, '..', 'target'),
        sourcePath: join(registryDir, 'source'),
        now,
      }),
    )
    expect(refused.message).toContain('F-001')
  })

  it('does not treat a hand-written legacy proof as proof-verified done for source overlap', () => {
    const registryDir = throwawayRegistry()
    writeRawItem(registryDir, { id: 'F-001', proof: completeProof() })
    writeItem(registryDir, { id: 'F-002' })
    // The hand-written marker is not authenticated: F-002 may still proceed.
    const entry = enqueueItem({ registryDir, itemId: 'F-002', now })
    expect(entry.itemId).toBe('F-002')
    expect(loadQueueRecord(registryDir).entries.map((candidate) => candidate.itemId)).toEqual([
      'F-002',
    ])
  })

  it('queues and assigns siblings under one parent freely', () => {
    const registryDir = throwawayRegistry()
    writeItem(registryDir, { id: 'F-001', sourceNodeIds: ['legacy-app:Capability/ask'] })
    writeItem(registryDir, {
      id: 'F-002',
      parentId: 'F-001',
      sourceNodeIds: ['legacy-app:File/src/a.py'],
    })
    writeItem(registryDir, {
      id: 'F-003',
      parentId: 'F-001',
      sourceNodeIds: ['legacy-app:File/src/b.py'],
    })
    enqueueItem({ registryDir, itemId: 'F-002', now })
    enqueueItem({ registryDir, itemId: 'F-003', now })
    const assigned = assignQueuedItem({
      registryDir,
      itemId: 'F-002',
      agentId: 'agent-1',
      targetPath: join(registryDir, '..', 'target'),
      sourcePath: join(registryDir, 'source'),
      now,
    })
    expect(assigned.entry.itemId).toBe('F-002')
    expect(loadQueueRecord(registryDir).entries.map((entry) => entry.itemId)).toEqual([
      'F-002',
      'F-003',
    ])
  })

  it('does not let an item with incomplete proof block overlapping work', () => {
    const registryDir = throwawayRegistry()
    writeItem(registryDir, {
      id: 'F-001',
      proof: {
        behaviourChecks: [{ kind: 'unit', name: 'works', result: 'failed', evidence: 'pr-1' }],
        tiers: [],
        exceptions: [],
      },
    })
    writeItem(registryDir, { id: 'F-002' })
    // Proof present but not proof-verified done, and not queued: no block.
    enqueueItem({ registryDir, itemId: 'F-002', now })
    expect(loadQueueRecord(registryDir).entries.map((entry) => entry.itemId)).toEqual(['F-002'])
  })

  it('queues disjoint items freely', () => {
    const registryDir = throwawayRegistry()
    writeItem(registryDir, { id: 'F-001' })
    writeItem(registryDir, { id: 'F-002', sourceNodeIds: ['legacy-app:File/src/b.py'] })
    enqueueItem({ registryDir, itemId: 'F-001', now })
    enqueueItem({ registryDir, itemId: 'F-002', now })
    expect(loadQueueRecord(registryDir).entries.map((entry) => entry.itemId)).toEqual([
      'F-001',
      'F-002',
    ])
  })
})
