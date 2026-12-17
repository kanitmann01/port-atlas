import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Edge, Node, PortItem, ProofRecord } from '../../shared/contracts.ts'
import { discoveryRecordSchema } from '../../shared/discovery.ts'
import type { DiscoveredFeature } from '../../shared/proposal.ts'
import { verifiedProofFixture } from '../../testing/acceptance-fixture.ts'
import { disposeAbsorbedItem, recordAbsorption } from '../absorption/store.ts'
import { absorptionOptionsForRegistry } from '../board/registry-blockers.ts'
import { buildWorkView } from '../board/view.ts'
import { saveDiscoveryRecords } from '../discovery/store.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { proofDigest } from '../proof/digest.ts'
import { queueBlockers } from '../queue/ordering.ts'
import { deriveMigrationUnit } from '../registry/derive-units.ts'
import { featureCoverage } from '../registry/features.ts'
import { findPortItem, loadPortItems, savePortItem } from '../registry/items.ts'
import { amendScopePlan, approveScopePlan, createScopePlan } from '../scope-plan/service.ts'
import { isSkippedByEngineRules } from '../status/engine.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function criteria(ids: readonly string[]) {
  return {
    revision: 1,
    entries: ids.map((id) => ({
      id,
      tier: 'tier2' as const,
      currentBehaviour: `old ${id}`,
      expectedBehaviour: `new ${id}`,
      evidence: ['agent-desk:File/src/ask.ts'],
    })),
    advisorNotes: [],
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

const SOURCE_FILE_NODE = 'agent-desk:File/src/ask.ts'
const SEND_NODE = 'agent-desk:Symbol/send'
const UNIT_KEY = 'file:agent-desk:src/ask.ts'

function baseItem(id: string, ids: readonly string[]): PortItem {
  return {
    schemaVersion: 1,
    id,
    title: `Item ${id}`,
    area: 'Ask',
    parity: 'partial',
    sourceNodeIds: [SOURCE_FILE_NODE, SEND_NODE],
    links: [],
    tickets: [],
    criteria: criteria(ids),
  }
}

interface DisposedRegistry {
  registry: string
  absorbed: PortItem
  absorbing: PortItem
  suiteFile: string
}

function setupDisposed(
  options: { unitKey?: boolean; dependsOn?: string[] } = {},
): DisposedRegistry {
  const root = mkdtempSync(join(tmpdir(), 'atlas-absorption-invalidation-'))
  dirs.push(root)
  const registry = join(root, 'registry')
  mkdirSync(join(registry, 'items'), { recursive: true })
  writeFileSync(join(registry, 'queue.json'), '{"schemaVersion":1,"entries":[]}\n')

  const absorbingBase: PortItem = {
    ...baseItem('F-017', ['A-1', 'A-2']),
    sourceNodeIds: ['agent-desk:File/src/absorb.ts'],
  }
  const baseProof: ProofRecord = {
    behaviourChecks: [
      { kind: 'unit', name: 'absorb check', result: 'passed', evidence: 'pr-absorb output' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
  }
  const proof = verifiedProofFixture(registry, absorbingBase, baseProof, {
    criteriaRevision: 1,
    criteria: ['A-1', 'A-2'],
  })
  const absorbing = savePortItem(registry, { ...absorbingBase, proof })
  const absorbedBase: PortItem = {
    ...baseItem('F-015', ['C-1', 'C-2']),
    ...(options.unitKey === true ? { unitKey: UNIT_KEY } : {}),
    ...(options.dependsOn === undefined ? {} : { dependsOn: options.dependsOn }),
  }
  savePortItem(registry, absorbedBase)
  const implementation = proof.authoritativeValidation?.implementationRevision
  if (implementation === undefined) throw new Error('fixture proof has no authoritative binding')
  recordAbsorption({
    registryDir: registry,
    itemId: 'F-015',
    absorbingItemId: 'F-017',
    targetRevision: {
      portingRunId: implementation.portingRunId,
      branch: implementation.branch,
      baseCommit: implementation.baseCommit,
      headCommit: implementation.headCommit,
      treeHash: implementation.treeHash,
    },
    proofDigest: proofDigest(proof),
    criteria: [
      {
        criterionId: 'C-1',
        coveredBy: [
          { criterionId: 'A-1', checkNames: ['absorb check'], evidence: ['pr-absorb output'] },
        ],
      },
      {
        criterionId: 'C-2',
        coveredBy: [
          { criterionId: 'A-2', checkNames: ['absorb check'], evidence: ['pr-absorb output'] },
        ],
      },
    ],
    decisionRef: 'shared:Decision/adr-a',
    by: 'owner',
    now: () => new Date(ISO),
  })
  disposeAbsorbedItem({
    registryDir: registry,
    itemId: 'F-015',
    decisionRef: 'shared:Decision/adr-d',
    by: 'owner',
    now: () => new Date(ISO),
  })
  return {
    registry,
    absorbed: findPortItem(registry, 'F-015') as PortItem,
    absorbing,
    suiteFile: join(registry, 'acceptance', 'suites', 'SUITE-1', 'v1', 'files', 'case.cjs'),
  }
}

function invalidate(registry: string, absorbing: PortItem, mode: string): void {
  if (mode === 'suite-tamper') {
    writeFileSync(
      join(registry, 'acceptance', 'suites', 'SUITE-1', 'v1', 'files', 'case.cjs'),
      'process.exit(1)\n',
    )
    return
  }
  if (mode === 'journal-removed') {
    rmSync(join(registry, 'proof-qualifications.json'), { force: true })
    return
  }
  if (mode === 'proof-changed') {
    const current = findPortItem(registry, absorbing.id) as PortItem
    const proof = current.proof as ProofRecord
    const implementation = proof.authoritativeValidation?.implementationRevision
    if (implementation === undefined) throw new Error('no binding')
    savePortItem(registry, {
      ...current,
      proof: {
        ...proof,
        authoritativeValidation: {
          ...proof.authoritativeValidation!,
          implementationRevision: {
            ...implementation,
            headCommit: 'changed-head',
            treeHash: 'f'.repeat(64),
          },
        },
      },
    })
    return
  }
  throw new Error(`unknown invalidation ${mode}`)
}

const NODES: Node[] = [
  {
    id: SOURCE_FILE_NODE,
    repo: 'agent-desk',
    kind: 'File',
    label: 'ask.ts',
    file: 'src/ask.ts',
    line: 1,
    props: {},
    provenance: 'parsed',
    extractor: 'fixture',
  },
  {
    id: SEND_NODE,
    repo: 'agent-desk',
    kind: 'Symbol',
    label: 'send',
    file: 'src/ask.ts',
    line: 10,
    props: {},
    provenance: 'parsed',
    extractor: 'fixture',
  },
]
const EDGES: Edge[] = [
  {
    id: `e-${SOURCE_FILE_NODE}-${SEND_NODE}`,
    source: SOURCE_FILE_NODE,
    target: SEND_NODE,
    relation: 'contains',
    props: {},
    provenance: 'parsed',
  },
]

const FEATURE: DiscoveredFeature = {
  id: 'DF-001',
  signature: 'tier2|DF-001|agent-desk:Symbol/send',
  tier: 'tier2',
  title: 'Ask send feature',
  area: 'ask',
  sourceNodeIds: [SEND_NODE],
  evidence: ['agent-desk:src/ask.ts:10'],
  confidence: 0.5,
  proposalKey: 'run-x/P-001',
  acceptedAt: ISO,
  acceptedBy: 'owner',
}

function seedScopePlanRecord(registry: string): void {
  const record = discoveryRecordSchema.parse({
    schemaVersion: 1,
    runId: 'discovery-ask',
    method: 'structural',
    sourceRepo: 'agent-desk',
    sourceCommit: 'aaaaaaa',
    inputDigest: 'a'.repeat(64),
    generatedAt: '2026-12-16T00:00:00.000Z',
    builderVersion: 1,
    tierOutcomes: [
      { tier: 'tier0', outcome: 'discovered', evidence: [] },
      { tier: 'tier1', outcome: 'discovered', evidence: [] },
    ],
    capabilities: [
      {
        id: 'cap:agent-desk:ask',
        sourceRepo: 'agent-desk',
        name: 'Ask',
        description: 'Ask capability',
        structuralKeys: ['ask'],
        entryPoints: [],
        provenance: {
          methods: ['structural'],
          structuralKeys: ['ask'],
          evidence: [{ kind: 'module', file: 'src/ask.ts', line: 1, pointer: 'src/ask.ts:1' }],
        },
        confidence: 0.8,
        uncertainty: [],
        unresolvedDependencies: [],
        contradictions: [],
        units: [
          {
            id: 'unit:agent-desk:file:src/ask.ts',
            tier: 'tier0',
            role: 'service',
            title: 'ask.ts',
            file: 'src/ask.ts',
            symbols: ['send'],
            structuralAnchor: 'ask',
            provenance: {
              methods: ['structural'],
              evidence: [{ kind: 'module', file: 'src/ask.ts', line: 1, pointer: 'src/ask.ts:1' }],
            },
            confidence: 0.8,
            uncertainty: [],
            dependsOn: [],
            unresolvedDependencies: [],
            contradictions: [],
          },
        ],
        exclusions: [],
      },
    ],
    supportUnits: [],
    unassignedFiles: [],
    contradictions: [],
    extractionGaps: [],
  })
  saveDiscoveryRecords(registry, [record])
}

function scopeContext(registry: string) {
  return {
    registryDir: registry,
    sourceRepo: 'agent-desk',
    targetRepo: 'nexuus-bot',
    pinnedSourceCommit: 'aaaaaaa',
    targetBaseline: 'bbbbbbb',
    existingItems: loadPortItems(registry),
    targetFiles: [],
  }
}

function expectDeriveConflict(registry: string): void {
  try {
    deriveMigrationUnit({
      registryDir: registry,
      sourceRepo: 'agent-desk',
      nodes: NODES,
      edges: EDGES,
      selectedNodeIds: [SEND_NODE],
    })
    throw new Error('expected derive conflict')
  } catch (error) {
    expect(error).toBeInstanceOf(AtlasError)
    expect((error as AtlasError).code).toBe(ATLAS_CODES.itemDeriveConflict)
  }
}

describe('invalidated absorption is never reused as skipped on derive and coverage surfaces', () => {
  it('releases nodes and coverage only while disposal is valid, then blocks duplicate derivation and retains coverage after each invalidation', () => {
    for (const mode of ['suite-tamper', 'journal-removed', 'proof-changed'] as const) {
      const { registry } = setupDisposed()
      const validItems = loadPortItems(registry)
      const validAbsorbed = validItems.find((item) => item.id === 'F-015') as PortItem
      const validOptions = absorptionOptionsForRegistry(registry, validItems)
      expect(isSkippedByEngineRules(validAbsorbed, [], validOptions)).toBe(true)
      expect(featureCoverage([FEATURE], validItems, registry).map((entry) => entry.status)).toEqual(
        ['uncovered'],
      )
      const validDerived = deriveMigrationUnit({
        registryDir: registry,
        sourceRepo: 'agent-desk',
        nodes: NODES,
        edges: EDGES,
        selectedNodeIds: [SEND_NODE],
      })
      expect(validDerived.kind).toBe('unit')
      expect(validDerived.kind === 'unit' && validDerived.itemId).not.toBe('F-015')

      // Fresh registry for the invalidated state, so the derived valid item does not mask it.
      const invalid = setupDisposed()
      invalidate(invalid.registry, invalid.absorbing, mode)
      const items = loadPortItems(invalid.registry)
      const absorbed = findPortItem(invalid.registry, 'F-015') as PortItem
      const options = absorptionOptionsForRegistry(invalid.registry, items)
      expect(isSkippedByEngineRules(absorbed, [], options)).toBe(false)
      const view = buildWorkView(items, { schemaVersion: 1, entries: [] }, invalid.registry)
      const row = view.rows.find((entry) => entry.itemId === 'F-015')
      expect(row?.absorption?.disposed).toBe(false)
      expect(row?.column).toBe('blocked')
      expect(row?.status).not.toBe('skipped')
      expect(featureCoverage([FEATURE], items, invalid.registry)).toEqual([
        {
          featureId: 'DF-001',
          status: 'covered',
          coveredNodeIds: [SEND_NODE],
          uncoveredNodeIds: [],
        },
      ])
      expectDeriveConflict(invalid.registry)
    }
  })

  it('keeps scope plan reuse and creation consistent before and after invalidation', () => {
    const valid = setupDisposed({ unitKey: true })
    seedScopePlanRecord(valid.registry)
    const validContext = scopeContext(valid.registry)
    const validDerived = amendScopePlan({
      ...validContext,
      identity: 'owner',
      capabilityId: 'cap:agent-desk:ask',
    })
    expect(validDerived.units.some((unit) => unit.existingItemId === 'F-015')).toBe(false)
    approveScopePlan({
      registryDir: valid.registry,
      planId: validDerived.planId,
      revision: validDerived.revision,
      identity: 'owner',
    })
    const validCreation = createScopePlan({
      ...contextForCreate(valid.registry),
      planId: validDerived.planId,
      revision: validDerived.revision,
      identity: 'owner',
    })
    expect(validCreation.creation.createdItemIds).not.toContain('F-015')

    const invalid = setupDisposed({ unitKey: true })
    seedScopePlanRecord(invalid.registry)
    invalidate(invalid.registry, invalid.absorbing, 'journal-removed')
    const invalidContext = scopeContext(invalid.registry)
    const invalidDerived = amendScopePlan({
      ...invalidContext,
      identity: 'owner',
      capabilityId: 'cap:agent-desk:ask',
    })
    expect(invalidDerived.units.some((unit) => unit.existingItemId === 'F-015')).toBe(true)
    expect(invalidDerived.existingTargetFunctionality.some((entry) => entry.ref === 'F-015')).toBe(
      true,
    )
    approveScopePlan({
      registryDir: invalid.registry,
      planId: invalidDerived.planId,
      revision: invalidDerived.revision,
      identity: 'owner',
    })
    const invalidCreation = createScopePlan({
      ...contextForCreate(invalid.registry),
      planId: invalidDerived.planId,
      revision: invalidDerived.revision,
      identity: 'owner',
    })
    expect(invalidCreation.creation.createdItemIds).toEqual([])
    expect(
      loadPortItems(invalid.registry)
        .map((item) => item.id)
        .sort(),
    ).toEqual(['F-015', 'F-017'])
  })

  it('blocks queue dependencies and keeps return-card board state consistent after invalidation', () => {
    const { registry } = setupDisposed()
    const dependent: PortItem = {
      ...baseItem('F-020', ['D-1']),
      dependsOn: ['F-015'],
    }
    savePortItem(registry, dependent)
    const validItems = loadPortItems(registry)
    const byId = new Map(validItems.map((item) => [item.id, item]))
    expect(queueBlockers(byId.get('F-020') as PortItem, byId, registry)).toEqual([])

    const invalid = setupDisposed()
    savePortItem(invalid.registry, dependent)
    invalidate(invalid.registry, invalid.absorbing, 'suite-tamper')
    const invalidItems = loadPortItems(invalid.registry)
    const invalidById = new Map(invalidItems.map((item) => [item.id, item]))
    const blockers = queueBlockers(
      invalidById.get('F-020') as PortItem,
      invalidById,
      invalid.registry,
    )
    expect(blockers).toHaveLength(1)
    expect(blockers[0]?.kind).toBe('dependency')
    expect(blockers[0]?.message).toContain('dependency F-015 is not done')

    // The registry-backed board derivation used by prove and verify return cards gets
    // the same full absorption context and keeps the invalidated item blocked.
    const absorbed = findPortItem(invalid.registry, 'F-015') as PortItem
    const assessment = buildWorkView(
      invalidItems,
      { schemaVersion: 1, entries: [] },
      invalid.registry,
    ).rows.find((row) => row.itemId === 'F-015')
    expect(assessment?.status).not.toBe('skipped')
    expect(assessment?.column).toBe('blocked')
    expect(absorbed.absorbedBy?.disposition).toBeDefined()
    expect(absorbed.proof).toBeUndefined()
    expect(readFileSync(join(invalid.registry, 'items', 'F-015.json'), 'utf8')).toContain(
      'absorbedBy',
    )
  })
})

function contextForCreate(registry: string) {
  return {
    registryDir: registry,
    sourceRepo: 'agent-desk',
    targetRepo: 'nexuus-bot',
    pinnedSourceCommit: 'aaaaaaa',
    targetBaseline: 'bbbbbbb',
    existingItems: loadPortItems(registry),
    targetFiles: [],
  }
}
