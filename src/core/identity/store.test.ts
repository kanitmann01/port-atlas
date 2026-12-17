import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProofRecord } from '../../shared/contracts.ts'
import {
  approveLeannessBreach,
  approveProofException,
  confirmItemDone,
  recordAgentReturn,
} from '../board/store.ts'
import { approveCriteria, saveCriteriaDraft, waiveAdvisorNote } from '../criteria/store.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { EventLog } from '../events/log.ts'
import { proofDigest } from '../proof/digest.ts'
import { assignQueuedItem, enqueueItem } from '../queue/store.ts'
import { savePortItem } from '../registry/items.ts'
import { proofBlockers } from '../status/engine.ts'
import {
  addIdentity,
  annotateEvent,
  authorizeAction,
  grantDelegation,
  IDENTITIES_FILE,
  identityStoreSchema,
  loadEventAnnotations,
  loadIdentityStore,
  revokeDelegation,
  setWorkspaceClassification,
} from './store.ts'

const dirs: string[] = []
const ISO = '2026-12-13T00:00:00.000Z'

function tempRegistry(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-identity-'))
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

function configured(): string {
  const registry = tempRegistry()
  addIdentity({ registryDir: registry, id: 'delegate-dana', kind: 'delegated-operator' })
  addIdentity({ registryDir: registry, id: 'agent-a', kind: 'agent' })
  addIdentity({ registryDir: registry, id: 'validator', kind: 'validation' })
  grantDelegation({
    registryDir: registry,
    to: 'delegate-dana',
    scopes: ['criteria.prepare', 'criteria.disposition', 'proposal.review', 'exception.approve'],
    evidenceRevision: 'criteria:1',
    validFrom: '2026-12-01T00:00:00.000Z',
    validUntil: '2026-12-31T00:00:00.000Z',
  })
  return registry
}

const criterion = {
  id: 'zoom-follows-pointer',
  tier: 'tier2' as const,
  currentBehaviour: 'Zoom centres on the canvas centre',
  expectedBehaviour: 'Zoom centres on the pointer',
  evidence: ['agent-desk:File/zoom.py'],
}

function item(registry: string, withProof = false): void {
  savePortItem(registry, {
    schemaVersion: 1,
    id: 'F-001',
    title: 'Zoom',
    area: 'Canvas',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [],
    criteria: {
      revision: 1,
      entries: [criterion],
      advisorNotes: [],
      approval: { revision: 1, by: 'owner', at: ISO },
    },
    ...(withProof
      ? {
          proof: {
            behaviourChecks: [
              { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-1' },
            ],
            tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
              tier,
              outcome: 'matched' as const,
              sourcePointer: `agent-desk:${tier}`,
              targetPointer: `nexuus-bot:${tier}`,
            })),
            exceptions: [
              {
                tier: 'tier2' as const,
                sourceBehaviour: 'old wording',
                targetDifference: 'new wording',
                reason: 'localise',
              },
            ],
            leanness: { singleUseHelpers: ['zoom-helper'], productionLoc: 10, testLoc: 5 },
          } satisfies ProofRecord,
        }
      : {}),
  })
}

