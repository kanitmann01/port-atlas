import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PortItem } from '../../shared/contracts.ts'
import { legacyProofQualification } from '../../testing/acceptance-fixture.ts'
import { migrateLegacyProofQualification } from '../board/qualification.ts'
import { ensureIdentityStore, setWorkspaceClassification } from '../identity/store.ts'
import { findPortItem, savePortItem } from '../registry/items.ts'
import { assertExecutionTargetAllowed, buildJobSheet } from './job-sheet.ts'
import { orderQueuedItems, queueBlockers } from './ordering.ts'
import {
  assertLaunchWithinConcurrencyLimit,
  assignQueuedItem,
  DEFAULT_CONCURRENCY_LIMIT,
  enqueueItem,
  loadQueueRecord,
  previewHandOff,
  QUEUE_FILE,
  queueView,
  releaseQueuedItem,
  removeQueuedItem,
} from './store.ts'

const dirs: string[] = []

const ISO = '2026-12-13T00:00:00.000Z'

function tempRegistry(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-queue-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'items'), { recursive: true })
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function criteria(revision = 1) {
  return {
    revision,
    entries: [
      {
        id: 'zoom-follows-pointer',
        tier: 'tier2' as const,
        currentBehaviour: 'Zoom centres on the canvas centre',
        expectedBehaviour: 'Zoom centres on the pointer',
        evidence: ['agent-desk:File/zoom.py'],
      },
    ],
    advisorNotes: [
      {
        id: 'note-1',
        text: 'watch the pan neighbour',
        disposition: {
          kind: 'waived' as const,
          by: 'owner',
          at: ISO,
          reason: 'covered by the zoom check',
        },
      },
    ],
    approval: { revision, by: 'owner', at: ISO },
  }
}

