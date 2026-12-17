import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DiscoveryUnit } from '../../shared/discovery.ts'
import { discoveryRecordSchema } from '../../shared/discovery.ts'
import { scopePlanRequestSchema } from '../../shared/scope-plan.ts'
import { saveDiscoveryRecords } from '../discovery/store.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { loadPortItems, savePortItem } from '../registry/items.ts'
import { deriveScopePlan } from './derive.ts'
import { amendScopePlan, approveScopePlan, createScopePlan, scopePlanDetail } from './service.ts'

const dirs: string[] = []

function tempRegistry(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-scope-derive-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function unit(id: string, file: string, dependsOn: string[] = [], nodeId?: string): DiscoveryUnit {
  return {
    id,
    tier: 'tier0',
    role: 'route',
    title: file.split('/').pop() ?? file,
    file,
    ...(nodeId === undefined ? {} : { nodeId }),
    symbols: ['handler'],
    structuralAnchor: 'dup',
    provenance: {
      methods: ['structural'],
      evidence: [{ kind: 'route', file, line: 1, symbol: 'handler', pointer: `${file}:1` }],
    },
    confidence: 0.8,
    uncertainty: [],
    dependsOn,
    unresolvedDependencies: [],
    contradictions: [],
  }
}

function seedDuplicateFileRecord(registryDir: string): void {
  const record = discoveryRecordSchema.parse({
    schemaVersion: 1,
    runId: 'discovery-dup',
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
        id: 'cap:agent-desk:dup',
        sourceRepo: 'agent-desk',
        name: 'Duplicate',
        description: 'Two units claiming one file',
        structuralKeys: ['dup'],
        entryPoints: [],
        provenance: {
          methods: ['structural'],
          structuralKeys: ['dup'],
          evidence: [{ kind: 'route', file: 'src/dup.ts', line: 1, pointer: 'src/dup.ts:1' }],
        },
        confidence: 0.8,
        uncertainty: [],
        unresolvedDependencies: [],
        contradictions: [],
        units: [
          unit('unit:agent-desk:file:src/dup.ts#one', 'src/dup.ts'),
          unit('unit:agent-desk:file:src/dup.ts#two', 'src/dup.ts'),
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

const REQUEST = scopePlanRequestSchema.parse({
  capabilityId: 'cap:agent-desk:dup',
  unitIds: [],
  files: [],
  includeUnitIds: [],
  exclusions: [],
  order: null,
  estimatePoints: null,
  estimateNote: null,
  title: null,
  notes: null,
})

const CONTEXT = {
  sourceRepo: 'agent-desk',
  targetRepo: 'nexuus-bot',
  pinnedSourceCommit: 'aaaaaaa',
  targetBaseline: null,
  existingItems: [],
  targetFiles: [],
}

describe('scope plan derivation conflicts (ticket #213)', () => {
  it('reports conflicting units that claim the same file and blocks approval', () => {
    const registryDir = tempRegistry()
    seedDuplicateFileRecord(registryDir)
    const derived = deriveScopePlan({
      registryDir,
      ...CONTEXT,
      request: REQUEST,
    })
    expect(derived.content.conflicts).toEqual([
      expect.objectContaining({
        kind: 'conflicting-unit',
        summary: expect.stringContaining('src/dup.ts'),
      }),
    ])
    expect(derived.content.blockers.length).toBeGreaterThan(0)

    const revision = amendScopePlan({
      registryDir,
      ...CONTEXT,
      identity: 'owner',
      capabilityId: 'cap:agent-desk:dup',
    })
    expect(revision.conflicts.some((conflict) => conflict.kind === 'conflicting-unit')).toBe(true)
    expect(() =>
      approveScopePlan({ registryDir, planId: revision.planId, revision: 1, identity: 'owner' }),
    ).toThrowError(AtlasError)
    try {
      approveScopePlan({
        registryDir,
        planId: revision.planId,
        revision: 1,
        identity: 'owner',
      })
    } catch (error) {
      expect((error as AtlasError).code).toBe(ATLAS_CODES.scopePlanConflict)
    }
    const detail = scopePlanDetail(registryDir, revision.planId)
    expect(detail.approvals).toHaveLength(0)
    expect(detail.status.blockers.some((entry) => entry.includes('src/dup.ts'))).toBe(true)
  })

  it('keeps external package dependencies and extraction gaps visible without blocking approval', () => {
    const registryDir = tempRegistry()
    const dependency = {
      ref: 'node:fs',
      kind: 'package' as const,
      reason: 'external dependency node:fs is not part of the pinned source export',
      evidence: ['src/expenses/routes.ts:1'],
    }
    const expenseUnit = {
      ...unit('unit:agent-desk:file:src/expenses/routes.ts', 'src/expenses/routes.ts'),
      unresolvedDependencies: [dependency],
    }
    const record = discoveryRecordSchema.parse({
      schemaVersion: 1,
      runId: 'discovery-external',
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
          id: 'cap:agent-desk:expenses',
          sourceRepo: 'agent-desk',
          name: 'Expenses',
          description: 'Expense routes',
          structuralKeys: ['expenses'],
          entryPoints: [],
          provenance: {
            methods: ['structural'],
            structuralKeys: ['expenses'],
            evidence: [
              {
                kind: 'route',
                file: 'src/expenses/routes.ts',
                line: 1,
                pointer: 'src/expenses/routes.ts:1',
              },
            ],
          },
          confidence: 0.8,
          uncertainty: [],
          unresolvedDependencies: [dependency],
          contradictions: [],
          units: [expenseUnit],
          exclusions: [],
        },
      ],
      supportUnits: [],
      unassignedFiles: [],
      contradictions: [],
      extractionGaps: [
        {
          ref: 'src/templates/view.templ',
          reason:
            'unsupported source format .templ; the structural extractor cannot parse this file (extraction-unavailable)',
        },
      ],
    })
    saveDiscoveryRecords(registryDir, [record])
    const derived = deriveScopePlan({
      registryDir,
      ...CONTEXT,
      request: scopePlanRequestSchema.parse({
        ...REQUEST,
        capabilityId: 'cap:agent-desk:expenses',
      }),
    })
    expect(derived.content.conflicts).toEqual([])
    expect(derived.content.blockers).toEqual([])
    expect(derived.content.unresolvedDependencies).toContainEqual(dependency)
    const revision = amendScopePlan({
      registryDir,
      ...CONTEXT,
      identity: 'owner',
      capabilityId: 'cap:agent-desk:expenses',
    })
    expect(revision.conflicts).toEqual([])
    const approved = approveScopePlan({
      registryDir,
      planId: revision.planId,
      revision: 1,
      identity: 'owner',
    })
    expect(approved.approval.decision).toBe('approved')
  })
})

describe('scope plan derivation node-key existing items (ticket #213 finding 2)', () => {
  it('reuses an exact node-key item without reporting it as an overlap conflict', () => {
    const registryDir = tempRegistry()
    const nodeId = 'agent-desk:Function/routes#listExpenses'
    const nodeUnit = unit(
      'unit:agent-desk:file:src/expenses/routes.ts',
      'src/expenses/routes.ts',
      [],
      nodeId,
    )
    const record = discoveryRecordSchema.parse({
      schemaVersion: 1,
      runId: 'discovery-node',
      method: 'structural',
      sourceRepo: 'agent-desk',
      sourceCommit: 'aaaaaaa',
      inputDigest: 'b'.repeat(64),
      generatedAt: '2026-12-16T00:00:00.000Z',
      builderVersion: 1,
      tierOutcomes: [
        { tier: 'tier0', outcome: 'discovered', evidence: [] },
        { tier: 'tier1', outcome: 'discovered', evidence: [] },
      ],
      capabilities: [
        {
          id: 'cap:agent-desk:node',
          sourceRepo: 'agent-desk',
          name: 'Node',
          description: 'Node keyed capability',
          structuralKeys: ['node'],
          entryPoints: [],
          provenance: {
            methods: ['structural'],
            structuralKeys: ['node'],
            evidence: [
              {
                kind: 'route',
                file: 'src/expenses/routes.ts',
                line: 1,
                pointer: 'src/expenses/routes.ts:1',
              },
            ],
          },
          confidence: 0.8,
          uncertainty: [],
          unresolvedDependencies: [],
          contradictions: [],
          units: [nodeUnit],
          exclusions: [],
        },
      ],
      supportUnits: [],
      unassignedFiles: [],
      contradictions: [],
      extractionGaps: [],
    })
    saveDiscoveryRecords(registryDir, [record])
    const existing = {
      schemaVersion: 1 as const,
      id: 'F-005',
      unitKey: `node:${nodeId}`,
      title: 'Existing node item',
      area: 'Expenses',
      parity: 'none' as const,
      sourceNodeIds: [nodeId],
      links: [],
      tickets: [],
    }
    savePortItem(registryDir, existing)
    const path = join(registryDir, 'items', 'F-005.json')
    const before = readFileSync(path, 'utf8')
    const request = scopePlanRequestSchema.parse({
      capabilityId: 'cap:agent-desk:node',
      unitIds: [],
      files: [],
      includeUnitIds: [],
      exclusions: [],
      order: null,
      estimatePoints: null,
      estimateNote: null,
      title: null,
      notes: null,
    })
    const context = {
      ...CONTEXT,
      existingItems: [existing],
      request,
    }
    const derived = deriveScopePlan({ registryDir, ...context })
    expect(derived.content.conflicts).toEqual([])
    expect(derived.content.blockers).toEqual([])
    expect(derived.content.units[0]?.existingItemId).toBe('F-005')
    expect(derived.content.existingTargetFunctionality).toEqual([
      expect.objectContaining({
        unitId: nodeUnit.id,
        kind: 'port-item',
        ref: 'F-005',
        summary: expect.stringContaining(`already covers node:${nodeId}`),
      }),
    ])
    const revision = amendScopePlan({
      registryDir,
      ...context,
      identity: 'owner',
      capabilityId: 'cap:agent-desk:node',
    })
    expect(revision.conflicts).toEqual([])
    approveScopePlan({ registryDir, planId: revision.planId, revision: 1, identity: 'owner' })
    const created = createScopePlan({
      registryDir,
      ...context,
      planId: revision.planId,
      revision: 1,
      identity: 'owner',
    })
    expect(created.creation.reusedItemIds).toEqual(['F-005'])
    expect(created.creation.createdItemIds).toEqual([])
    expect(loadPortItems(registryDir).map((item) => item.id)).toEqual(['F-005'])
    expect(readFileSync(path, 'utf8')).toBe(before)
  })
})

describe('explicit scope contradiction handling (ticket #214)', () => {
  it('keeps a requested unit contradiction for explicit unit scopes and refuses approval', () => {
    const registryDir = tempRegistry()
    const contradiction = {
      id: 'contradiction:ai-overlap:expenses',
      summary: 'Two AI groups claim the expenses anchor',
      claims: [
        {
          source: 'ai-grouping' as const,
          statement: 'overlapping groups share expenses',
          evidence: [],
        },
      ],
      unresolved: true,
    }
    const explicitUnit = {
      ...unit('unit:agent-desk:file:src/expenses/routes.ts', 'src/expenses/routes.ts'),
      contradictions: [contradiction],
    }
    const record = discoveryRecordSchema.parse({
      schemaVersion: 1,
      runId: 'discovery-explicit',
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
          id: 'cap:agent-desk:expenses',
          sourceRepo: 'agent-desk',
          name: 'Expenses',
          description: 'Expense routes',
          structuralKeys: ['expenses'],
          entryPoints: [],
          provenance: {
            methods: ['structural'],
            structuralKeys: ['expenses'],
            evidence: [
              {
                kind: 'route',
                file: 'src/expenses/routes.ts',
                line: 1,
                pointer: 'src/expenses/routes.ts:1',
              },
            ],
          },
          confidence: 0.8,
          uncertainty: [],
          unresolvedDependencies: [],
          contradictions: [contradiction],
          units: [explicitUnit],
          exclusions: [],
        },
      ],
      supportUnits: [],
      unassignedFiles: [],
      contradictions: [contradiction],
      extractionGaps: [],
    })
    saveDiscoveryRecords(registryDir, [record])
    const unitId = explicitUnit.id
    const derived = deriveScopePlan({
      registryDir,
      ...CONTEXT,
      request: scopePlanRequestSchema.parse({
        ...REQUEST,
        capabilityId: null,
        unitIds: [unitId],
      }),
    })
    expect(derived.content.conflicts).toEqual([
      expect.objectContaining({
        id: contradiction.id,
        kind: 'contradiction',
      }),
    ])
    expect(derived.content.blockers.length).toBeGreaterThan(0)
    const revision = amendScopePlan({
      registryDir,
      ...CONTEXT,
      identity: 'owner',
      capabilityId: null,
      unitIds: [unitId],
    })
    expect(revision.conflicts.some((conflict) => conflict.id === contradiction.id)).toBe(true)
    try {
      approveScopePlan({
        registryDir,
        planId: revision.planId,
        revision: 1,
        identity: 'owner',
      })
      throw new Error('expected scope approval to refuse the contradiction')
    } catch (error) {
      expect(error).toBeInstanceOf(AtlasError)
      expect((error as AtlasError).code).toBe(ATLAS_CODES.scopePlanConflict)
    }
    expect(scopePlanDetail(registryDir, revision.planId).approvals).toHaveLength(0)
  })
})