function assigned(registry: string): void {
  enqueueItem({ registryDir: registry, itemId: 'F-001', now: () => new Date(ISO) })
  assignQueuedItem({
    registryDir: registry,
    itemId: 'F-001',
    agentId: 'agent-a',
    sourcePath: join(registry, 'source'),
    targetPath: join(registry, 'target'),
    now: () => new Date(ISO),
  })
  recordAgentReturn({
    registryDir: registry,
    itemId: 'F-001',
    by: 'agent-a',
    identity: 'agent-a',
    proof: {
      behaviourChecks: [{ kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-1' }],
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
    },
    expectedCriteriaRevision: 1,
    now: () => new Date(ISO),
  })
}

describe('the identity store and delegation grants', () => {
  it('defaults to one local-first owner identity when no file exists', () => {
    const registry = tempRegistry()
    const store = loadIdentityStore(registry)
    expect(store.workspaceClassification).toBe('production')
    expect(store.ownerIdentityId).toBe('owner')
    expect(store.identities).toEqual([{ id: 'owner', kind: 'owner', displayName: 'Owner' }])
    expect(store.delegations).toEqual([])
  })

  it('stores identities, grants, validation and revocation with schema validation', () => {
    const registry = configured()
    const store = loadIdentityStore(registry)
    expect(store.identities.map((entry) => `${entry.id}:${entry.kind}`)).toEqual([
      'owner:owner',
      'delegate-dana:delegated-operator',
      'agent-a:agent',
      'validator:validation',
    ])
    expect(store.delegations[0]).toMatchObject({
      id: 'DG-001',
      from: 'owner',
      to: 'delegate-dana',
      evidenceRevision: 'criteria:1',
      scopes: ['criteria.prepare', 'criteria.disposition', 'proposal.review', 'exception.approve'],
    })
    const revoked = revokeDelegation(registry, 'DG-001')
    expect(revoked.revokedAt).toBeTruthy()
    expect(loadIdentityStore(registry).delegations[0]?.revokedAt).toBe(revoked.revokedAt)
  })

  it('refuses a store with duplicate owners and grants to non-delegates', () => {
    expect(
      identityStoreSchema.safeParse({
        schemaVersion: 1,
        workspaceClassification: 'production',
        ownerIdentityId: 'owner',
        identities: [
          { id: 'owner', kind: 'owner' },
          { id: 'owner2', kind: 'owner' },
        ],
        delegations: [],
      }).success,
    ).toBe(false)
    expect(
      identityStoreSchema.safeParse({
        schemaVersion: 1,
        workspaceClassification: 'production',
        ownerIdentityId: 'owner',
        identities: [
          { id: 'owner', kind: 'owner' },
          { id: 'agent-a', kind: 'agent' },
        ],
        delegations: [
          {
            id: 'DG-001',
            from: 'owner',
            to: 'agent-a',
            scopes: ['criteria.prepare'],
            validFrom: ISO,
            evidenceRevision: 'rev-1',
          },
        ],
      }).success,
    ).toBe(false)
    const registry = tempRegistry()
    mkdirSync(registry, { recursive: true })
    writeFileSync(join(registry, IDENTITIES_FILE), '{"schemaVersion":1,"identities":[]}\n')
    expect(() => loadIdentityStore(registry)).toThrow(/identity store/)
  })
})

function refusal(fn: () => unknown): AtlasError {
  try {
    fn()
  } catch (error) {
    if (error instanceof AtlasError) return error
    throw error
  }
  throw new Error('expected an AtlasError refusal')
}

describe('gate authority by identity kind', () => {
  it('lets the owner ratify, lets a delegated operator prepare only within an active grant, and refuses final gates', () => {
    const registry = configured()
    const owner = authorizeAction({
      registryDir: registry,
      identity: 'owner',
      action: 'done.confirm',
    })
    expect(owner).toMatchObject({
      identityId: 'owner',
      identityKind: 'owner',
      delegatedAuthority: null,
    })
    const prepared = authorizeAction({
      registryDir: registry,
      identity: 'delegate-dana',
      action: 'criteria.prepare',
      now: new Date('2026-12-13T00:00:00.000Z'),
    })
    expect(prepared).toMatchObject({
      identityId: 'delegate-dana',
      identityKind: 'delegated-operator',
      delegatedAuthority: 'DG-001',
      evidenceRevision: 'criteria:1',
      validationOnly: false,
    })
    const final = refusal(() =>
      authorizeAction({
        registryDir: registry,
        identity: 'delegate-dana',
        action: 'exception.approve',
        now: new Date('2026-12-13T00:00:00.000Z'),
      }),
    )
    expect(final.code).toBe(ATLAS_CODES.identityOwnerRequired)
    const outOfScope = refusal(() =>
      authorizeAction({
        registryDir: registry,
        identity: 'delegate-dana',
        action: 'item.edit',
        now: new Date('2026-12-13T00:00:00.000Z'),
      }),
    )
    expect(outOfScope.code).toBe(ATLAS_CODES.identityDelegationRequired)
    const expired = refusal(() =>
      authorizeAction({
        registryDir: registry,
        identity: 'delegate-dana',
        action: 'criteria.prepare',
        now: new Date('2027-01-01T00:00:00.000Z'),
      }),
    )
    expect(expired.code).toBe(ATLAS_CODES.identityDelegationRequired)
  })

  it('refuses a free by claiming owner from a non-owner identity and refuses agent approvals', () => {
    const registry = configured()
    const spoof = refusal(() =>
      authorizeAction({
        registryDir: registry,
        identity: 'delegate-dana',
        action: 'criteria.prepare',
        by: 'owner',
        now: new Date('2026-12-13T00:00:00.000Z'),
      }),
    )
    expect(spoof.code).toBe(ATLAS_CODES.identitySpoofRefused)
    const agentReturn = authorizeAction({
      registryDir: registry,
      identity: 'agent-a',
      action: 'board.return',
    })
    expect(agentReturn).toMatchObject({ identityId: 'agent-a', identityKind: 'agent' })
    for (const action of [
      'criteria.prepare',
      'proposal.review',
      'exception.approve',
      'done.confirm',
    ] as const) {
      expect(
        refusal(() => authorizeAction({ registryDir: registry, identity: 'agent-a', action })).code,
      ).toBe(ATLAS_CODES.identityDenied)
    }
  })

  it('allows validation identity simulation only in a validation-classified workspace', () => {
    const registry = configured()
    const refused = refusal(() =>
      authorizeAction({ registryDir: registry, identity: 'validator', action: 'done.confirm' }),
    )
    expect(refused.code).toBe(ATLAS_CODES.validationWorkspaceRequired)
    setWorkspaceClassification(registry, 'validation')
    const simulated = authorizeAction({
      registryDir: registry,
      identity: 'validator',
      action: 'done.confirm',
      by: 'owner',
    })
    expect(simulated).toMatchObject({
      identityId: 'validator',
      identityKind: 'validation',
      validationOnly: true,
    })
  })
})

describe('attributed core writes and stored gate metadata', () => {
  it('records delegated preparation and refuses delegated final approval, then owner ratifies', () => {
    const registry = configured()
    item(registry)
    const drafted = saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-001',
      expectedRevision: 1,
      identity: 'delegate-dana',
      entries: [criterion],
      advisorNotes: [{ id: 'note-1', text: 'watch pan' }],
      now: () => new Date('2026-12-13T00:00:00.000Z'),
    })
    expect(drafted.criteria?.revision).toBe(2)
    const waived = waiveAdvisorNote({
      registryDir: registry,
      itemId: 'F-001',
      expectedRevision: 2,
      noteId: 'note-1',
      by: 'delegate-dana',
      identity: 'delegate-dana',
      reason: 'covered elsewhere',
      now: () => new Date('2026-12-13T01:00:00.000Z'),
    })
    expect(waived.criteria?.advisorNotes[0]?.disposition).toMatchObject({
      kind: 'waived',
      by: 'delegate-dana',
      gateRecord: {
        identityId: 'delegate-dana',
        identityKind: 'delegated-operator',
        delegatedAuthority: 'DG-001',
        evidenceRevision: 'criteria:1',
        decision: 'advisor note waived',
        criteriaRevision: 3,
      },
    })
    const denied = refusal(() =>
      approveCriteria({
        registryDir: registry,
        itemId: 'F-001',
        expectedRevision: 3,
        by: 'delegate-dana',
        identity: 'delegate-dana',
      }),
    )
    expect(denied.code).toBe(ATLAS_CODES.identityOwnerRequired)
    const approved = approveCriteria({
      registryDir: registry,
      itemId: 'F-001',
      expectedRevision: 3,
      by: 'owner',
      identity: 'owner',
      now: () => new Date('2026-12-13T02:00:00.000Z'),
    })
    expect(approved.criteria?.approval).toMatchObject({
      revision: 3,
      by: 'owner',
      gateRecord: {
        identityId: 'owner',
        identityKind: 'owner',
        decision: 'criteria approved',
        criteriaRevision: 3,
      },
    })
    const events = new EventLog(join(registry, 'events.jsonl')).read()
    expect(events.find((event) => event.kind === 'criteria.waived')).toMatchObject({
      actor: 'delegate-dana',
      identityId: 'delegate-dana',
      identityKind: 'delegated-operator',
      delegatedAuthority: 'DG-001',
      evidenceRevision: 'criteria:1',
      decision: 'advisor note waived',
    })
    expect(events.find((event) => event.kind === 'criteria.approved')).toMatchObject({
      actor: 'owner',
      identityId: 'owner',
      identityKind: 'owner',
      decision: 'criteria approved',
    })
  })

  it('keeps the proof digest unchanged across attributed approvals and excludes gateRecord', () => {
    const registry = configured()
    item(registry)
    assigned(registry)
    const itemAfterReturn = JSON.parse(
      readFileSync(join(registry, 'items', 'F-001.json'), 'utf8'),
    ) as { proof: ProofRecord }
    const digestBefore = proofDigest(itemAfterReturn.proof)

    const delegated = refusal(() =>
      approveProofException({
        registryDir: registry,
        itemId: 'F-001',
        by: 'delegate-dana',
        identity: 'delegate-dana',
        targetDifference: 'new wording',
      }),
    )
    expect(delegated.code).toBe(ATLAS_CODES.identityOwnerRequired)

    const exception = approveProofException({
      registryDir: registry,
      itemId: 'F-001',
      by: 'owner',
      identity: 'owner',
      targetDifference: 'new wording',
      now: () => new Date('2026-12-13T02:00:00.000Z'),
    })
    expect(exception.proof?.exceptions[0]).toMatchObject({
      approver: 'owner',
      gateRecord: {
        identityId: 'owner',
        identityKind: 'owner',
        decision: 'exception approved',
      },
    })
    expect(proofDigest(exception.proof as ProofRecord)).toBe(digestBefore)

    const leanness = approveLeannessBreach({
      registryDir: registry,
      itemId: 'F-001',
      by: 'owner',
      identity: 'owner',
      now: () => new Date('2026-12-13T03:00:00.000Z'),
    })
    expect(leanness.proof?.leanness).toMatchObject({
      breachApprover: 'owner',
      gateRecord: { identityId: 'owner', decision: 'leanness breach approved' },
    })
    expect(proofDigest(leanness.proof as ProofRecord)).toBe(digestBefore)
    const confirmed = confirmItemDone({
      registryDir: registry,
      itemId: 'F-001',
      by: 'owner',
      identity: 'owner',
      now: () => new Date('2026-12-13T04:00:00.000Z'),
    })
    expect(confirmed.proof?.ownerConfirmation).toMatchObject({
      by: 'owner',
      at: '2026-12-13T04:00:00.000Z',
      gateRecord: { identityId: 'owner', decision: 'done confirmed' },
    })
    expect(proofDigest(confirmed.proof as ProofRecord)).toBe(digestBefore)
    expect(proofBlockers(confirmed.proof as ProofRecord)).toEqual([])
  })

  it('marks validation-workspace simulation validation-only and completes the full workflow', () => {
    const registry = configured()
    setWorkspaceClassification(registry, 'validation')
    item(registry)
    saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-001',
      expectedRevision: 1,
      identity: 'validator',
      entries: [criterion],
      now: () => new Date(ISO),
    })
    const approved = approveCriteria({
      registryDir: registry,
      itemId: 'F-001',
      expectedRevision: 2,
      by: 'validator',
      identity: 'validator',
      now: () => new Date('2026-12-13T01:00:00.000Z'),
    })
    expect(approved.criteria?.approval?.gateRecord).toMatchObject({
      identityId: 'validator',
      identityKind: 'validation',
      validationOnly: true,
    })
    const events = new EventLog(join(registry, 'events.jsonl')).read()
    expect(events.find((event) => event.kind === 'criteria.drafted')).toMatchObject({
      actor: 'validator',
      identityId: 'validator',
      identityKind: 'validation',
      validationOnly: true,
    })
    expect(events.find((event) => event.kind === 'criteria.approved')).toMatchObject({
      validationOnly: true,
      decision: 'criteria approved',
    })
  })
})