function completeProof() {
  return {
    behaviourChecks: [
      { kind: 'unit' as const, name: 'zoom works', result: 'passed' as const, evidence: 'pr-1' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
    ownerConfirmation: { by: 'owner', at: ISO },
    qualification: legacyProofQualification(),
  }
}

function item(fields: Partial<PortItem> & { id: string }): PortItem {
  return {
    schemaVersion: 1,
    title: `Item ${fields.id}`,
    area: 'Ask',
    parity: 'none',
    // Distinct per item by default: the queue refuses overlapping source
    // nodes (ticket #146), so fixtures queue disjoint items unless a test
    // names an overlap on purpose.
    sourceNodeIds: [`agent-desk:File/${fields.id}.py`],
    links: [],
    tickets: [],
    ...fields,
  }
}

function writeItem(registry: string, fields: Partial<PortItem> & { id: string }): PortItem {
  const saved = savePortItem(registry, item(fields))
  if (fields.proof?.qualification?.policy === 'legacy-trusted-migration') {
    return migrateLegacyProofQualification({
      registryDir: registry,
      itemId: saved.id,
      identity: 'owner',
      by: 'owner',
    })
  }
  return saved
}

function writeRawItem(registry: string, fields: Partial<PortItem> & { id: string }): PortItem {
  return savePortItem(registry, item(fields))
}

function byId(items: readonly PortItem[]): Map<string, PortItem> {
  return new Map(items.map((entry) => [entry.id, entry]))
}

describe('job sheet builder', () => {
  it('carries source pointers, behaviour with checks, exceptions, dispositions and criteria revision', () => {
    const sheet = buildJobSheet(
      item({
        id: 'F-012',
        criteria: criteria(),
        proof: {
          behaviourChecks: [],
          tiers: [],
          exceptions: [
            {
              tier: 'tier2',
              sourceBehaviour: 'old wording',
              targetDifference: 'new wording',
              reason: 'localisation',
              approver: 'owner',
            },
            {
              tier: 'tier2',
              sourceBehaviour: 'old delay',
              targetDifference: 'no delay',
              reason: 'speed',
            },
          ],
        },
      }),
      { revision: 2, generatedAt: ISO, targetName: 'nexuus-bot', sourceName: 'agent-desk' },
    )
    expect(sheet.itemId).toBe('F-012')
    expect(sheet.revision).toBe(2)
    expect(sheet.criteriaRevision).toBe(1)
    expect(sheet.sourcePointers).toEqual(['agent-desk:File/F-012.py'])
    expect(sheet.behaviourToPreserve).toEqual([
      expect.objectContaining({ criterionId: 'zoom-follows-pointer', tier: 'tier2' }),
    ])
    // Only approved exceptions ride the job sheet.
    expect(sheet.approvedExceptions).toHaveLength(1)
    expect(sheet.approvedExceptions[0]?.targetDifference).toBe('new wording')
    expect(sheet.advisorDispositions).toEqual([
      expect.objectContaining({
        noteId: 'note-1',
        disposition: expect.objectContaining({ kind: 'waived' }),
      }),
    ])
    expect(sheet.targetConventions.join(' ')).toContain('nexuus-bot')
    expect(sheet.doneMeaning.join(' ')).toContain('owner')
    expect(sheet.area).toBe('Ask')
  })
})

describe('queue ordering rule table', () => {
  it('orders dependencies first, then capability section (area), then item id', () => {
    const items = [
      item({ id: 'F-003', area: 'Ask', dependsOn: ['F-002'] }),
      item({ id: 'F-002', area: 'Zoom' }),
      item({ id: 'F-001', area: 'Ask' }),
      item({ id: 'F-004', area: 'Ask' }),
    ]
    // Roots by (area, id): Ask/F-001, Ask/F-004, Zoom/F-002, then F-003 unlocked.
    expect(orderQueuedItems(items)).toEqual(['F-001', 'F-004', 'F-002', 'F-003'])
  })

  it('keeps a cycle deterministic instead of dropping items', () => {
    const items = [
      item({ id: 'F-005', area: 'Zoom', dependsOn: ['F-004'] }),
      item({ id: 'F-004', area: 'Ask', dependsOn: ['F-005'] }),
      item({ id: 'F-001', area: 'Canvas' }),
    ]
    expect(orderQueuedItems(items)).toEqual(['F-001', 'F-004', 'F-005'])
  })

  it('ignores dependencies outside the queued set for ordering', () => {
    const items = [
      item({ id: 'F-002', area: 'Zoom', dependsOn: ['F-009'] }),
      item({ id: 'F-001', area: 'Ask' }),
    ]
    expect(orderQueuedItems(items)).toEqual(['F-001', 'F-002'])
  })
})

describe('queue readiness rule table', () => {
  it('names a gate blocker distinctly from a dependency blocker', () => {
    const gated = item({ id: 'F-001' })
    const dependent = item({
      id: 'F-002',
      criteria: criteria(),
      dependsOn: ['F-001'],
    })
    const all = byId([gated, dependent])
    expect(queueBlockers(gated, all)).toEqual([expect.objectContaining({ kind: 'criteria-gate' })])
    expect(queueBlockers(gated, all)[0]?.message).toContain('not recorded')
    const depBlockers = queueBlockers(dependent, all)
    expect(depBlockers).toEqual([
      expect.objectContaining({ kind: 'dependency', dependencyId: 'F-001' }),
    ])
    expect(depBlockers[0]?.message).toContain('F-001')
    expect(depBlockers[0]?.message).toContain('not done')
  })

  it('is ready when the gate passes and dependencies are done, absent, or skipped', () => {
    const registry = tempRegistry()
    const done = writeItem(registry, { id: 'F-001', criteria: criteria(), proof: completeProof() })
    const skipped = item({ id: 'F-002', parity: 'replaced' })
    const ready = item({
      id: 'F-003',
      criteria: criteria(),
      dependsOn: ['F-001', 'F-002', 'F-099'],
    })
    const all = byId([done, skipped, ready])
    expect(queueBlockers(ready, all, registry)).toEqual([])
  })

  it('requires a recorded validation promotion before validation proof satisfies a dependency', () => {
    const validationRegistry = tempRegistry()
    const ensured = ensureIdentityStore(validationRegistry)
    setWorkspaceClassification(validationRegistry, 'validation', ensured.ownerCredential)
    const productionRegistry = tempRegistry()
    ensureIdentityStore(productionRegistry)
    const proof = {
      ...completeProof(),
      validationOnly: true,
      qualification: undefined,
    } as unknown as PortItem['proof']
    const dependency = item({
      id: 'F-001',
      validationOnly: true,
      criteria: criteria(),
      proof,
    })
    const dependent = item({
      id: 'F-002',
      validationOnly: true,
      criteria: criteria(),
      dependsOn: ['F-001'],
    })
    const all = byId([dependency, dependent])
    // Proof alone is not enough: the dependency's code only exists in the
    // accumulated validation tree after its validation promotion is recorded.
    expect(queueBlockers(dependent, all, validationRegistry)).toEqual([
      expect.objectContaining({ kind: 'dependency', dependencyId: 'F-001' }),
    ])
    appendFileSync(
      join(validationRegistry, 'events.jsonl'),
      `${JSON.stringify({
        kind: 'porting.promoted',
        subjectId: 'F-001',
        validationOnly: true,
        workspaceClassification: 'validation',
        actor: 'agent-1',
        time: ISO,
        after: { itemId: 'F-001', simulated: true, commit: 'a'.repeat(40) },
      })}\n`,
    )
    expect(queueBlockers(dependent, all, validationRegistry)).toEqual([])
    expect(queueBlockers(dependent, all, productionRegistry)[0]).toMatchObject({
      kind: 'dependency',
      dependencyId: 'F-001',
    })
  })

  it('blocks a dependency whose proof carries only a hand-written legacy marker', () => {
    const registry = tempRegistry()
    const unqualified = writeRawItem(registry, {
      id: 'F-001',
      criteria: criteria(),
      proof: completeProof(),
    })
    const ready = item({ id: 'F-003', criteria: criteria(), dependsOn: ['F-001'] })
    const all = byId([unqualified, ready])
    const blockers = queueBlockers(ready, all, registry)
    expect(blockers).toEqual([
      expect.objectContaining({ kind: 'dependency', dependencyId: 'F-001' }),
    ])
    expect(blockers[0]?.message).toMatch(/qualification|not done/)
    migrateLegacyProofQualification({
      registryDir: registry,
      itemId: 'F-001',
      identity: 'owner',
      by: 'owner',
    })
    const migrated = findPortItem(registry, 'F-001') as PortItem
    expect(queueBlockers(ready, byId([migrated, ready]), registry)).toEqual([])
  })

  it('does not trust a verified override without complete proof as a satisfied dependency', () => {
    const overridden = item({
      id: 'F-001',
      statusOverride: { status: 'verified', reason: 'trust me', by: 'owner', at: ISO },
    })
    const ready = item({ id: 'F-003', criteria: criteria(), dependsOn: ['F-001'] })
    const blockers = queueBlockers(ready, byId([overridden, ready]))
    expect(blockers).toEqual([
      expect.objectContaining({ kind: 'dependency', dependencyId: 'F-001' }),
    ])
    expect(blockers[0]?.message).toContain('not done')
  })

  it('treats decision-skipped dependencies as satisfied unless a full link overrides the skip', () => {
    const decided = item({ id: 'F-001', decisionRefs: ['D1'] })
    const ready = item({ id: 'F-003', criteria: criteria(), dependsOn: ['F-001'] })
    expect(queueBlockers(ready, byId([decided, ready]))).toEqual([])
    const fullDecided = item({
      id: 'F-001',
      decisionRefs: ['D1'],
      links: [
        {
          targetId: 'nexuus-bot:File/src/app.ts',
          parity: 'full',
          provenance: 'confirmed',
        },
      ],
    })
    expect(queueBlockers(ready, byId([fullDecided, ready]))[0]?.kind).toBe('dependency')
  })

  it('blocks on a dependency present but not done, naming its derived status', () => {
    const pending = item({ id: 'F-001' })
    const ready = item({ id: 'F-003', criteria: criteria(), dependsOn: ['F-001'] })
    const blockers = queueBlockers(ready, byId([pending, ready]))
    expect(blockers[0]?.message).toContain('unassessed')
  })
})

describe('queue store', () => {
  it('refuses to enqueue a gate-blocked item and writes nothing', () => {
    const registry = tempRegistry()
    writeItem(registry, { id: 'F-001' })
    expect(() => enqueueItem({ registryDir: registry, itemId: 'F-001' })).toThrow(/not recorded/)
    expect(existsSync(join(registry, QUEUE_FILE))).toBe(false)
  })

  it('enqueues an immutable job sheet snapshot and persists it across a reload', () => {
    const registry = tempRegistry()
    writeItem(registry, { id: 'F-001', criteria: criteria() })
    const first = enqueueItem({ registryDir: registry, itemId: 'F-001', now: () => new Date(ISO) })
    expect(first.jobSheet.revision).toBe(1)
    expect(first.state).toBe('waiting')
    // Re-enqueue with unchanged criteria keeps the same snapshot and file.
    const before = readFileSync(join(registry, QUEUE_FILE), 'utf8')
    const again = enqueueItem({ registryDir: registry, itemId: 'F-001' })
    expect(again.jobSheet.revision).toBe(1)
    expect(readFileSync(join(registry, QUEUE_FILE), 'utf8')).toBe(before)
    // A fresh load (a restart) sees the same record.
    expect(loadQueueRecord(registry).entries[0]?.jobSheet).toEqual(first.jobSheet)
    // Criteria change: a new revisioned snapshot.
    writeItem(registry, { id: 'F-001', criteria: criteria(2) })
    const regenerated = enqueueItem({ registryDir: registry, itemId: 'F-001' })
    expect(regenerated.jobSheet.revision).toBe(2)
    expect(regenerated.jobSheet.criteriaRevision).toBe(2)
    expect(loadQueueRecord(registry).entries[0]?.jobSheet.revision).toBe(2)
  })

  it('assigns up to the limit, never twice, and releases back to waiting', () => {
    const registry = tempRegistry()
    writeItem(registry, { id: 'F-001', criteria: criteria() })
    writeItem(registry, { id: 'F-002', criteria: criteria() })
    enqueueItem({ registryDir: registry, itemId: 'F-001', now: () => new Date(ISO) })
    enqueueItem({ registryDir: registry, itemId: 'F-002', now: () => new Date(ISO) })
    const paths = { sourcePath: join(registry, 'source'), targetPath: join(registry, 'target') }
    const assigned = assignQueuedItem({
      registryDir: registry,
      itemId: 'F-001',
      agentId: 'agent-a',
      ...paths,
      now: () => new Date(ISO),
    })
    expect(assigned.entry.state).toBe('assigned')
    expect(assigned.entry.assignment).toMatchObject({ agentId: 'agent-a', assignedAt: ISO })
    expect(assigned.handOff.jobSheet.itemId).toBe('F-001')
    // Same item twice is refused, even for another agent.
    expect(() =>
      assignQueuedItem({ registryDir: registry, itemId: 'F-001', agentId: 'agent-b', ...paths }),
    ).toThrow(/already assigned/)
    // Default limit is 1.
    expect(DEFAULT_CONCURRENCY_LIMIT).toBe(1)
    expect(() =>
      assignQueuedItem({ registryDir: registry, itemId: 'F-002', agentId: 'agent-b', ...paths }),
    ).toThrow(/limit 1/)
    // The refusal names the exact release step for the held item (ticket #178).
    let limitError: unknown
    try {
      assignQueuedItem({ registryDir: registry, itemId: 'F-002', agentId: 'agent-b', ...paths })
    } catch (error) {
      limitError = error
    }
    expect(limitError).toMatchObject({ code: 'ATLAS_QUEUE_LIMIT_REACHED' })
    expect((limitError as { fix?: string }).fix).toContain('/api/queue/<itemId>/release')
    expect((limitError as { fix?: string }).fix).toContain('F-001')
    // A raised limit admits the second assignment.
    const second = assignQueuedItem({
      registryDir: registry,
      itemId: 'F-002',
      agentId: 'agent-b',
      ...paths,
      concurrencyLimit: 2,
    })
    expect(second.entry.state).toBe('assigned')
    // Release returns the item to waiting and it can be assigned again.
    const released = releaseQueuedItem({ registryDir: registry, itemId: 'F-001', by: 'owner' })
    expect(released.state).toBe('waiting')
    expect(released.assignment).toBeUndefined()
    expect(() => releaseQueuedItem({ registryDir: registry, itemId: 'F-001' })).toThrow(
      /not assigned/,
    )
    const events = readFileSync(join(registry, 'events.jsonl'), 'utf8')
    expect(events).toContain('queue.enqueued')
    expect(events).toContain('queue.assigned')
    expect(events).toContain('queue.released')
  })

  it('refuses assignment and preview inside the source checkout, creating nothing', () => {
    const registry = tempRegistry()
    writeItem(registry, { id: 'F-001', criteria: criteria() })
    enqueueItem({ registryDir: registry, itemId: 'F-001', now: () => new Date(ISO) })
    const sourcePath = join(registry, 'source')
    const before = readFileSync(join(registry, QUEUE_FILE), 'utf8')
    for (const targetPath of [
      sourcePath,
      join(sourcePath, 'src'),
      join(sourcePath, '..', 'source', 'deep'),
    ]) {
      expect(() =>
        assignQueuedItem({
          registryDir: registry,
          itemId: 'F-001',
          agentId: 'agent-a',
          sourcePath,
          targetPath,
        }),
      ).toThrow(/source checkout/)
      expect(() =>
        previewHandOff({
          registryDir: registry,
          itemId: 'F-001',
          agentId: 'agent-a',
          sourcePath,
          targetPath,
        }),
      ).toThrow(/source checkout/)
    }
    expect(readFileSync(join(registry, QUEUE_FILE), 'utf8')).toBe(before)
  })

  it('previews exactly the hand-off assignment would give, writing no file and no event', () => {
    const registry = tempRegistry()
    writeItem(registry, { id: 'F-001', criteria: criteria() })
    const enqueued = enqueueItem({
      registryDir: registry,
      itemId: 'F-001',
      now: () => new Date(ISO),
    })
    const before = readFileSync(join(registry, QUEUE_FILE), 'utf8')
    const eventsBefore = existsSync(join(registry, 'events.jsonl'))
      ? readFileSync(join(registry, 'events.jsonl'), 'utf8')
      : null
    const handOff = previewHandOff({
      registryDir: registry,
      itemId: 'F-001',
      agentId: 'agent-a',
      sourcePath: join(registry, 'source'),
      targetPath: join(registry, 'target'),
    })
    expect(handOff.agentId).toBe('agent-a')
    expect(handOff.targetPath).toBe(join(registry, 'target'))
    expect(handOff.jobSheet).toEqual(enqueued.jobSheet)
    expect(readFileSync(join(registry, QUEUE_FILE), 'utf8')).toBe(before)
    expect(
      existsSync(join(registry, 'events.jsonl'))
        ? readFileSync(join(registry, 'events.jsonl'), 'utf8')
        : null,
    ).toBe(eventsBefore)
    // The view still shows the item waiting.
    expect(queueView(registry).entries[0]).toMatchObject({
      itemId: 'F-001',
      state: 'waiting',
      ready: true,
    })
  })

  it('refuses assignment while a dependency is not done, naming the blocker kind', () => {
    const registry = tempRegistry()
    writeItem(registry, { id: 'F-001', criteria: criteria() })
    writeItem(registry, { id: 'F-002', criteria: criteria(), dependsOn: ['F-001'] })
    enqueueItem({ registryDir: registry, itemId: 'F-002', now: () => new Date(ISO) })
    expect(() =>
      assignQueuedItem({
        registryDir: registry,
        itemId: 'F-002',
        agentId: 'agent-a',
        sourcePath: join(registry, 'source'),
        targetPath: join(registry, 'target'),
      }),
    ).toThrow(/F-001/)
    const view = queueView(registry)
    expect(view.entries[0]?.ready).toBe(false)
    expect(view.entries[0]?.blockers[0]).toMatchObject({
      kind: 'dependency',
      dependencyId: 'F-001',
    })
  })

  it('removes a waiting item but refuses to remove an assigned one', () => {
    const registry = tempRegistry()
    writeItem(registry, { id: 'F-001', criteria: criteria() })
    enqueueItem({ registryDir: registry, itemId: 'F-001', now: () => new Date(ISO) })
    assignQueuedItem({
      registryDir: registry,
      itemId: 'F-001',
      agentId: 'agent-a',
      sourcePath: join(registry, 'source'),
      targetPath: join(registry, 'target'),
    })
    expect(() => removeQueuedItem({ registryDir: registry, itemId: 'F-001' })).toThrow(/assigned/)
    releaseQueuedItem({ registryDir: registry, itemId: 'F-001' })
    removeQueuedItem({ registryDir: registry, itemId: 'F-001' })
    expect(loadQueueRecord(registry).entries).toEqual([])
    expect(() => removeQueuedItem({ registryDir: registry, itemId: 'F-001' })).toThrow(/not queued/)
  })

  it('refuses a corrupt queue file by name', () => {
    const registry = tempRegistry()
    writeFileSync(join(registry, QUEUE_FILE), '{broken')
    expect(() => loadQueueRecord(registry)).toThrow(/queue\.json/)
  })
})

describe('launch concurrency rule table (ticket #206)', () => {
  const paths = (registry: string) => ({
    sourcePath: join(registry, 'source'),
    targetPath: join(registry, 'target'),
  })

  it('records the admission limit on each assignment and admits launch within it', () => {
    const registry = tempRegistry()
    writeItem(registry, { id: 'F-001', criteria: criteria() })
    writeItem(registry, { id: 'F-002', criteria: criteria() })
    enqueueItem({ registryDir: registry, itemId: 'F-001', now: () => new Date(ISO) })
    enqueueItem({ registryDir: registry, itemId: 'F-002', now: () => new Date(ISO) })

    const first = assignQueuedItem({
      registryDir: registry,
      itemId: 'F-001',
      agentId: 'agent-a',
      ...paths(registry),
    })
    expect(first.entry.assignment?.concurrencyLimit).toBe(DEFAULT_CONCURRENCY_LIMIT)
    expect(() =>
      assertLaunchWithinConcurrencyLimit(loadQueueRecord(registry), 'F-001'),
    ).not.toThrow()

    // A released item can be reassigned under a raised limit; the second
    // active assignment records the same limit, and both stay launchable.
    releaseQueuedItem({ registryDir: registry, itemId: 'F-001' })
    assignQueuedItem({
      registryDir: registry,
      itemId: 'F-001',
      agentId: 'agent-a',
      ...paths(registry),
      concurrencyLimit: 2,
    })
    const second = assignQueuedItem({
      registryDir: registry,
      itemId: 'F-002',
      agentId: 'agent-b',
      ...paths(registry),
      concurrencyLimit: 2,
    })
    expect(second.entry.assignment?.concurrencyLimit).toBe(2)
    const record = loadQueueRecord(registry)
    expect(() => assertLaunchWithinConcurrencyLimit(record, 'F-001')).not.toThrow()
    expect(() => assertLaunchWithinConcurrencyLimit(record, 'F-002')).not.toThrow()
  })

  it('refuses launch naming the limit and holders when active assignments exceed it, writing nothing', () => {
    const registry = tempRegistry()
    writeItem(registry, { id: 'F-001', criteria: criteria() })
    writeItem(registry, { id: 'F-002', criteria: criteria() })
    enqueueItem({ registryDir: registry, itemId: 'F-001', now: () => new Date(ISO) })
    enqueueItem({ registryDir: registry, itemId: 'F-002', now: () => new Date(ISO) })
    assignQueuedItem({
      registryDir: registry,
      itemId: 'F-001',
      agentId: 'agent-a',
      ...paths(registry),
      concurrencyLimit: 2,
    })
    assignQueuedItem({
      registryDir: registry,
      itemId: 'F-002',
      agentId: 'agent-b',
      ...paths(registry),
      concurrencyLimit: 2,
    })
    const record = loadQueueRecord(registry)
    // Simulate a legacy or directly written queue where both assignments
    // carry the default limit of 1 (no recorded raised limit).
    const overLimit = {
      ...record,
      entries: record.entries.map((entry) =>
        entry.assignment === undefined
          ? entry
          : {
              ...entry,
              assignment: {
                agentId: entry.assignment.agentId,
                assignedAt: entry.assignment.assignedAt,
                targetPath: entry.assignment.targetPath,
                sourcePath: entry.assignment.sourcePath,
                concurrencyLimit: 1,
              },
            },
      ),
    }
    const before = readFileSync(join(registry, QUEUE_FILE), 'utf8')
    let refusal: unknown
    try {
      assertLaunchWithinConcurrencyLimit(overLimit, 'F-001')
    } catch (error) {
      refusal = error
    }
    expect(refusal).toMatchObject({ code: 'ATLAS_QUEUE_LIMIT_REACHED' })
    expect((refusal as Error).message).toContain('limit 1')
    expect((refusal as Error).message).toContain('F-001 to agent-a')
    expect((refusal as Error).message).toContain('F-002 to agent-b')
    expect((refusal as { why?: string }).why).toContain('at most 1')
    expect((refusal as { fix?: string }).fix).toContain('/api/queue/<itemId>/release')
    expect((refusal as { preserved?: string }).preserved).toContain('no worktree was created')
    // The pure rule reads only; the stored queue is unchanged.
    expect(readFileSync(join(registry, QUEUE_FILE), 'utf8')).toBe(before)
  })
})

describe('execution target containment through links', () => {
  it('refuses a nonexistent tail under a junction into the source', () => {
    const root = mkdtempSync(join(tmpdir(), 'atlas-queue-link-'))
    dirs.push(root)
    const source = join(root, 'source')
    const link = join(root, 'link')
    mkdirSync(source, { recursive: true })
    let linked = true
    try {
      symlinkSync(source, link, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      linked = false
    }
    if (!linked) return
    const target = join(link, 'new-work', 'sheet.md')
    expect(existsSync(target)).toBe(false)
    expect(() => assertExecutionTargetAllowed(target, source)).toThrow(
      /inside the source|source checkout/,
    )
    expect(existsSync(join(source, 'new-work'))).toBe(false)
  })
})
