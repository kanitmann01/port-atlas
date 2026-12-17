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
  scopePlanContentOf,
  scopePlanMaterialFingerprint,
  scopePlanRevisionDigest,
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

function revisionDigest(store: ScopePlanStore, index = 0): string {
  const revision = store.revisions[index]
  if (revision === undefined) throw new Error('missing revision')
  return scopePlanRevisionDigest({
    ...scopePlanContentOf(revision),
    revision: revision.revision,
    createdAt: revision.createdAt,
    request: revision.request,
    amendment: revision.amendment,
    provenance: revision.provenance,
  })
}

function writeStore(storePath: string, store: ScopePlanStore): void {
  writeFileSync(storePath, `${JSON.stringify(store, null, 2)}\n`)
}

function expectTampered(registryDir: string): void {
  expect(() => scopePlanDetail(registryDir, PLAN_ID)).toThrowError(AtlasError)
  try {
    scopePlanDetail(registryDir, PLAN_ID)
  } catch (error) {
    expect((error as AtlasError).code).toBe(ATLAS_CODES.scopePlanTampered)
  }
  expect(loadPortItems(registryDir)).toHaveLength(0)
}

function tamperErrors(): Array<{ name: string; mutate: (store: ScopePlanStore) => void }> {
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
        const first = store.revisions[0]?.units[0]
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
        revision.contentDigest = revisionDigest(store, 0)
      },
    },
    {
      name: 'tampered provenance author',
      mutate: (store) => {
        const author = store.revisions[0]?.provenance.author
        if (author !== undefined) author.identityId = 'forged-author'
      },
    },
    {
      name: 'tampered request',
      mutate: (store) => {
        const request = store.revisions[0]?.request
        if (request !== undefined) request.title = 'forged title'
      },
    },
    {
      name: 'tampered amendment classification',
      mutate: (store) => {
        const amendment = store.revisions[0]?.amendment
        if (amendment !== undefined) amendment.classification = 'material'
      },
    },
    {
      name: 'tampered createdAt',
      mutate: (store) => {
        const revision = store.revisions[0]
        if (revision !== undefined) revision.createdAt = '2030-01-01T00:00:00.000Z'
      },
    },
    {
      name: 'approval linked to a wrong material digest',
      mutate: (store) => {
        const approval = store.approvals[0]
        if (approval !== undefined) approval.materialFingerprint = 'f'.repeat(64)
      },
    },
    {
      name: 'approval linked to a wrong content digest',
      mutate: (store) => {
        const approval = store.approvals[0]
        if (approval !== undefined) approval.contentDigest = 'f'.repeat(64)
      },
    },
  ]
}

