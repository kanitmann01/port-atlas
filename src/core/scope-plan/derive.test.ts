import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { DiscoveryUnit } from '../../shared/discovery.ts'
import { discoveryRecordSchema } from '../../shared/discovery.ts'
import { scopePlanRequestSchema } from '../../shared/scope-plan.ts'
import { saveDiscoveryRecords } from '../discovery/store.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { deriveScopePlan } from './derive.ts'
import { amendScopePlan, approveScopePlan, scopePlanDetail } from './service.ts'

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

function unit(id: string, file: string, dependsOn: string[] = []): DiscoveryUnit {
  return {
    id,
    tier: 'tier0',
    role: 'route',
    title: file.split('/').pop() ?? file,
    file,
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
})
