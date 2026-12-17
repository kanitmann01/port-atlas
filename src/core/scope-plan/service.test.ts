import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DiscoveryUnit } from '../../shared/discovery.ts'
import { discoveryRecordSchema } from '../../shared/discovery.ts'
import type { Json } from '../../shared/json.ts'
import { saveDiscoveryRecords } from '../discovery/store.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { loadPortItems, savePortItem } from '../registry/items.ts'
import { writeJsonAtomic } from '../registry/write.ts'
import { amendScopePlan, approveScopePlan, createScopePlan, scopePlanDetail } from './service.ts'
import { loadScopePlanStore, scopePlansPath } from './store.ts'

const dirs: string[] = []

function tempRegistry(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-scope-service-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

const MONEY_UNIT = 'unit:agent-desk:file:src/shared/money.ts'
const SERVICE_UNIT = 'unit:agent-desk:file:src/expenses/service.ts'
const PLAN_ID = 'plan:agent-desk:service'

function unit(id: string, file: string, dependsOn: string[] = []): DiscoveryUnit {
  return {
    id,
    tier: 'tier0',
    role: 'service',
    title: file.split('/').pop() ?? file,
    file,
    symbols: ['run'],
    structuralAnchor: 'service',
    provenance: {
      methods: ['structural'],
      evidence: [{ kind: 'module', file, line: 1, pointer: `${file}:1` }],
    },
    confidence: 0.8,
    uncertainty: [],
    dependsOn,
    unresolvedDependencies: [],
    contradictions: [],
  }
}

function seedRecord(registryDir: string): void {
  const record = discoveryRecordSchema.parse({
    schemaVersion: 1,
    runId: 'discovery-service',
    method: 'structural',
    sourceRepo: 'agent-desk',
    sourceCommit: 'aaaaaaa',
    inputDigest: 'd'.repeat(64),
    generatedAt: '2026-12-16T00:00:00.000Z',
    builderVersion: 1,
    tierOutcomes: [
      { tier: 'tier0', outcome: 'discovered', evidence: [] },
      { tier: 'tier1', outcome: 'discovered', evidence: [] },
    ],
    capabilities: [
      {
        id: 'cap:agent-desk:service',
        sourceRepo: 'agent-desk',
        name: 'Service',
        description: 'Service fixture',
        structuralKeys: ['service'],
        entryPoints: [],
        provenance: {
          methods: ['structural'],
          structuralKeys: ['service'],
          evidence: [
            {
              kind: 'module',
              file: 'src/expenses/service.ts',
              line: 1,
              pointer: 'src/expenses/service.ts:1',
            },
          ],
        },
        confidence: 0.8,
        uncertainty: [],
        unresolvedDependencies: [],
        contradictions: [],
        units: [
          unit(SERVICE_UNIT, 'src/expenses/service.ts', [MONEY_UNIT]),
          unit(MONEY_UNIT, 'src/shared/money.ts'),
        ],
        exclusions: [],
      },
    ],
    supportUnits: [],
    unassignedFiles: [],
    contradictions: [],
    extractionGaps: [],
  })
  saveDiscoveryRecords(registryDir, [record])
}

function context(registryDir: string) {
  return {
    registryDir,
    sourceRepo: 'agent-desk',
    targetRepo: 'nexuus-bot',
    pinnedSourceCommit: 'aaaaaaa',
    targetBaseline: 'bbbbbbb',
    existingItems: loadPortItems(registryDir),
    targetFiles: [],
  }
}

function prepareApproved(): string {
  const registryDir = tempRegistry()
  seedRecord(registryDir)
  savePortItem(registryDir, {
    schemaVersion: 1,
    id: 'F-010',
    title: 'Existing item',
    area: 'Shared',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/src/shared/other.ts'],
    links: [],
    tickets: [],
  })
  writeFileSync(join(registryDir, 'queue.json'), '{"schemaVersion":1,"entries":[]}\n')
  const revision = amendScopePlan({
    ...context(registryDir),
    identity: 'owner',
    capabilityId: 'cap:agent-desk:service',
  })
  approveScopePlan({
    registryDir,
    planId: revision.planId,
    revision: 1,
    identity: 'owner',
  })
  return registryDir
}

describe('scope plan creation failure injection and busy lock (ticket 213 follow-up)', () => {
  it('rolls back item writes and leaves store, queue and events unchanged on mid-creation failure', () => {
    const registryDir = prepareApproved()
    const storePath = scopePlansPath(registryDir)
    const queuePath = join(registryDir, 'queue.json')
    const eventsPath = join(registryDir, 'events.jsonl')
    const storeBefore = readFileSync(storePath, 'utf8')
    const queueBefore = readFileSync(queuePath, 'utf8')
    const eventsBefore = readFileSync(eventsPath, 'utf8')

    let writes = 0
    let failure: unknown
    try {
      createScopePlan({
        ...context(registryDir),
        planId: PLAN_ID,
        revision: 1,
        identity: 'owner',
        atomicWriteHooks: {
          write: (path: string, value: Json) => {
            writes += 1
            if (writes === 2) throw new Error('injected mid-creation write failure')
            writeJsonAtomic(path, value)
          },
        },
      })
    } catch (error) {
      failure = error
    }
    expect(writes).toBe(2)
    expect(failure).toBeInstanceOf(AtlasError)
    expect((failure as AtlasError).message).toContain('rolled back')
    expect((failure as AtlasError).preserved).toContain('rolled back')
    expect(loadPortItems(registryDir).map((item) => item.id)).toEqual(['F-010'])
    expect(existsSync(join(registryDir, 'items', 'F-011.json'))).toBe(false)
    expect(existsSync(join(registryDir, 'items', 'F-012.json'))).toBe(false)
    expect(readFileSync(storePath, 'utf8')).toBe(storeBefore)
    expect(readFileSync(queuePath, 'utf8')).toBe(queueBefore)
    expect(readFileSync(eventsPath, 'utf8')).toBe(eventsBefore)
    expect(loadScopePlanStore(registryDir).creations).toHaveLength(0)
    expect(existsSync(join(registryDir, 'scope-plans.lock'))).toBe(false)

    // The lock and numbering are clean: a retry creates the same next ids.
    const created = createScopePlan({
      ...context(registryDir),
      planId: PLAN_ID,
      revision: 1,
      identity: 'owner',
    })
    expect(created.creation.createdItemIds).toEqual(['F-011', 'F-012'])
    expect(loadPortItems(registryDir).map((item) => item.id)).toEqual(['F-010', 'F-011', 'F-012'])
    expect(existsSync(join(registryDir, 'scope-plans.lock'))).toBe(false)
  })

  it('refuses creation with a coded busy error while another write holds the lock', () => {
    const registryDir = prepareApproved()
    const storePath = scopePlansPath(registryDir)
    const storeBefore = readFileSync(storePath, 'utf8')
    const lockPath = join(registryDir, 'scope-plans.lock')
    writeFileSync(lockPath, 'other-process\n')
    try {
      createScopePlan({
        ...context(registryDir),
        planId: PLAN_ID,
        revision: 1,
        identity: 'owner',
      })
    } catch (error) {
      expect(error).toBeInstanceOf(AtlasError)
      expect((error as AtlasError).code).toBe(ATLAS_CODES.scopePlanBusy)
    }
    expect(loadPortItems(registryDir).map((item) => item.id)).toEqual(['F-010'])
    expect(readFileSync(storePath, 'utf8')).toBe(storeBefore)
    expect(existsSync(lockPath)).toBe(true)
    rmSync(lockPath, { force: true })
    const created = createScopePlan({
      ...context(registryDir),
      planId: PLAN_ID,
      revision: 1,
      identity: 'owner',
    })
    expect(created.creation.createdItemIds).toEqual(['F-011', 'F-012'])
  })

  it('requires owner approval of the exact revision and content digest after a non-material amendment', () => {
    const registryDir = prepareApproved()
    const rev2 = amendScopePlan({
      ...context(registryDir),
      identity: 'owner',
      planId: PLAN_ID,
      title: 'Renamed title',
      nonMaterial: true,
    })
    expect(rev2.revision).toBe(2)
    expect(rev2.amendment.classification).toBe('non-material')
    const first = loadScopePlanStore(registryDir).revisions[0]
    expect(first?.materialFingerprint).toBe(rev2.materialFingerprint)
    expect(first?.contentDigest).not.toBe(rev2.contentDigest)
    try {
      createScopePlan({
        ...context(registryDir),
        planId: PLAN_ID,
        revision: 2,
        identity: 'owner',
      })
    } catch (error) {
      expect(error).toBeInstanceOf(AtlasError)
      expect((error as AtlasError).code).toBe(ATLAS_CODES.scopePlanApprovalRequired)
    }
    const detail = scopePlanDetail(registryDir, PLAN_ID)
    expect(detail.status.approvalState).toBe('stale')
    expect(
      detail.status.blockers.some((blocker) =>
        blocker.includes('Approval covers a different revision'),
      ),
    ).toBe(true)
    expect(loadPortItems(registryDir).map((item) => item.id)).toEqual(['F-010'])

    approveScopePlan({
      registryDir,
      planId: PLAN_ID,
      revision: 2,
      identity: 'owner',
    })
    const created = createScopePlan({
      ...context(registryDir),
      planId: PLAN_ID,
      revision: 2,
      identity: 'owner',
    })
    expect(created.creation.revision).toBe(2)
    expect(created.creation.approvedRevision).toBe(2)
    expect(created.creation.contentDigest).toBe(rev2.contentDigest)
  })
})
