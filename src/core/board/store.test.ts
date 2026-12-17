import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PortItem, ProofRecord } from '../../shared/contracts.ts'
import { buildMappingProposal } from '../../swarm/mapping.ts'
import type { PlannedSlice } from '../../swarm/planning.ts'
import { legacyProofQualification } from '../../testing/acceptance-fixture.ts'
import { ownerInapplicabilityGateRecord } from '../../testing/inapplicability-fixture.ts'
import { normalizedLeannessFixture } from '../../testing/leanness-fixture.ts'
import { makeMappingEvidenceRecord } from '../evidence-grounding.ts'
import { assignQueuedItem, enqueueItem } from '../queue/store.ts'
import { findPortItem, savePortItem } from '../registry/items.ts'
import { acceptMappingProposal } from '../registry/mapping.ts'
import { proofBlockers } from '../status/engine.ts'
import { deriveBoardState } from './derive.ts'
import { migrateLegacyProofQualification } from './qualification.ts'
import { registryProofAssessment } from './registry-blockers.ts'
import {
  approveLeannessBreach,
  approveProofException,
  approveProofInapplicability,
  confirmItemDone,
  recordAgentReturn,
} from './store.ts'

const dirs: string[] = []
const ISO = '2026-12-13T00:00:00.000Z'
const LATER = '2026-12-13T01:00:00.000Z'

