import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PortItem, ProofRecord } from '../../shared/contracts.ts'
import type { GenericProposal } from '../../shared/proposal.ts'
import { ownerInapplicabilityGateRecord } from '../../testing/inapplicability-fixture.ts'
import { normalizedLeannessFixture } from '../../testing/leanness-fixture.ts'
import { assignQueuedItem, enqueueItem } from '../queue/store.ts'
import { findPortItem, savePortItem } from '../registry/items.ts'
import { acceptMappingProposal } from '../registry/mapping.ts'
import { writeProposalFixture } from '../review/fixture.test-utils.ts'
import { proofBlockers } from '../status/engine.ts'
import { deriveBoardState } from './derive.ts'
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
  const dir = mkdtempSync(join(tmpdir(), 'atlas-board-'))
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
  it('records proof, strips forged owner approvals, and lands in being checked', () => {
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
    expect(deriveBoardState(saved, undefined).column).toBe('being-checked')
    expect(events(registry)).toContain('board.returned')
    expect(events(registry)).toContain('agent-a')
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
  function returnedRegistry(): string {
    const registry = assignedRegistry()
    recordAgentReturn({
      registryDir: registry,
      itemId: 'F-001',
      by: 'agent-a',
      proof: returnedProof(),
      expectedCriteriaRevision: 1,
      now: () => new Date(LATER),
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
            rationale: 'a library repository has no user-facing capability layer',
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
            rationale: 'a library repository has no user-facing capability layer',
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
    for (const evidence of ['src/ask.ts', 'nexuus-bot:File/src/ask.ts']) {
      const registry = tempRegistry()
      savePortItem(registry, item({ id: 'F-001', sourceNodeIds: ['agent-desk:File/src/ask.py'] }))
      const content = {
        itemId: 'F-001',
        conformance: [
          {
            tier: 'tier0',
            outcome: 'genuinely-not-applicable',
            sourcePointer: 'agent-desk:File/src/ask.py',
            rationale: 'the repository has no UI and produces no Tier 0 capabilities',
            inapplicability: {
              basis: 'no-capability-layer',
              evidence: [evidence],
            },
            evidence: [evidence],
          },
          ...(['tier1', 'tier2', 'tier3'] as const).map((tier) => ({
            tier,
            outcome: 'matched' as const,
            sourcePointer: `agent-desk:${tier}`,
            targetPointer: `nexuus-bot:${tier}`,
            evidence: [`agent-desk:${tier}`],
          })),
        ],
      }
      const path = writeProposalFixture(join(registry, '.atlas'), {
        runId: 'run-1',
        id: 'P-001',
        kind: 'ports_to',
        item: 'F-001',
        createdAt: ISO,
        targetEvidence: ['src/ask.ts', 'nexuus-bot:File/src/ask.ts'],
        content,
      })
      const proposal = JSON.parse(readFileSync(path, 'utf8')) as GenericProposal
      acceptMappingProposal({ registryDir: registry, proposal })
      acceptMappingProposal({ registryDir: registry, proposal })
      const saved = findPortItem(registry, 'F-001')
      expect(saved?.mappingEvidence).toEqual(expect.arrayContaining([evidence]))
      const approved = approveProofInapplicability({
        registryDir: registry,
        itemId: 'F-001',
        by: 'Dana',
        tier: 'tier0',
      })
      expect(approved.proof?.tiers.find((entry) => entry.tier === 'tier0')?.approver).toBe('Dana')
    }
  })

  it('approves seeded item evidence grounded in pinned source files or derived file pointers and refuses absent files', () => {
    const root = mkdtempSync(join(tmpdir(), 'atlas-board-workspace-'))
    dirs.push(root)
    const registry = join(root, 'registry')
    mkdirSync(join(registry, 'items'), { recursive: true })
    mkdirSync(join(root, 'source', 'src'), { recursive: true })
    writeFileSync(join(root, 'source', 'src', 'ask.py'), 'def ask():\n    return 1\n', 'utf8')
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
          rationale: 'the repository has no UI and produces no Tier 0 capabilities',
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
    expect(deriveBoardState(checking, undefined).column).toBe('being-checked')
    const done = confirmItemDone({
      registryDir: registry,
      itemId: 'F-001',
      by: 'Dana',
      now: () => new Date(LATER),
    })
    expect(done.proof?.ownerConfirmation).toEqual({ by: 'Dana', at: LATER })
    expect(deriveBoardState(done, undefined).column).toBe('done')
    expect(events(registry)).toContain('board.doneConfirmed')
    // Confirming again refuses instead of overwriting who confirmed.
    expect(() => confirmItemDone({ registryDir: registry, itemId: 'F-001', by: 'owner' })).toThrow(
      /already confirmed/,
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
