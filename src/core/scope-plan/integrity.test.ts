import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DiscoveryUnit } from '../../shared/discovery.ts'
import { discoveryRecordSchema } from '../../shared/discovery.ts'
import type { ScopePlanStore } from '../../shared/scope-plan.ts'
import { saveDiscoveryRecords } from '../discovery/store.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { loadPortItems } from '../registry/items.ts'
import {
  scopePlanContentDigest,
  scopePlanContentOf,
  scopePlanMaterialFingerprint,
} from './integrity.ts'
import { amendScopePlan, approveScopePlan, createScopePlan, scopePlanDetail } from './service.ts'
import { loadScopePlanStore, scopePlansPath } from './store.ts'

const dirs: string[] = []

function tempRegistry(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-scope-integrity-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function unit(id: string, file: string, dependsOn: string[] = []): DiscoveryUnit {
  return {
    id,
    tier: 'tier0',
    role: 'service',
    title: file.split('/').pop() ?? file,
    file,
    symbols: ['run'],
    structuralAnchor: 'integrity',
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

const MONEY_UNIT = 'unit:agent-desk:file:src/shared/money.ts'
const SERVICE_UNIT = 'unit:agent-desk:file:src/expenses/service.ts'
const PLAN_ID = 'plan:agent-desk:integrity'

function seedRecord(registryDir: string): void {
  const record = discoveryRecordSchema.parse({
    schemaVersion: 1,
    runId: 'discovery-integrity',
    method: 'structural',
    sourceRepo: 'agent-desk',
    sourceCommit: 'aaaaaaa',
    inputDigest: 'c'.repeat(64),
    generatedAt: '2026-12-16T00:00:00.000Z',
    builderVersion: 1,
    tierOutcomes: [
      { tier: 'tier0', outcome: 'discovered', evidence: [] },
      { tier: 'tier1', outcome: 'discovered', evidence: [] },
    ],
    capabilities: [
      {
        id: 'cap:agent-desk:integrity',
        sourceRepo: 'agent-desk',
        name: 'Integrity',
        description: 'Integrity fixture',
        structuralKeys: ['integrity'],
        entryPoints: [],
        provenance: {
          methods: ['structural'],
          structuralKeys: ['integrity'],
          evidence: [
            {
              kind: 'route',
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
    existingItems: [],
    targetFiles: [],
  }
}

function prepareApproved(): { registryDir: string; storePath: string } {
  const registryDir = tempRegistry()
  seedRecord(registryDir)
  const revision = amendScopePlan({
    ...context(registryDir),
    identity: 'owner',
    capabilityId: 'cap:agent-desk:integrity',
  })
  approveScopePlan({
    registryDir,
    planId: revision.planId,
    revision: 1,
    identity: 'owner',
  })
  return { registryDir, storePath: scopePlansPath(registryDir) }
}

function tamperErrors(): Array<{
  name: string
  mutate: (store: ScopePlanStore) => void
}> {
  return [
    {
      name: 'reversed execution order',
      mutate: (store) => {
        store.revisions[0]?.executionOrder.reverse()
      },
    },
    {
      name: 'tampered exclusions',
      mutate: (store) => {
        const revision = store.revisions[0]
        if (revision !== undefined) {
          revision.exclusions = [
            { ref: 'tampered/file.ts', reason: 'tampered exclusion', source: 'owner' },
          ]
        }
      },
    },
    {
      name: 'tampered units',
      mutate: (store) => {
        const revision = store.revisions[0]
        const first = revision?.units[0]
        if (first !== undefined) first.file = 'tampered/file.ts'
      },
    },
    {
      name: 'tampered target baseline',
      mutate: (store) => {
        const revision = store.revisions[0]
        if (revision !== undefined) revision.derivedFrom.targetBaseline = 'tampered-commit'
      },
    },
    {
      name: 'recomputed content digest with stale material fingerprint',
      mutate: (store) => {
        const revision = store.revisions[0]
        if (revision === undefined) return
        revision.executionOrder.reverse()
        revision.contentDigest = scopePlanContentDigest(scopePlanContentOf(revision))
      },
    },
    {
      name: 'approval linked to a wrong material digest',
      mutate: (store) => {
        const approval = store.approvals[0]
        if (approval !== undefined) approval.materialFingerprint = 'f'.repeat(64)
      },
    },
  ]
}

describe('scope plan stored revision integrity (ticket 213 finding 3)', () => {
  it('loads valid historical revisions and details after integrity verification', () => {
    const { registryDir } = prepareApproved()
    const store = loadScopePlanStore(registryDir)
    expect(store.revisions).toHaveLength(1)
    expect(store.approvals).toHaveLength(1)
    expect(store.revisions[0]?.executionOrder).toEqual([MONEY_UNIT, SERVICE_UNIT])
    expect(scopePlanDetail(registryDir, PLAN_ID).status.approvalState).toBe('valid')
  })

  it.each(tamperErrors())('refuses a tampered store: $name, writing nothing', ({ mutate }) => {
    const { registryDir, storePath } = prepareApproved()
    const baseline = loadScopePlanStore(registryDir)
    const tampered = structuredClone(baseline)
    mutate(tampered)
    writeFileSync(storePath, `${JSON.stringify(tampered, null, 2)}\n`)
    const tamperedBytes = readFileSync(storePath, 'utf8')

    expect(() => loadScopePlanStore(registryDir)).toThrowError(AtlasError)
    try {
      loadScopePlanStore(registryDir)
    } catch (error) {
      expect((error as AtlasError).code).toBe(ATLAS_CODES.scopePlanTampered)
    }
    expect(() => scopePlanDetail(registryDir, PLAN_ID)).toThrowError(AtlasError)
    expect(() =>
      createScopePlan({
        ...context(registryDir),
        planId: PLAN_ID,
        revision: 1,
        identity: 'owner',
      }),
    ).toThrowError(AtlasError)
    try {
      createScopePlan({
        ...context(registryDir),
        planId: PLAN_ID,
        revision: 1,
        identity: 'owner',
      })
    } catch (error) {
      expect((error as AtlasError).code).toBe(ATLAS_CODES.scopePlanTampered)
    }
    expect(loadPortItems(registryDir)).toHaveLength(0)
    expect(readFileSync(storePath, 'utf8')).toBe(tamperedBytes)
  })

  it('refuses a tampered creation record and accepts a valid re-derived revision', () => {
    const { registryDir, storePath } = prepareApproved()
    const created = createScopePlan({
      ...context(registryDir),
      planId: PLAN_ID,
      revision: 1,
      identity: 'owner',
    })
    expect(created.creation.createdItemIds).toHaveLength(2)
    expect(loadPortItems(registryDir)).toHaveLength(2)
    const baseline = loadScopePlanStore(registryDir)
    expect(baseline.creations).toHaveLength(1)
    const revision = baseline.revisions[0]
    if (revision === undefined) throw new Error('missing revision')
    expect(revision.materialFingerprint).toBe(
      scopePlanMaterialFingerprint(scopePlanContentOf(revision)),
    )

    const tampered = structuredClone(baseline)
    const creation = tampered.creations[0]
    if (creation !== undefined) creation.materialFingerprint = 'e'.repeat(64)
    writeFileSync(storePath, `${JSON.stringify(tampered, null, 2)}\n`)
    expect(() => loadScopePlanStore(registryDir)).toThrowError(AtlasError)
  })
})