function tempRegistry(): string {
  const root = mkdtempSync(join(tmpdir(), 'atlas-board-'))
  dirs.push(root)
  const dir = join(root, 'registry')
  mkdirSync(join(dir, 'items'), { recursive: true })
  mkdirSync(join(root, 'source', 'src'), { recursive: true })
  mkdirSync(join(root, 'target', 'src'), { recursive: true })
  writeFileSync(join(root, 'source', 'src', 'zoom.py'), 'zoom 1\nzoom 2\nzoom 3\n', 'utf8')
  writeFileSync(join(root, 'source', 'zoom.py'), 'zoom 1\nzoom 2\nzoom 3\n', 'utf8')
  writeFileSync(join(root, 'source', 'lib.py'), 'lib 1\nlib 2\nlib 3\n', 'utf8')
  writeFileSync(join(root, 'source', 'src', 'lib.py'), 'lib 1\nlib 2\nlib 3\n', 'utf8')
  writeFileSync(
    join(root, 'source', 'src', 'ask.py'),
    `${Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join('\n')}\n`,
    'utf8',
  )
  writeFileSync(join(root, 'target', 'src', 'ask.ts'), 'export {}\n', 'utf8')
  writeFileSync(
    join(root, 'atlas.config.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        repositories: [
          {
            path: 'source',
            github: { owner: 'kanitmann01', name: 'agent-desk' },
            role: 'source',
            name: 'agent-desk',
          },
          {
            path: 'target',
            github: { owner: 'kanitmann01', name: 'nexuus-bot' },
            role: 'target',
            name: 'nexuus-bot',
          },
        ],
        adapters: { substrate: 'graphify' },
        runner: 'hermes',
      },
      null,
      2,
    ),
    'utf8',
  )
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function approvedCriteria() {
  return {
    revision: 1,
    entries: [
      {
        id: 'zoom-follows-pointer',
        tier: 'tier2' as const,
        currentBehaviour: 'Zoom centres on the canvas centre',
        expectedBehaviour: 'Zoom centres on the pointer',
        evidence: ['agent-desk:File/zoom.py'],
      },
    ],
    advisorNotes: [],
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

function item(fields: Partial<PortItem> & { id: string }): PortItem {
  return {
    schemaVersion: 1,
    title: `Item ${fields.id}`,
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [{ number: 260, kind: 'pr' }],
    criteria: approvedCriteria(),
    ...fields,
  }
}

/** Returned proof, ready to be broken one way at a time. Approvals are forged on purpose. */
function returnedProof(overrides: Partial<ProofRecord> = {}): ProofRecord {
  return {
    behaviourChecks: [
      { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-260 test output' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [
      {
        tier: 'tier2',
        sourceBehaviour: 'old wording',
        targetDifference: 'new wording',
        reason: 'localise',
        approver: 'agent-a',
      },
    ],
    leanness: {
      singleUseHelpers: ['zoom-helper'],
      productionLoc: 10,
      testLoc: 5,
      breachApprover: 'agent-a',
    },
    ownerConfirmation: { by: 'agent-a', at: ISO },
    ...overrides,
  }
}

function assignedRegistry(): string {
  const registry = tempRegistry()
  savePortItem(registry, item({ id: 'F-001' }))
  enqueueItem({ registryDir: registry, itemId: 'F-001', now: () => new Date(ISO) })
  assignQueuedItem({
    registryDir: registry,
    itemId: 'F-001',
    agentId: 'agent-a',
    sourcePath: join(registry, 'source'),
    targetPath: join(registry, 'target'),
    now: () => new Date(ISO),
  })
  return registry
}

function events(registry: string): string {
  return existsSync(join(registry, 'events.jsonl'))
    ? readFileSync(join(registry, 'events.jsonl'), 'utf8')
    : ''
}

describe('agent return', () => {
  it('records proof, strips forged owner approvals, and marks a new proof incomplete until both evidence gates pass', () => {
    const registry = assignedRegistry()
    const saved = recordAgentReturn({
      registryDir: registry,
      itemId: 'F-001',
      by: 'agent-a',
      proof: returnedProof({
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
      }),
      expectedCriteriaRevision: 1,
      now: () => new Date(LATER),
    })
    // The forged owner confirmation never reaches the record.
    expect(saved.proof?.ownerConfirmation).toBeUndefined()
    expect(saved.proof?.qualification).toMatchObject({
      schemaVersion: 3,
      writtenBy: 'atlas',
      policy: 'both-evidence-required',
    })
    expect(saved.proof?.qualification?.entryId).toMatch(/^PQ-/)
    expect(saved.proof?.authoritativeValidation).toBeUndefined()
    expect(saved.proof?.independentAcceptance).toBeUndefined()
    const derived = deriveBoardState(saved, undefined)
    expect(derived.column).toBe('blocked')
    expect(derived.proofBlockers).toContain('implementation validation binding is missing')
    expect(derived.proofBlockers).toContain('independent acceptance evidence is missing')
    expect(events(registry)).toContain('board.returned')
    expect(events(registry)).toContain('agent-a')
  })

  it('refuses a plain return that would overwrite verified implementation evidence', () => {
    const registry = assignedRegistry()
    const current = findPortItem(registry, 'F-001') as PortItem
    const authoritativeValidation = {
      contractVersion: 1 as const,
      implementationRevision: {
        portingRunId: 'run-1',
        branch: 'port/F-001-run-1',
        baseCommit: 'base',
        headCommit: 'head',
        treeHash: 'a'.repeat(64),
        authoritativeSourceCount: 1,
        authoritativeSourceDigest: 'b'.repeat(64),
      },
      configDigest: 'c'.repeat(64),
      config: {
        sources: { include: ['src/**/*.ts'], exclude: [] },
        validationCommands: [{ id: 'validate', argv: ['node', 'validate.cjs'] }],
        generatedArtifacts: [],
        tests: { command: ['node', 'test.cjs'], checkKind: 'unit' as const },
      },
      validationResults: [
        {
          id: 'validate',
          argv: ['node', 'validate.cjs'],
          exitCode: 0,
          outcome: 'passed' as const,
          startedAt: ISO,
          endedAt: ISO,
          durationMs: 1,
          logPath: '.atlas/runs/run-1/validation-validate.log',
          logDigest: 'd'.repeat(64),
        },
      ],
      generatedArtifacts: [],
      tests: { command: ['node', 'test.cjs'], checkKind: 'unit' as const },
    }
    savePortItem(registry, {
      ...current,
      proof: {
        ...returnedProof({
          exceptions: [],
          leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 0 },
        }),
        authoritativeValidation,
      },
    })
    const before = findPortItem(registry, 'F-001')
    expect(() =>
      recordAgentReturn({
        registryDir: registry,
        itemId: 'F-001',
        by: 'agent-a',
        proof: returnedProof(),
        expectedCriteriaRevision: 1,
      }),
    ).toThrow(/already carries verified implementation or independent acceptance evidence/)
    expect(findPortItem(registry, 'F-001')?.proof?.authoritativeValidation).toEqual(
      before?.proof?.authoritativeValidation,
    )
  })

  it('strips forged exception and leanness approvals, so returned proof stays blocked', () => {
    const registry = assignedRegistry()
    const saved = recordAgentReturn({
      registryDir: registry,
      itemId: 'F-001',
      by: 'agent-a',
      proof: returnedProof(),
      expectedCriteriaRevision: 1,
      now: () => new Date(LATER),
    })
    expect(saved.proof?.exceptions[0]?.approver).toBeUndefined()
    expect(saved.proof?.leanness?.breachApprover).toBeUndefined()
    expect(saved.proof?.ownerConfirmation).toBeUndefined()
    const derived = deriveBoardState(saved, undefined)
    expect(derived.column).toBe('blocked')
    expect(derived.blockers.join(' ')).toMatch(/exception "new wording" is not approved/)
    expect(derived.blockers.join(' ')).toMatch(/leanness breach.*zoom-helper/)
  })

  it('preserves normalized leanness measures on return while still stripping breach approval', () => {
    const registry = assignedRegistry()
    const normalized = normalizedLeannessFixture()
    const proof = returnedProof()
    proof.leanness = {
      ...(proof.leanness as NonNullable<ProofRecord['leanness']>),
      normalized,
    }
    const saved = recordAgentReturn({
      registryDir: registry,
      itemId: 'F-001',
      by: 'agent-a',
      proof,
      expectedCriteriaRevision: 1,
      now: () => new Date(LATER),
    })
    expect(saved.proof?.leanness?.normalized).toEqual(normalized)
    expect(saved.proof?.leanness?.breachApprover).toBeUndefined()
    const approved = approveLeannessBreach({
      registryDir: registry,
      itemId: 'F-001',
      by: 'Dana',
      now: () => new Date(LATER),
    })
    expect(approved.proof?.leanness?.breachApprover).toBe('Dana')
    expect(approved.proof?.leanness?.normalized).toEqual(normalized)
  })

  it('refuses a return from a non-holder, writing nothing', () => {
    const registry = assignedRegistry()
    expect(() =>
      recordAgentReturn({
        registryDir: registry,
        itemId: 'F-001',
        by: 'agent-b',
        proof: returnedProof({
          exceptions: [],
          leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
        }),
        expectedCriteriaRevision: 1,
      }),
    ).toThrow(/agent-b.*does not hold|held by agent-a/)
    expect(findPortItem(registry, 'F-001')?.proof).toBeUndefined()
    expect(events(registry)).not.toContain('board.returned')
  })

  it('refuses a return against a stale criteria revision, writing nothing', () => {
    const registry = assignedRegistry()
    expect(() =>
      recordAgentReturn({
        registryDir: registry,
        itemId: 'F-001',
        by: 'agent-a',
        proof: returnedProof(),
        expectedCriteriaRevision: 99,
      }),
    ).toThrow(/revision 1, not revision 99/)
    expect(findPortItem(registry, 'F-001')?.proof).toBeUndefined()
  })

  it('refuses a return from an item nobody holds, writing nothing', () => {
    const registry = tempRegistry()
    savePortItem(registry, item({ id: 'F-001' }))
    expect(() =>
      recordAgentReturn({
        registryDir: registry,
        itemId: 'F-001',
        by: 'agent-a',
        proof: returnedProof(),
        expectedCriteriaRevision: 1,
      }),
    ).toThrow(/not assigned/)
    expect(findPortItem(registry, 'F-001')?.proof).toBeUndefined()
  })
})

describe('owner gate actions', () => {
  function historicalProof(): ProofRecord {
    return {
      behaviourChecks: [
        { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-260 test output' },
      ],
      tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
        tier,
        outcome: 'matched' as const,
        sourcePointer: `agent-desk:${tier}`,
        targetPointer: `nexuus-bot:${tier}`,
      })),
      exceptions: [
        {
          tier: 'tier2',
          sourceBehaviour: 'old wording',
          targetDifference: 'new wording',
          reason: 'localise',
        },
      ],
      leanness: { singleUseHelpers: ['zoom-helper'], productionLoc: 10, testLoc: 5 },
      qualification: legacyProofQualification(),
    }
  }

  function returnedRegistry(): string {
    // Historical stored proof qualified through the explicit owner-only
    // migration action, so the owner gate actions exercise current policy.
    const registry = assignedRegistry()
    const current = findPortItem(registry, 'F-001') as PortItem
    savePortItem(registry, { ...current, proof: historicalProof() })
    migrateLegacyProofQualification({
      registryDir: registry,
      itemId: 'F-001',
      identity: 'owner',
      by: 'owner',
    })
    return registry
  }

  it('approve exception records by and at, and only that exception', () => {
    const registry = returnedRegistry()
    const saved = approveProofException({
      registryDir: registry,
      itemId: 'F-001',
      by: 'Dana',
      targetDifference: 'new wording',
      now: () => new Date(LATER),
    })
    expect(saved.proof?.exceptions[0]).toMatchObject({
      targetDifference: 'new wording',
      approver: 'Dana',
    })
    expect(events(registry)).toContain('board.exceptionApproved')
    expect(events(registry)).toContain('Dana')
    // Approving it again refuses instead of overwriting who approved it.
    expect(() =>
      approveProofException({
        registryDir: registry,
        itemId: 'F-001',
        by: 'owner',
        targetDifference: 'new wording',
      }),
    ).toThrow(/already approved/)
  })

  it('refuses an exception approval that names no unapproved exception', () => {
    const registry = returnedRegistry()
    expect(() =>
      approveProofException({
        registryDir: registry,
        itemId: 'F-001',
        by: 'Dana',
        targetDifference: 'some other difference',
      }),
    ).toThrow(/some other difference/)
  })

  it('strips forged inapplicability approval and approves structured support only by the owner gate action', () => {
    const registry = assignedRegistry()
    const tiers = (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) =>
      tier === 'tier0'
        ? {
            tier,
            outcome: 'genuinely-not-applicable' as const,
            sourcePointer: 'agent-desk:File/src/lib.py',
            inapplicability: {
              basis: 'no-capability-layer' as const,
              evidence: ['agent-desk:File/zoom.py'],
            },
            approver: 'agent-a',
          }
        : {
            tier,
            outcome: 'matched' as const,
            sourcePointer: `agent-desk:${tier}`,
            targetPointer: `nexuus-bot:${tier}`,
          },
    )
    const saved = recordAgentReturn({
      registryDir: registry,
      itemId: 'F-001',
      by: 'agent-a',
      proof: returnedProof({
        tiers,
        exceptions: [],
        leanness: undefined,
        ownerConfirmation: undefined,
      }),
      expectedCriteriaRevision: 1,
      now: () => new Date(LATER),
    })
    expect(saved.proof?.tiers.find((entry) => entry.tier === 'tier0')?.approver).toBeUndefined()
    expect(proofBlockers(saved.proof as ProofRecord).join('; ')).toContain(
      'Tier 0 capability (tier0) is genuinely-not-applicable without owner approval of its structured support',
    )
    const approved = approveProofInapplicability({
      registryDir: registry,
      itemId: 'F-001',
      by: 'Dana',
      tier: 'tier0',
      now: () => new Date(LATER),
    })
    expect(approved.proof?.tiers.find((entry) => entry.tier === 'tier0')?.approver).toBe('Dana')
    expect(events(registry)).toContain('board.inapplicabilityApproved')
    expect(proofBlockers(approved.proof as ProofRecord).join('; ')).not.toContain(
      'Tier 0 capability',
    )
    expect(() =>
      approveProofInapplicability({
        registryDir: registry,
        itemId: 'F-001',
        by: 'owner',
        tier: 'tier0',
      }),
    ).toThrow(/already approved/)
  })

  it('repairs an invalid handwritten approver through the owner gate and rejects fabricated evidence', () => {
    const registry = tempRegistry()
    const tiers = (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) =>
      tier === 'tier0'
        ? {
            tier,
            outcome: 'genuinely-not-applicable' as const,
            sourcePointer: 'agent-desk:File/src/lib.py',
            inapplicability: {
              basis: 'no-capability-layer' as const,
              evidence: ['agent-desk:File/zoom.py'],
            },
            approver: 'handwritten',
          }
        : {
            tier,
            outcome: 'matched' as const,
            sourcePointer: `agent-desk:${tier}`,
            targetPointer: `nexuus-bot:${tier}`,
          },
    )
    savePortItem(registry, {
      ...item({ id: 'F-001' }),
      proof: {
        behaviourChecks: [],
        tiers,
        exceptions: [],
      },
    })
    const forged = findPortItem(registry, 'F-001') as PortItem
    expect(proofBlockers(forged.proof as ProofRecord).join('; ')).toContain(
      'inapplicability approval has no D38 gate record',
    )
    expect(deriveBoardState(forged, undefined).column).toBe('blocked')
    const repaired = approveProofInapplicability({
      registryDir: registry,
      itemId: 'F-001',
      by: 'Dana',
      tier: 'tier0',
      now: () => new Date(LATER),
    })
    const tier0 = repaired.proof?.tiers.find((entry) => entry.tier === 'tier0')
    expect(tier0?.approver).toBe('Dana')
    expect(tier0?.gateRecord).toMatchObject(
      ownerInapplicabilityGateRecord({ at: LATER, identityId: 'owner' }),
    )
    expect(proofBlockers(repaired.proof as ProofRecord).join('; ')).not.toContain(
      'Tier 0 capability',
    )

    const fabricatedRegistry = tempRegistry()
    savePortItem(fabricatedRegistry, {
      ...item({ id: 'F-001' }),
      proof: {
        behaviourChecks: [],
        tiers: tiers.map((entry) =>
          entry.tier === 'tier0'
            ? {
                ...entry,
                approver: undefined,
                inapplicability: {
                  basis: 'no-capability-layer' as const,
                  evidence: ['agent-desk:File/does-not-exist.ts'],
                },
              }
            : entry,
        ),
        exceptions: [],
      },
    })
    expect(() =>
      approveProofInapplicability({
        registryDir: fabricatedRegistry,
        itemId: 'F-001',
        by: 'Dana',
        tier: 'tier0',
      }),
    ).toThrow(/not recorded on this item/)
  })

  it('refuses inapplicability approval for a non-inapplicable tier or unsupported historical claim', () => {
    const registry = returnedRegistry()
    expect(() =>
      approveProofInapplicability({
        registryDir: registry,
        itemId: 'F-001',
        by: 'Dana',
        tier: 'tier0',
      }),
    ).toThrow(/not genuinely-not-applicable/)
    const historical = tempRegistry()
    savePortItem(historical, {
      ...item({ id: 'F-001' }),
      proof: {
        behaviourChecks: [],
        tiers: [
          {
            tier: 'tier0',
            outcome: 'genuinely-not-applicable',
            sourcePointer: 'agent-desk:File/src/lib.py',
            rationale: 'n/a',
          },
        ],
        exceptions: [],
      },
    })
    expect(() =>
      approveProofInapplicability({
        registryDir: historical,
        itemId: 'F-001',
        by: 'Dana',
        tier: 'tier0',
      }),
    ).toThrow(/cannot be approved/)
    expect(findPortItem(historical, 'F-001')?.proof?.tiers[0]?.approver).toBeUndefined()
  })

  it('refuses extraction-failure paraphrases on returns, owner approval and status blockers', () => {
    const rationales = [
      'Ruby support is unavailable',
      'no support for Ruby',
      'the scanner is not installed',
      'the scanner is not available',
      'the extractor is incompatible with Ruby',
      'the extractor struggles with Ruby files',
      'the tool cannot handle Ruby files',
      'the tool has no Ruby support',
      'the scanner was never run, so there are no data points at tier3',
      'the scanner was never executed, so there are no data points',
      'Ruby is not handled by the scanner, so there is no data point layer',
      'we do not support Ruby, so the library has no data points at tier3',
      "Ruby isn't supported, so there is no tier3 data point layer",
      'there is no doubt this repository has full user-facing UI screens',
      'the repository has no tests and ships user-facing screens',
      'the repository has no tests, but the UI screens are present',
      'user-facing screens are absent from this repository',
      'screens do not exist in this library',
      'UI screens are not present',
      'n/a',
    ]
    const tiers = (rationale: string) =>
      (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) =>
        tier === 'tier0'
          ? {
              tier,
              outcome: 'genuinely-not-applicable' as const,
              sourcePointer: 'agent-desk:File/src/lib.py',
              rationale,
              inapplicability: {
                basis: 'no-capability-layer' as const,
                evidence: ['agent-desk:File/zoom.py'],
              },
            }
          : {
              tier,
              outcome: 'matched' as const,
              sourcePointer: `agent-desk:${tier}`,
              targetPointer: `nexuus-bot:${tier}`,
            },
      )
    for (const rationale of rationales) {
      const registry = assignedRegistry()
      expect(() =>
        recordAgentReturn({
          registryDir: registry,
          itemId: 'F-001',
          by: 'agent-a',
          proof: returnedProof({
            tiers: tiers(rationale),
            exceptions: [],
            leanness: undefined,
            ownerConfirmation: undefined,
          }),
          expectedCriteriaRevision: 1,
        }),
      ).toThrow()
      expect(findPortItem(registry, 'F-001')?.proof).toBeUndefined()

      const stored = tempRegistry()
      savePortItem(stored, {
        ...item({ id: 'F-001' }),
        proof: {
          behaviourChecks: [],
          tiers: tiers(rationale).map((entry) =>
            entry.tier === 'tier0' && entry.outcome === 'genuinely-not-applicable'
              ? { ...entry, approver: 'Dana', gateRecord: ownerInapplicabilityGateRecord() }
              : entry,
          ),
          exceptions: [],
        },
      })
      expect(() =>
        approveProofInapplicability({
          registryDir: stored,
          itemId: 'F-001',
          by: 'Dana',
          tier: 'tier0',
        }),
      ).toThrow(/cannot be approved/)
      const blocked = findPortItem(stored, 'F-001')
      const blockers = proofBlockers(blocked?.proof as ProofRecord).join('; ')
      expect(blockers, rationale).toContain('structured support required')
      expect(blockers, rationale).not.toContain('without owner approval')
    }
  })

  it('approves inapplicability evidence from accepted mapping evidence and repeated acceptance', () => {
    const sourceText = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join('\n')
    const targetText = Array.from({ length: 10 }, (_, index) => `target ${index + 1}`).join('\n')
    for (const evidence of ['src/ask.ts', 'nexuus-bot:File/src/ask.ts']) {
      const root = mkdtempSync(join(tmpdir(), 'atlas-board-mapping-'))
      dirs.push(root)
      const registry = join(root, 'registry')
      mkdirSync(join(registry, 'items'), { recursive: true })
      mkdirSync(join(root, 'source', 'src'), { recursive: true })
      mkdirSync(join(root, 'target', 'src'), { recursive: true })
      writeFileSync(join(root, 'source', 'src', 'ask.py'), `${sourceText}\n`, 'utf8')
      writeFileSync(join(root, 'target', 'src', 'ask.ts'), `${targetText}\n`, 'utf8')
      writeFileSync(
        join(root, 'atlas.config.json'),
        JSON.stringify(
          {
            schemaVersion: 1,
            repositories: [
              {
                path: 'source',
                github: { owner: 'kanitmann01', name: 'agent-desk' },
                role: 'source',
                name: 'agent-desk',
              },
              {
                path: 'target',
                github: { owner: 'kanitmann01', name: 'nexuus-bot' },
                role: 'target',
                name: 'nexuus-bot',
              },
            ],
            adapters: { substrate: 'graphify' },
            runner: 'hermes',
          },
          null,
          2,
        ),
        'utf8',
      )
      savePortItem(registry, item({ id: 'F-001', sourceNodeIds: ['agent-desk:File/src/ask.py'] }))
      const slice: PlannedSlice = {
        key: 'mapping:agent-desk:Item/F-001',
        title: 'Ask panel',
        nodeIds: ['agent-desk:File/src/ask.py', 'nexuus-bot:File/src/ask.ts'],
        files: [{ path: 'src/ask.py', text: `${sourceText}\n` }],
        targetFiles: [{ path: 'src/ask.ts', text: `${targetText}\n` }],
        sourceRepository: 'agent-desk',
        targetRepository: 'nexuus-bot',
        sourceFileLineCounts: { 'src/ask.py': 10 },
        targetFileLineCounts: { 'src/ask.ts': 10 },
        nodeIndex: { ids: ['agent-desk:File/src/ask.py'], omitted: 0 },
        targetNodeIndex: { ids: ['nexuus-bot:File/src/ask.ts'], omitted: 0 },
        report: {
          filesIncluded: 2,
          filesCut: 0,
          charsIncluded: sourceText.length + targetText.length,
          charsCut: 0,
          charsWindowCut: 0,
          missingPaths: [],
          pastEndCitations: [],
          truncated: false,
        },
        aliases: [],
      }
      const built = buildMappingProposal({
        id: 'P-001',
        runId: 'run-1',
        slice,
        answer: {
          itemId: 'F-001',
          conformance: [
            {
              tier: 'tier0',
              outcome: 'genuinely-not-applicable',
              sourcePointer: 'agent-desk:File/src/ask.py',
              evidence: [evidence],
              inapplicability: {
                basis: 'no-capability-layer',
                evidence: [evidence],
              },
            },
            ...(['tier1', 'tier2', 'tier3'] as const).map((tier) => ({
              tier,
              outcome: 'matched' as const,
              sourcePointer: 'agent-desk:File/src/ask.py',
              targetPointer: 'nexuus-bot:File/src/ask.ts',
              evidence: ['src/ask.py:1'],
            })),
          ],
        },
        createdAt: ISO,
      })
      if (built.proposal === null) {
        throw new Error(`expected a grounded proposal: ${built.answerRefusal?.issues.join('; ')}`)
      }
      acceptMappingProposal({ registryDir: registry, proposal: built.proposal })
      acceptMappingProposal({ registryDir: registry, proposal: built.proposal })
      const saved = findPortItem(registry, 'F-001')
      expect(
        saved?.mappingEvidence?.some(
          (entry) =>
            typeof entry === 'object' &&
            entry.pointer === evidence &&
            entry.repository === (evidence.startsWith('nexuus-bot:') ? 'nexuus-bot' : 'nexuus-bot'),
        ),
      ).toBe(true)
      const approved = approveProofInapplicability({
        registryDir: registry,
        itemId: 'F-001',
        by: 'Dana',
        tier: 'tier0',
      })
      expect(approved.proof?.tiers.find((entry) => entry.tier === 'tier0')?.approver).toBe('Dana')
    }
  })

  it('refuses ghost evidence and hand-edited mapping evidence at owner approval', () => {
    const ghostProof = {
      behaviourChecks: [],
      tiers: [
        {
          tier: 'tier0' as const,
          outcome: 'genuinely-not-applicable' as const,
          sourcePointer: 'agent-desk:File/src/ask.py',
          inapplicability: {
            basis: 'no-capability-layer' as const,
            evidence: ['src/ghost.py:42'],
          },
        },
      ],
      exceptions: [],
    }
    const validGhostRecord = makeMappingEvidenceRecord({
      pointer: 'src/ghost.py:42',
      repository: 'nexuus-bot',
      kind: 'file',
      path: 'src/ghost.py',
      lineCount: 1,
      side: 'target',
    })
    for (const forged of [
      ['src/ghost.py:42'],
      [{ ...validGhostRecord, pointer: 'src/ghost.py:42', digest: '0'.repeat(64) }],
      [validGhostRecord],
    ]) {
      const registry = tempRegistry()
      savePortItem(registry, {
        ...item({ id: 'F-001' }),
        mappingEvidence: forged,
        proof: ghostProof,
      })
      expect(() =>
        approveProofInapplicability({
          registryDir: registry,
          itemId: 'F-001',
          by: 'Dana',
          tier: 'tier0',
        }),
      ).toThrow(/not recorded on this item/)
    }

    const tampered = tempRegistry()
    savePortItem(tampered, {
      ...item({ id: 'F-001' }),
      mappingEvidence: ['src/ghost.py:42'],
      proof: {
        ...ghostProof,
        tiers: [
          {
            tier: 'tier0',
            outcome: 'genuinely-not-applicable',
            sourcePointer: 'agent-desk:File/src/ask.py',
            inapplicability: {
              basis: 'no-capability-layer',
              evidence: ['agent-desk:File/zoom.py'],
            },
          },
        ],
      },
    })
    expect(() =>
      approveProofInapplicability({
        registryDir: tampered,
        itemId: 'F-001',
        by: 'Dana',
        tier: 'tier0',
      }),
    ).toThrow(/unverified mapping evidence/)
  })

  it('fails closed for forged digest-valid mapping evidence when no live roots or graph exist', () => {
    const ghostProof = {
      behaviourChecks: [],
      tiers: [
        {
          tier: 'tier0' as const,
          outcome: 'genuinely-not-applicable' as const,
          sourcePointer: 'agent-desk:File/src/ask.py',
          inapplicability: {
            basis: 'no-capability-layer' as const,
            evidence: ['src/ghost.py:42'],
          },
        },
      ],
      exceptions: [],
    }
    const forgedRecord = makeMappingEvidenceRecord({
      pointer: 'src/ghost.py:42',
      repository: 'nexuus-bot',
      kind: 'file',
      path: 'src/ghost.py',
      startLine: 42,
      endLine: 42,
      lineCount: 100,
      side: 'target',
    })
    for (const withMissingRootsConfig of [false, true]) {
      const root = mkdtempSync(join(tmpdir(), 'atlas-board-nolive-'))
      dirs.push(root)
      const registry = join(root, 'registry')
      mkdirSync(join(registry, 'items'), { recursive: true })
      if (withMissingRootsConfig) {
        writeFileSync(
          join(root, 'atlas.config.json'),
          JSON.stringify({
            schemaVersion: 1,
            repositories: [
              {
                path: 'source',
                github: { owner: 'kanitmann01', name: 'agent-desk' },
                role: 'source',
                name: 'agent-desk',
              },
              {
                path: 'target',
                github: { owner: 'kanitmann01', name: 'nexuus-bot' },
                role: 'target',
                name: 'nexuus-bot',
              },
            ],
            adapters: { substrate: 'graphify' },
            runner: 'hermes',
          }),
          'utf8',
        )
      }
      savePortItem(registry, {
        ...item({ id: 'F-001' }),
        mappingEvidence: [forgedRecord],
        proof: ghostProof,
      })
      expect(() =>
        approveProofInapplicability({
          registryDir: registry,
          itemId: 'F-001',
          by: 'Dana',
          tier: 'tier0',
        }),
      ).toThrow(
        /cannot be verified because live source\/target repository files and graph are unavailable/,
      )
      const unchanged = findPortItem(registry, 'F-001') as PortItem
      expect(
        unchanged.proof?.tiers.find((entry) => entry.tier === 'tier0')?.approver,
      ).toBeUndefined()
      expect(
        unchanged.proof?.tiers.find((entry) => entry.tier === 'tier0')?.gateRecord,
      ).toBeUndefined()
      expect(events(registry)).not.toContain('board.inapplicabilityApproved')
    }

    const nodeRegistry = tempRegistry()
    const nodeRecord = makeMappingEvidenceRecord({
      pointer: 'agent-desk:Screen/main',
      repository: 'agent-desk',
      kind: 'node',
    })
    savePortItem(nodeRegistry, {
      ...item({ id: 'F-001' }),
      mappingEvidence: [nodeRecord],
      proof: ghostProof,
    })
    expect(() =>
      approveProofInapplicability({
        registryDir: nodeRegistry,
        itemId: 'F-001',
        by: 'Dana',
        tier: 'tier0',
      }),
    ).toThrow(/does not match live source or target files or graph nodes/)
  })

  it('approves seeded item evidence grounded in pinned source files or derived file pointers and refuses absent files', () => {
    const root = mkdtempSync(join(tmpdir(), 'atlas-board-workspace-'))
    dirs.push(root)
    const registry = join(root, 'registry')
    mkdirSync(join(registry, 'items'), { recursive: true })
    mkdirSync(join(root, 'source', 'src'), { recursive: true })
    writeFileSync(
      join(root, 'source', 'src', 'ask.py'),
      `${Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join('\n')}\n`,
      'utf8',
    )
    mkdirSync(join(root, 'target'), { recursive: true })
    writeFileSync(
      join(root, 'atlas.config.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          repositories: [
            {
              path: 'source',
              github: { owner: 'kanitmann01', name: 'agent-desk' },
              role: 'source',
              name: 'agent-desk',
            },
            {
              path: 'target',
              github: { owner: 'kanitmann01', name: 'nexuus-bot' },
              role: 'target',
              name: 'nexuus-bot',
            },
          ],
          adapters: { substrate: 'graphify' },
          runner: 'hermes',
        },
        null,
        2,
      ),
      'utf8',
    )
    const inapplicable = (evidence: string[]) => ({
      behaviourChecks: [],
      tiers: [
        {
          tier: 'tier0' as const,
          outcome: 'genuinely-not-applicable' as const,
          sourcePointer: 'agent-desk:Capability/ask',
          inapplicability: { basis: 'no-capability-layer' as const, evidence },
        },
        ...(['tier1', 'tier2', 'tier3'] as const).map((tier) => ({
          tier,
          outcome: 'matched' as const,
          sourcePointer: `agent-desk:${tier}`,
          targetPointer: `nexuus-bot:${tier}`,
        })),
      ],
      exceptions: [],
    })
    savePortItem(registry, {
      ...item({ id: 'F-001', sourceNodeIds: ['agent-desk:Capability/ask'] }),
      proof: inapplicable(['agent-desk:File/src/ask.py']),
    })
    const approved = approveProofInapplicability({
      registryDir: registry,
      itemId: 'F-001',
      by: 'Dana',
      tier: 'tier0',
    })
    expect(approved.proof?.tiers.find((entry) => entry.tier === 'tier0')?.approver).toBe('Dana')

    savePortItem(registry, {
      ...item({
        id: 'F-002',
        sourceNodeIds: ['agent-desk:Capability/ask'],
        tierPointers: [{ tier: 'tier0', pointer: 'agent-desk:src/ask.py:4' }],
      }),
      proof: inapplicable(['agent-desk:src/ask.py:4']),
    })
    const derived = approveProofInapplicability({
      registryDir: registry,
      itemId: 'F-002',
      by: 'Dana',
      tier: 'tier0',
    })
    expect(derived.proof?.tiers.find((entry) => entry.tier === 'tier0')?.approver).toBe('Dana')

    savePortItem(registry, {
      ...item({ id: 'F-003', sourceNodeIds: ['agent-desk:Capability/ask'] }),
      proof: inapplicable(['agent-desk:File/src/missing.py']),
    })
    expect(() =>
      approveProofInapplicability({
        registryDir: registry,
        itemId: 'F-003',
        by: 'Dana',
        tier: 'tier0',
      }),
    ).toThrow(/not recorded on this item/)

    savePortItem(registry, {
      ...item({ id: 'F-004', sourceNodeIds: ['agent-desk:Capability/ask'] }),
      proof: inapplicable(['src/ask.py:1']),
    })
    expect(
      approveProofInapplicability({
        registryDir: registry,
        itemId: 'F-004',
        by: 'Dana',
        tier: 'tier0',
      }).proof?.tiers.find((entry) => entry.tier === 'tier0')?.approver,
    ).toBe('Dana')

    for (const [index, pointer] of [
      'src/ask.py:999999',
      'agent-desk:src/ask.py:999999',
      'made-up-repo:src/ask.py',
      'made-up-repo:src/ask.py:4',
    ].entries()) {
      const id = `F-${String(5 + index).padStart(3, '0')}`
      savePortItem(registry, {
        ...item({ id, sourceNodeIds: ['agent-desk:Capability/ask'] }),
        proof: inapplicable([pointer]),
      })
      expect(() =>
        approveProofInapplicability({
          registryDir: registry,
          itemId: id,
          by: 'Dana',
          tier: 'tier0',
        }),
      ).toThrow(/not recorded on this item/)
    }
  })

  it('approve leanness breach records by and at', () => {
    const registry = returnedRegistry()
    const saved = approveLeannessBreach({
      registryDir: registry,
      itemId: 'F-001',
      by: 'Dana',
      now: () => new Date(LATER),
    })
    expect(saved.proof?.leanness?.breachApprover).toBe('Dana')
    expect(events(registry)).toContain('board.leannessApproved')
  })

  it('refuses leanness approval when there is no breach to approve', () => {
    const registry = assignedRegistry()
    recordAgentReturn({
      registryDir: registry,
      itemId: 'F-001',
      by: 'agent-a',
      proof: returnedProof({
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
      }),
      expectedCriteriaRevision: 1,
    })
    expect(() =>
      approveLeannessBreach({ registryDir: registry, itemId: 'F-001', by: 'Dana' }),
    ).toThrow(/no leanness breach/)
  })

  it('final confirmation refuses while substantive blockers remain, naming them', () => {
    const registry = returnedRegistry()
    expect(() => confirmItemDone({ registryDir: registry, itemId: 'F-001', by: 'Dana' })).toThrow(
      /exception "new wording" is not approved/,
    )
    expect(findPortItem(registry, 'F-001')?.proof?.ownerConfirmation).toBeUndefined()
  })

  it('the only path to done: approvals, then final confirmation, each recorded', () => {
    const registry = returnedRegistry()
    approveProofException({
      registryDir: registry,
      itemId: 'F-001',
      by: 'Dana',
      targetDifference: 'new wording',
      now: () => new Date(LATER),
    })
    approveLeannessBreach({
      registryDir: registry,
      itemId: 'F-001',
      by: 'Dana',
      now: () => new Date(LATER),
    })
    // Still only being checked: no owner confirmation yet.
    const checking = findPortItem(registry, 'F-001') as PortItem
    const checkingAssessment = registryProofAssessment(registry, checking)
    const trust = {
      trustedLegacyQualification: checkingAssessment.trustedLegacyQualification,
    }
    expect(
      deriveBoardState(checking, undefined, [], checkingAssessment.blockers, trust).column,
    ).toBe('being-checked')
    const done = confirmItemDone({
      registryDir: registry,
      itemId: 'F-001',
      by: 'Dana',
      now: () => new Date(LATER),
    })
    expect(done.proof?.ownerConfirmation).toEqual({ by: 'Dana', at: LATER })
    const doneAssessment = registryProofAssessment(registry, done)
    expect(
      deriveBoardState(done, undefined, [], doneAssessment.blockers, {
        trustedLegacyQualification: doneAssessment.trustedLegacyQualification,
      }).column,
    ).toBe('done')
    expect(events(registry)).toContain('board.doneConfirmed')
    // Confirming again refuses instead of overwriting who confirmed.
    expect(() => confirmItemDone({ registryDir: registry, itemId: 'F-001', by: 'owner' })).toThrow(
      /already confirmed/,
    )
  })

  it('blocks Done for an unmarked hand-written proof in a fresh registry', () => {
    const registry = returnedRegistry()
    const current = findPortItem(registry, 'F-001') as PortItem
    savePortItem(registry, {
      ...current,
      proof: { ...(current.proof as ProofRecord), qualification: undefined },
    })
    expect(() => confirmItemDone({ registryDir: registry, itemId: 'F-001', by: 'Dana' })).toThrow(
      /no product-written qualification/,
    )
    expect(deriveBoardState(findPortItem(registry, 'F-001') as PortItem, undefined).column).toBe(
      'blocked',
    )
  })

  it('refuses every owner gate action when no proof is recorded', () => {
    const registry = assignedRegistry()
    expect(() =>
      approveProofException({
        registryDir: registry,
        itemId: 'F-001',
        by: 'Dana',
        targetDifference: 'new wording',
      }),
    ).toThrow(/no proof record/)
    expect(() =>
      approveProofInapplicability({
        registryDir: registry,
        itemId: 'F-001',
        by: 'Dana',
        tier: 'tier0',
      }),
    ).toThrow(/no proof record/)
    expect(() =>
      approveLeannessBreach({ registryDir: registry, itemId: 'F-001', by: 'Dana' }),
    ).toThrow(/no proof record/)
    expect(() => confirmItemDone({ registryDir: registry, itemId: 'F-001', by: 'Dana' })).toThrow(
      /no proof record/,
    )
  })

  it('refuses final confirmation while the criteria gate fails, even with complete proof', () => {
    const registry = tempRegistry()
    savePortItem(
      registry,
      item({
        id: 'F-001',
        criteria: undefined,
        proof: returnedProof({
          exceptions: [],
          leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 1 },
        }),
      }),
    )
    // The stored proof is agent-shaped (no confirmation); strip is a return rule, so
    // remove the forged confirmation the fixture carries by hand first.
    const stored = findPortItem(registry, 'F-001') as PortItem
    savePortItem(registry, {
      ...stored,
      proof: { ...(stored.proof as ProofRecord), ownerConfirmation: undefined },
    })
    expect(() => confirmItemDone({ registryDir: registry, itemId: 'F-001', by: 'Dana' })).toThrow(
      /acceptance criteria are not recorded/,
    )
  })
})