describe('non-destructive historical proxy annotations', () => {
  it('annotates historical owner-recorded proxy approvals and proxy actors without editing old lines', () => {
    const registry = tempRegistry()
    const logPath = join(registry, 'events.jsonl')
    const historical = {
      kind: 'criteria.approved',
      subjectId: 'F-012',
      actor: 'owner',
      time: '2026-12-01T00:00:00.000Z',
      after: { revision: 1, by: 'mig2-operator-proxy', at: '2026-12-01T00:00:00.000Z' },
    }
    const live = {
      kind: 'board.returned',
      subjectId: 'F-001',
      actor: 'opencode-live166',
      time: '2026-12-02T00:00:00.000Z',
    }
    writeFileSync(logPath, `${JSON.stringify(historical)}\n${JSON.stringify(live)}\n`)
    const before = readFileSync(logPath, 'utf8')
    const events = new EventLog(logPath).read()
    const rules = loadEventAnnotations(registry)
    const first = annotateEvent(events[0] as never, 0, rules)
    expect(first).toEqual([
      expect.objectContaining({
        kind: 'proxy-action',
        derived: true,
        proxyActors: ['mig2-operator-proxy'],
        recordedActor: 'owner',
      }),
    ])
    expect(first[0]?.message).toContain('not human owner ratification')
    expect(annotateEvent(events[1] as never, 1, rules)[0]).toMatchObject({
      kind: 'proxy-action',
      proxyActors: ['opencode-live166'],
    })
    expect(readFileSync(logPath, 'utf8')).toBe(before)
  })

  it('merges separately stored annotation rules matched by index or fields', () => {
    const registry = tempRegistry()
    writeFileSync(
      join(registry, 'event-annotations.json'),
      JSON.stringify({
        schemaVersion: 1,
        annotations: [
          {
            id: 'note-1',
            match: { kind: 'review.accepted', subjectId: 'run-1/P-001' },
            kind: 'recorded',
            message: 'Proxy acceptance disclosed on issue #190',
          },
        ],
      }),
    )
    const rules = loadEventAnnotations(registry)
    expect(rules).toHaveLength(1)
    const annotated = annotateEvent(
      {
        kind: 'review.accepted',
        subjectId: 'run-1/P-001',
        actor: 'owner',
        time: ISO,
      },
      0,
      rules,
    )
    expect(annotated).toEqual([
      {
        kind: 'recorded',
        derived: false,
        message: 'Proxy acceptance disclosed on issue #190',
      },
    ])
  })
})
