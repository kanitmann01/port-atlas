import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PortItem } from '../../shared/contracts.ts'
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
  }
}

function writeItem(registryDir: string, fields: Partial<PortItem> & { id: string }): PortItem {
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

  it('refuses enqueue overlapping a proof-verified done item that is not queued', () => {
    const registryDir = throwawayRegistry()
    writeItem(registryDir, { id: 'F-001', proof: completeProof() })
    writeItem(registryDir, { id: 'F-002' })
    const refused = expectOverlap(() => enqueueItem({ registryDir, itemId: 'F-002', now }))
    expect(refused.message).toContain('F-001')

    // Skipping the done item releases it too.
    const done = loadQueueRecord(registryDir)
    expect(done.entries).toEqual([])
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