describe('scope plan stored revision integrity (ticket 213)', () => {
  it('loads valid historical revisions and details after integrity verification', () => {
    const { registryDir } = prepareApproved()
    const store = loadScopePlanStore(registryDir)
    expect(store.revisions).toHaveLength(1)
    expect(store.approvals).toHaveLength(1)
    expect(store.revisions[0]?.executionOrder).toEqual([MONEY_UNIT, SERVICE_UNIT])
    expect(store.revisions[0]?.contentDigest).toBe(revisionDigest(store, 0))
    expect(scopePlanDetail(registryDir, PLAN_ID).status.approvalState).toBe('valid')
  })

  it.each(tamperErrors())('refuses a tampered plan: $name, writing nothing', ({ mutate }) => {
    const { registryDir, storePath } = prepareApproved()
    const baseline = loadScopePlanStore(registryDir)
    const tampered = structuredClone(baseline)
    mutate(tampered)
    writeStore(storePath, tampered)
    const tamperedBytes = readFileSync(storePath, 'utf8')

    expectTampered(registryDir)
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

  it('binds approvals and creations to exact revision identity and content digest', () => {
    const registryDir = tempRegistry()
    seedRecord(registryDir)
    const rev1 = amendScopePlan({
      ...context(registryDir),
      identity: 'owner',
      capabilityId: 'cap:agent-desk:integrity',
    })
    const rev2 = amendScopePlan({
      ...context(registryDir),
      identity: 'owner',
      planId: rev1.planId,
      title: 'Renamed non-material title',
      nonMaterial: true,
    })
    expect(rev2.revision).toBe(2)
    expect(rev2.materialFingerprint).toBe(rev1.materialFingerprint)
    expect(rev2.contentDigest).not.toBe(rev1.contentDigest)
    expect(rev2.contentDigest).toBe(revisionDigest(loadScopePlanStore(registryDir), 1))
    approveScopePlan({
      registryDir,
      planId: rev1.planId,
      revision: 2,
      identity: 'owner',
    })
    const created = createScopePlan({
      ...context(registryDir),
      planId: rev1.planId,
      revision: 2,
      identity: 'owner',
    })
    expect(created.creation.revision).toBe(2)
    expect(created.creation.approvedRevision).toBe(2)
    expect(created.creation.contentDigest).toBe(rev2.contentDigest)
    const storePath = scopePlansPath(registryDir)
    const baseline = loadScopePlanStore(registryDir)
    expect(baseline.approvals[0]?.contentDigest).toBe(rev2.contentDigest)

    const cases: Array<{ name: string; mutate: (store: ScopePlanStore) => void }> = [
      {
        name: 'creation revision swapped to 1',
        mutate: (store) => {
          const creation = store.creations[0]
          if (creation !== undefined) creation.revision = 1
        },
      },
      {
        name: 'creation approvedRevision swapped to 1',
        mutate: (store) => {
          const creation = store.creations[0]
          if (creation !== undefined) creation.approvedRevision = 1
        },
      },
      {
        name: 'creation revision and approvedRevision swapped to 1',
        mutate: (store) => {
          const creation = store.creations[0]
          if (creation !== undefined) {
            creation.revision = 1
            creation.approvedRevision = 2
          }
        },
      },
      {
        name: 'approval revision swapped to 1',
        mutate: (store) => {
          const approval = store.approvals[0]
          if (approval !== undefined) approval.revision = 1
        },
      },
      {
        name: 'approval contentDigest swapped to revision 1 digest',
        mutate: (store) => {
          const approval = store.approvals[0]
          const first = store.revisions[0]
          if (approval !== undefined && first !== undefined) {
            approval.contentDigest = first.contentDigest
          }
        },
      },
      {
        name: 'approval revision and digest both swapped to revision 1',
        mutate: (store) => {
          const approval = store.approvals[0]
          const first = store.revisions[0]
          if (approval !== undefined && first !== undefined) {
            approval.revision = 1
            approval.contentDigest = first.contentDigest
          }
        },
      },
    ]
    for (const testCase of cases) {
      const tampered = structuredClone(baseline)
      testCase.mutate(tampered)
      writeStore(storePath, tampered)
      expect(() => scopePlanDetail(registryDir, rev1.planId), testCase.name).toThrowError(
        AtlasError,
      )
      try {
        scopePlanDetail(registryDir, rev1.planId)
      } catch (error) {
        expect((error as AtlasError).code, testCase.name).toBe(ATLAS_CODES.scopePlanTampered)
      }
    }
  })

  it('refuses validation-only markers as tampered or not valid production approval', () => {
    const { registryDir, storePath } = prepareApproved()
    const baseline = loadScopePlanStore(registryDir)

    const mismatched = structuredClone(baseline)
    const mismatchedApproval = mismatched.approvals[0]
    if (mismatchedApproval !== undefined) mismatchedApproval.validationOnly = true
    writeStore(storePath, mismatched)
    expectTampered(registryDir)

    const validationOnly = structuredClone(baseline)
    const approval = validationOnly.approvals[0]
    if (approval !== undefined) {
      approval.validationOnly = true
      approval.gateRecord.validationOnly = true
      approval.gateRecord.workspaceClassification = 'validation'
    }
    writeStore(storePath, validationOnly)
    const detail = scopePlanDetail(registryDir, PLAN_ID)
    expect(detail.status.approvalState).not.toBe('valid')
    expect(detail.status.approvalState).toBe('stale')
    expect(
      detail.status.blockers.some((blocker) =>
        blocker.includes('not a valid production owner approval'),
      ),
    ).toBe(true)
    expect(() =>
      createScopePlan({
        ...context(registryDir),
        planId: PLAN_ID,
        revision: 1,
        identity: 'owner',
      }),
    ).toThrowError(AtlasError)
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
    writeStore(storePath, tampered)
    expect(() => scopePlanDetail(registryDir, PLAN_ID)).toThrowError(AtlasError)
    try {
      scopePlanDetail(registryDir, PLAN_ID)
    } catch (error) {
      expect((error as AtlasError).code).toBe(ATLAS_CODES.scopePlanTampered)
    }
  })

  it('refuses duplicate approval revision links as tampered, not a schema-wide failure', () => {
    const registryDir = tempRegistry()
    seedRecord(registryDir)
    const rev1 = amendScopePlan({
      ...context(registryDir),
      identity: 'owner',
      capabilityId: 'cap:agent-desk:integrity',
    })
    approveScopePlan({ registryDir, planId: rev1.planId, revision: 1, identity: 'owner' })
    amendScopePlan({
      ...context(registryDir),
      identity: 'owner',
      planId: rev1.planId,
      title: 'Renamed',
      nonMaterial: true,
    })
    approveScopePlan({ registryDir, planId: rev1.planId, revision: 2, identity: 'owner' })
    const storePath = scopePlansPath(registryDir)
    const tampered = structuredClone(loadScopePlanStore(registryDir))
    const secondApproval = tampered.approvals.find((approval) => approval.revision === 2)
    if (secondApproval === undefined) throw new Error('second approval missing')
    secondApproval.revision = 1
    writeStore(storePath, tampered)
    try {
      scopePlanDetail(registryDir, rev1.planId)
    } catch (error) {
      expect((error as AtlasError).code).toBe(ATLAS_CODES.scopePlanTampered)
      return
    }
    throw new Error('expected tampered refusal')
  })
})
