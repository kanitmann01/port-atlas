import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PortItem, ProofRecord } from '../../shared/contracts.ts'
import { verifiedProofFixture } from '../../testing/acceptance-fixture.ts'
import { migrateLegacyProofQualification } from '../board/qualification.ts'
import {
  approveLeannessBreach,
  approveProofException,
  confirmItemDone,
  recordAgentReturn,
} from '../board/store.ts'
import { criteriaGate } from '../criteria/gate.ts'
import {
  approveCriteria,
  attachAdvisorNotes,
  convertAdvisorNote,
  saveCriteriaDraft,
  waiveAdvisorNote,
} from '../criteria/store.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { EventLog } from '../events/log.ts'
import { proofDigest } from '../proof/digest.ts'
import { assignQueuedItem, enqueueItem } from '../queue/store.ts'
import { loadFeatures } from '../registry/features.ts'
import { loadFlows, saveFlow } from '../registry/flows.ts'
import { recordItemSkip } from '../registry/item-writes.ts'
import { findPortItem, savePortItem } from '../registry/items.ts'
import { rejectedMappingSignatures } from '../registry/mapping.ts'
import { rejectedMiningSignatures } from '../registry/mining.ts'
import { ontologyApprovalBlocker, readOntology } from '../registry/ontology.ts'
import { decideProposal, reviewQueue } from '../review/decide.ts'
import { reviewWorkspace, writeProposalFixture } from '../review/fixture.test-utils.ts'
import { deriveStatus, proofBlockers } from '../status/engine.ts'
import {
  addIdentity,
  annotateEvent,
  authorizeAction,
  ensureIdentityStore,
  grantDelegation,
  IDENTITIES_FILE,
  identityStoreSchema,
  loadEventAnnotations,
  loadIdentityStore,
  revokeDelegation,
  setWorkspaceClassification,
  verifyIdentityCredential,
  verifyOwnerCredential,
} from './store.ts'

const dirs: string[] = []
const ownerCredentials = new Map<string, string>()
const ISO = '2026-12-13T00:00:00.000Z'

function ownerCredentialFor(registry: string): string {
  const known = ownerCredentials.get(registry)
  if (known !== undefined) return known
  const ensured = ensureIdentityStore(registry)
  if (ensured.ownerCredential === undefined) throw new Error('no owner credential created')
  ownerCredentials.set(registry, ensured.ownerCredential)
  return ensured.ownerCredential
}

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
  const credential = ownerCredentialFor(registry)
  addIdentity({
    registryDir: registry,
    credential,
    id: 'delegate-dana',
    kind: 'delegated-operator',
  })
  addIdentity({ registryDir: registry, credential, id: 'agent-a', kind: 'agent' })
  addIdentity({ registryDir: registry, credential, id: 'validator', kind: 'validation' })
  grantDelegation({
    registryDir: registry,
    credential,
    to: 'delegate-dana',
    scopes: ['criteria.prepare', 'criteria.disposition', 'proposal.review', 'item.edit'],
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
  if (withProof) {
    migrateLegacyProofQualification({
      registryDir: registry,
      itemId: 'F-001',
      identity: 'owner',
      by: 'owner',
    })
  }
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
  // These identity tests exercise gate attribution on a product-written
  // proof carrying both evidence gates and the qualification record.
  const stored = findPortItem(registry, 'F-001') as PortItem
  if (stored.proof !== undefined && stored.criteria !== undefined) {
    savePortItem(registry, {
      ...stored,
      proof: verifiedProofFixture(registry, stored, stored.proof),
    })
  }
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
      scopes: ['criteria.prepare', 'criteria.disposition', 'proposal.review', 'item.edit'],
    })
    expect(store.identities.every((entry) => entry.credentialHash !== undefined)).toBe(true)
    const rawStore = readFileSync(join(registry, IDENTITIES_FILE), 'utf8')
    expect(rawStore).toContain('credentialHash')
    expect(rawStore).not.toContain(ownerCredentialFor(registry))
    const revoked = revokeDelegation(registry, 'DG-001', ownerCredentialFor(registry))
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
        action: 'board.return',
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
    setWorkspaceClassification(registry, 'validation', ownerCredentialFor(registry))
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

  it('marks validation-workspace simulation validation-only and never qualifies production approval', () => {
    const registry = configured()
    const ownerCredential = ownerCredentialFor(registry)
    savePortItem(registry, {
      schemaVersion: 1,
      id: 'F-001',
      title: 'Zoom',
      area: 'Canvas',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/zoom.py'],
      links: [],
      tickets: [],
    })
    setWorkspaceClassification(registry, 'validation', ownerCredential, {
      evidence: 'owner validation replay',
      now: new Date('2026-12-12T00:00:00.000Z'),
    })
    saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-001',
      expectedRevision: 0,
      identity: 'validator',
      entries: [criterion],
      now: () => new Date(ISO),
    })
    const approved = approveCriteria({
      registryDir: registry,
      itemId: 'F-001',
      expectedRevision: 1,
      by: 'validator',
      identity: 'validator',
      now: () => new Date('2026-12-13T01:00:00.000Z'),
    })
    expect(approved.criteria?.approval?.gateRecord).toMatchObject({
      identityId: 'validator',
      identityKind: 'validation',
      validationOnly: true,
      workspaceClassification: 'validation',
      classificationEvidence: 'owner validation replay',
    })
    expect(criteriaGate(approved.criteria).passes).toBe(false)
    expect(criteriaGate(approved.criteria).blockers.join(' ')).toContain('validation-only')
    setWorkspaceClassification(registry, 'production', ownerCredential)
    const itemAfter = JSON.parse(readFileSync(join(registry, 'items', 'F-001.json'), 'utf8')) as {
      criteria?: Parameters<typeof criteriaGate>[0]
    }
    // Production item bytes stayed untouched; validation criteria live only in the overlay.
    expect(itemAfter.criteria).toBeUndefined()
    expect(criteriaGate(itemAfter.criteria).passes).toBe(false)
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

describe('credential binding and owner-only administration', () => {
  it('requires a matching credential and hashes it in the store, refusing unverified admin', () => {
    const registry = tempRegistry()
    const ensured = ensureIdentityStore(registry)
    const credential = ensured.ownerCredential
    expect(credential).toBeTruthy()
    expect(readFileSync(join(registry, IDENTITIES_FILE), 'utf8')).not.toContain(credential ?? '')
    expect(
      verifyIdentityCredential({ registryDir: registry, identityId: 'owner', credential }),
    ).toMatchObject({ id: 'owner', kind: 'owner' })
    expect(
      refusal(() => verifyIdentityCredential({ registryDir: registry, identityId: 'owner' })).code,
    ).toBe(ATLAS_CODES.identityCredentialRequired)
    expect(
      refusal(() =>
        verifyIdentityCredential({
          registryDir: registry,
          identityId: 'owner',
          credential: 'wrong',
        }),
      ).code,
    ).toBe(ATLAS_CODES.identityCredentialInvalid)
    expect(refusal(() => verifyOwnerCredential(loadIdentityStore(registry), undefined)).code).toBe(
      ATLAS_CODES.identityCredentialRequired,
    )
    expect(
      refusal(() =>
        addIdentity({ registryDir: registry, credential: 'wrong', id: 'x', kind: 'agent' }),
      ).code,
    ).toBe(ATLAS_CODES.identityCredentialInvalid)
    const added = addIdentity({
      registryDir: registry,
      credential: credential ?? '',
      id: 'agent-a',
      kind: 'agent',
    })
    expect('credential' in added).toBe(true)
    expect(readFileSync(join(registry, IDENTITIES_FILE), 'utf8')).not.toContain(added.credential)
    expect(
      refusal(() =>
        addIdentity({
          registryDir: registry,
          credential: added.credential,
          id: 'agent-b',
          kind: 'agent',
        }),
      ).code,
    ).toBe(ATLAS_CODES.identityOwnerRequired)
    expect(
      refusal(() =>
        grantDelegation({
          registryDir: registry,
          credential: credential ?? '',
          to: 'agent-a',
          scopes: ['criteria.prepare'],
          evidenceRevision: 'rev-1',
        }),
      ).code,
    ).toBe(ATLAS_CODES.identityInvalid)
    expect(() => setWorkspaceClassification(registry, 'validation', 'wrong')).toThrow(
      /owner credential/,
    )
  })

  it('refuses owner-only grant scopes in the schema and function', () => {
    const registry = configured()
    const credential = ownerCredentialFor(registry)
    expect(
      refusal(() =>
        grantDelegation({
          registryDir: registry,
          credential,
          to: 'delegate-dana',
          scopes: ['done.confirm'],
          evidenceRevision: 'rev-9',
        }),
      ).code,
    ).toBe(ATLAS_CODES.identityInvalid)
    const store = loadIdentityStore(registry)
    expect(
      identityStoreSchema.safeParse({
        ...store,
        delegations: [
          {
            id: 'DG-999',
            from: 'owner',
            to: 'delegate-dana',
            scopes: ['done.confirm'],
            validFrom: '2026-12-01T00:00:00.000Z',
            evidenceRevision: 'rev-9',
          },
        ],
      }).success,
    ).toBe(false)
  })
})

describe('validation ontology acceptance', () => {
  it('marks ontology acceptance validation-only with classification metadata and never qualifies production', () => {
    const workspace = reviewWorkspace()
    dirs.push(workspace.root)
    const credential = ownerCredentialFor(workspace.registryDir)
    addIdentity({
      registryDir: workspace.registryDir,
      credential,
      id: 'validator',
      kind: 'validation',
    })
    setWorkspaceClassification(workspace.registryDir, 'validation', credential, {
      evidence: 'owner ontology replay',
    })
    writeProposalFixture(workspace.cacheDir, {
      runId: 'run-ontology',
      id: 'P-001',
      kind: 'ontology',
      createdAt: ISO,
      validationOnly: true,
      types: [{ name: 'Screen', definition: 'A product surface' }],
      relations: [],
    })
    const result = decideProposal(
      {
        cacheDir: workspace.cacheDir,
        registryDir: workspace.registryDir,
        eventLog: workspace.eventLog,
        identity: 'validator',
      },
      'run-ontology/P-001',
      { action: 'accept' },
    )
    expect(result.decision).toBe('accepted')
    const ontology = readOntology(workspace.registryDir)
    expect(ontology?.approval.gateRecord).toMatchObject({
      identityId: 'validator',
      identityKind: 'validation',
      validationOnly: true,
      workspaceClassification: 'validation',
      classificationEvidence: 'owner ontology replay',
      decision: 'accepted',
    })
    expect(ontologyApprovalBlocker(ontology as never)).toContain('validation-only')
    setWorkspaceClassification(workspace.registryDir, 'production', credential)
    expect(ontologyApprovalBlocker(readOntology(workspace.registryDir) as never)).toContain(
      'validation-only',
    )
    expect(() =>
      decideProposal(
        {
          cacheDir: workspace.cacheDir,
          registryDir: workspace.registryDir,
          eventLog: workspace.eventLog,
          identity: 'owner',
        },
        'run-ontology/P-001',
        { action: 'accept' },
      ),
    ).toThrow('Unknown proposal: run-ontology/P-001')
  })
})

describe('delegated advisor acceptance atomicity', () => {
  it('preauthorizes criteria attach before appending the review event, leaving no incomplete decision', () => {
    const workspace = reviewWorkspace()
    dirs.push(workspace.root)
    const owner = ownerCredentialFor(workspace.registryDir)
    const delegate = addIdentity({
      registryDir: workspace.registryDir,
      credential: owner,
      id: 'delegate-dana',
      kind: 'delegated-operator',
    })
    grantDelegation({
      registryDir: workspace.registryDir,
      credential: owner,
      to: 'delegate-dana',
      scopes: ['proposal.review'],
      evidenceRevision: 'criteria:1',
    })
    savePortItem(workspace.registryDir, {
      schemaVersion: 1,
      id: 'F-900',
      title: 'Advisor target',
      area: 'Ask',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/ask.py'],
      links: [],
      tickets: [],
      criteria: { revision: 1, entries: [criterion], advisorNotes: [] },
    })
    const advisorDir = join(workspace.cacheDir, 'proposals', 'advisor', 'run-advisor')
    mkdirSync(advisorDir, { recursive: true })
    writeFileSync(
      join(advisorDir, 'P-001.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'P-001',
        runId: 'run-advisor',
        kind: 'advisor',
        item: 'F-900',
        module: 'ask',
        slice: 'advisor:F-900',
        notes: [{ id: 'note-new', text: 'new risk' }],
        sourceEvidence: ['advisor:agent-desk:File/ask.py'],
        rationale: 'risk',
        quotedExcerpts: ['def ask():'],
        decision: 'pending',
        createdAt: ISO,
      }),
    )
    expect(
      refusal(() =>
        decideProposal(
          {
            cacheDir: workspace.cacheDir,
            registryDir: workspace.registryDir,
            eventLog: workspace.eventLog,
            identity: 'delegate-dana',
          },
          'run-advisor/P-001',
          { action: 'accept' },
        ),
      ).code,
    ).toBe(ATLAS_CODES.identityDelegationRequired)
    expect(workspace.eventLog.read()).toEqual([])
    expect(delegate.credential.length).toBeGreaterThan(10)
  })
})

describe('validation-only state never escapes into production', () => {
  it('ignores validation skip, review decisions, side effects and advisor notes after reclassification', () => {
    const workspace = reviewWorkspace()
    dirs.push(workspace.root)
    const credential = ownerCredentialFor(workspace.registryDir)
    addIdentity({
      registryDir: workspace.registryDir,
      credential,
      id: 'validator',
      kind: 'validation',
    })
    savePortItem(workspace.registryDir, {
      schemaVersion: 1,
      id: 'F-900',
      title: 'Validation target',
      area: 'Ask',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/ask.py'],
      links: [],
      tickets: [],
      criteria: {
        revision: 1,
        entries: [criterion],
        advisorNotes: [],
        approval: { revision: 1, by: 'owner', at: ISO },
      },
    })
    setWorkspaceClassification(workspace.registryDir, 'validation', credential)

    recordItemSkip({
      registryDir: workspace.registryDir,
      itemId: 'F-900',
      decisionRef: 'adr-validation',
      by: 'validator',
      identity: 'validator',
    })
    const skippedItem = findPortItem(workspace.registryDir, 'F-900')
    expect(skippedItem?.decisionRefs).toContain('adr-validation')
    expect(skippedItem?.decisionRefRecords?.[0]).toMatchObject({
      decisionRef: 'adr-validation',
      validationOnly: true,
    })

    const featureEntry = {
      tier: 'tier2',
      title: 'Validation panel',
      area: 'ask',
      sourceNodeIds: ['agent-desk:File/ask.py'],
      evidence: ['agent-desk:File/ask.py:1'],
      confidence: 0.7,
    }
    writeProposalFixture(workspace.cacheDir, {
      runId: 'run-v',
      id: 'P-001',
      kind: 'feature',
      createdAt: ISO,
      validationOnly: true,
      content: { entries: [featureEntry] },
    })
    const rejectEntry = { ...featureEntry, title: 'Rejected validation panel' }
    writeProposalFixture(workspace.cacheDir, {
      runId: 'run-v',
      id: 'P-004',
      kind: 'feature',
      createdAt: ISO,
      validationOnly: true,
      content: { entries: [rejectEntry] },
    })
    const mappingContent = {
      itemId: 'F-900',
      conformance: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
        tier,
        outcome: tier === 'tier1' ? ('excepted' as const) : ('matched' as const),
        sourcePointer: `agent-desk:${tier}`,
        ...(tier === 'tier1' ? {} : { targetPointer: `nexuus-bot:${tier}` }),
        ...(tier === 'tier1' ? { targetPointer: 'nexuus-bot:tier1' } : {}),
        evidence: [`agent-desk:${tier}`],
      })),
      exceptions: [
        {
          tier: 'tier1',
          sourceBehaviour: 'old',
          targetDifference: 'new',
          reason: 'localise',
        },
      ],
      trackedBy: [{ number: 900, kind: 'pr' }],
      flows: [
        {
          id: 'validation-flow',
          name: 'Validation flow',
          steps: [
            {
              index: 1,
              text: 'Open validation panel',
              evidence: {
                repository: 'agent-desk',
                path: 'docs/PRD.md',
                startLine: 1,
                endLine: 2,
              },
            },
          ],
        },
      ],
    }
    writeProposalFixture(workspace.cacheDir, {
      runId: 'run-v',
      id: 'P-002',
      kind: 'ports_to',
      createdAt: ISO,
      item: 'F-900',
      validationOnly: true,
      content: mappingContent,
    })
    const advisorDir = join(workspace.cacheDir, 'proposals', 'advisor', 'run-v')
    mkdirSync(advisorDir, { recursive: true })
    writeFileSync(
      join(advisorDir, 'P-003.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'P-003',
        runId: 'run-v',
        kind: 'advisor',
        item: 'F-900',
        module: 'ask',
        slice: 'advisor:F-900',
        validationOnly: true,
        notes: [{ id: 'note-validation', text: 'validation risk' }],
        sourceEvidence: ['advisor:agent-desk:File/ask.py'],
        rationale: 'risk',
        quotedExcerpts: ['def ask():'],
        decision: 'pending',
        createdAt: ISO,
      }),
    )
    const options = {
      cacheDir: workspace.cacheDir,
      registryDir: workspace.registryDir,
      eventLog: workspace.eventLog,
      identity: 'validator',
    }
    expect(decideProposal(options, 'run-v/P-001', { action: 'accept' }).decision).toBe('accepted')
    expect(decideProposal(options, 'run-v/P-002', { action: 'accept' }).decision).toBe('accepted')
    expect(decideProposal(options, 'run-v/P-003', { action: 'accept' }).decision).toBe('accepted')
    expect(decideProposal(options, 'run-v/P-004', { action: 'reject' }).decision).toBe('rejected')

    expect(loadFeatures(workspace.registryDir, { includeValidationOnly: true })).toHaveLength(1)
    expect(loadFeatures(workspace.registryDir, { includeValidationOnly: true })[0]).toMatchObject({
      validationOnly: true,
    })
    expect(loadFlows(workspace.registryDir, { includeValidationOnly: true })).toHaveLength(1)
    expect(
      findPortItem(workspace.registryDir, 'F-900')?.proof?.tiers.every(
        (entry) => entry.validationOnly === true,
      ),
    ).toBe(true)
    expect(
      findPortItem(workspace.registryDir, 'F-900')?.criteria?.validationAdvisorNotes?.[0],
    ).toMatchObject({
      id: 'note-validation',
      validationOnly: true,
    })
    expect(findPortItem(workspace.registryDir, 'F-900')?.criteria?.advisorNotes).toEqual([])

    // Reclassify to production: none of the validation state counts.
    setWorkspaceClassification(workspace.registryDir, 'production', credential)
    const productionItem = findPortItem(workspace.registryDir, 'F-900')
    expect(deriveStatus(productionItem as never, []).status).not.toBe('skipped')
    expect(loadFeatures(workspace.registryDir)).toEqual([])
    expect(loadFlows(workspace.registryDir)).toEqual([])
    expect(
      rejectedMiningSignatures({ cacheDir: workspace.cacheDir, eventLog: workspace.eventLog }).size,
    ).toBe(0)
    expect(
      rejectedMappingSignatures({ cacheDir: workspace.cacheDir, eventLog: workspace.eventLog })
        .size,
    ).toBe(0)
    const queue = reviewQueue({
      cacheDir: workspace.cacheDir,
      registryDir: workspace.registryDir,
      eventLog: workspace.eventLog,
    })
    expect(queue.items).toEqual([])
    expect(queue.incomplete).toEqual([])
    expect(criteriaGate(productionItem?.criteria).pendingNotes).not.toContain('note-validation')
    // The production base item kept its original bytes: no proof or skip was written.
    expect(productionItem?.proof).toBeUndefined()
    expect(productionItem?.decisionRefs).toBeUndefined()

    // Production cannot decide validation-only proposals, and the untouched base
    // item still needs real decisions through production proposals.
    const ownerOptions = { ...options, identity: 'owner' }
    expect(() => decideProposal(ownerOptions, 'run-v/P-001', { action: 'accept' })).toThrow(
      'Unknown proposal: run-v/P-001',
    )
    expect(() => decideProposal(ownerOptions, 'run-v/P-002', { action: 'accept' })).toThrow(
      'Unknown proposal: run-v/P-002',
    )
    expect(loadFeatures(workspace.registryDir)).toEqual([])
    expect(loadFlows(workspace.registryDir)).toEqual([])
    recordItemSkip({
      registryDir: workspace.registryDir,
      itemId: 'F-900',
      decisionRef: 'adr-owner',
      by: 'owner',
      identity: 'owner',
    })
    expect(deriveStatus(findPortItem(workspace.registryDir, 'F-900') as never, []).status).toBe(
      'skipped',
    )
  })
})

describe('owner re-ratification after validation simulation', () => {
  it('leaves production proof untouched for validation gates and lets the owner ratify it', () => {
    const registry = configured()
    const credential = ownerCredentialFor(registry)
    item(registry, true)
    const beforeProof = findPortItem(registry, 'F-001')?.proof
    const itemPath = join(registry, 'items', 'F-001.json')
    const beforeBytes = readFileSync(itemPath, 'utf8')
    setWorkspaceClassification(registry, 'validation', credential)
    expect(
      approveProofException({
        registryDir: registry,
        itemId: 'F-001',
        by: 'validator',
        identity: 'validator',
        targetDifference: 'new wording',
        now: () => new Date(ISO),
      }).proof,
    ).toEqual(beforeProof)
    expect(
      approveLeannessBreach({
        registryDir: registry,
        itemId: 'F-001',
        by: 'validator',
        identity: 'validator',
        now: () => new Date(ISO),
      }).proof,
    ).toEqual(beforeProof)
    expect(
      confirmItemDone({
        registryDir: registry,
        itemId: 'F-001',
        by: 'validator',
        identity: 'validator',
        now: () => new Date(ISO),
      }).proof,
    ).toEqual(beforeProof)
    expect(readFileSync(itemPath, 'utf8')).toBe(beforeBytes)
    setWorkspaceClassification(registry, 'production', credential)
    const simulated = findPortItem(registry, 'F-001') as never as { proof: ProofRecord }
    const blockers = proofBlockers(simulated.proof).join(' ')
    expect(blockers).toContain('exception "new wording" is not approved by the owner')
    expect(blockers).toContain('unapproved leanness breach')
    expect(blockers).toContain('owner confirmation is missing')
    expect(blockers).not.toContain('validation-only')
    const ownerException = approveProofException({
      registryDir: registry,
      itemId: 'F-001',
      by: 'owner',
      identity: 'owner',
      targetDifference: 'new wording',
      now: () => new Date('2026-12-13T01:00:00.000Z'),
    })
    expect(ownerException.proof?.exceptions[0]?.gateRecord).toMatchObject({
      identityId: 'owner',
      identityKind: 'owner',
    })
    const ownerLeanness = approveLeannessBreach({
      registryDir: registry,
      itemId: 'F-001',
      by: 'owner',
      identity: 'owner',
      now: () => new Date('2026-12-13T02:00:00.000Z'),
    })
    expect(ownerLeanness.proof?.leanness?.gateRecord).toMatchObject({
      identityId: 'owner',
      identityKind: 'owner',
    })
    const afterLeanness = proofBlockers(ownerLeanness.proof as ProofRecord).join(' ')
    expect(afterLeanness).not.toContain('validation-only')
    expect(afterLeanness).toContain('owner confirmation is missing')
    const done = confirmItemDone({
      registryDir: registry,
      itemId: 'F-001',
      by: 'owner',
      identity: 'owner',
      now: () => new Date('2026-12-13T03:00:00.000Z'),
    })
    expect(done.proof?.ownerConfirmation?.gateRecord).toMatchObject({
      identityId: 'owner',
      identityKind: 'owner',
    })
    expect(
      proofBlockers(done.proof as ProofRecord, undefined, { trustedLegacyQualification: true }),
    ).toEqual([])
  })

  it('lets the owner replace validation-only ontology acceptance', () => {
    const workspace = reviewWorkspace()
    dirs.push(workspace.root)
    const credential = ownerCredentialFor(workspace.registryDir)
    addIdentity({
      registryDir: workspace.registryDir,
      credential,
      id: 'validator',
      kind: 'validation',
    })
    setWorkspaceClassification(workspace.registryDir, 'validation', credential)
    writeProposalFixture(workspace.cacheDir, {
      runId: 'run-ontology',
      id: 'P-001',
      kind: 'ontology',
      createdAt: ISO,
      validationOnly: true,
      types: [{ name: 'Screen', definition: 'A product surface' }],
      relations: [],
    })
    const options = {
      cacheDir: workspace.cacheDir,
      registryDir: workspace.registryDir,
      eventLog: workspace.eventLog,
    }
    decideProposal({ ...options, identity: 'validator' }, 'run-ontology/P-001', {
      action: 'accept',
    })
    expect(ontologyApprovalBlocker(readOntology(workspace.registryDir) as never)).toContain(
      'validation-only',
    )
    setWorkspaceClassification(workspace.registryDir, 'production', credential)
    expect(() =>
      decideProposal({ ...options, identity: 'owner' }, 'run-ontology/P-001', { action: 'accept' }),
    ).toThrow('Unknown proposal: run-ontology/P-001')
    expect(ontologyApprovalBlocker(readOntology(workspace.registryDir) as never)).toContain(
      'validation-only',
    )
    writeProposalFixture(workspace.cacheDir, {
      runId: 'run-ontology-production',
      id: 'P-001',
      kind: 'ontology',
      createdAt: ISO,
      types: [{ name: 'Screen', definition: 'A product surface' }],
      relations: [],
    })
    expect(
      decideProposal({ ...options, identity: 'owner' }, 'run-ontology-production/P-001', {
        action: 'accept',
      }).decision,
    ).toBe('accepted')
    const ontology = readOntology(workspace.registryDir)
    expect(ontology?.approval.gateRecord).toMatchObject({
      identityId: 'owner',
      identityKind: 'owner',
    })
    expect(ontology?.approval.gateRecord?.validationOnly).toBeUndefined()
    expect(ontologyApprovalBlocker(ontology as never)).toBeUndefined()
  })
})

describe('structured criteria prerequisite blockers', () => {
  it('does not let a note id containing validation-only hide its undisposed blocker', () => {
    const registry = tempRegistry()
    savePortItem(registry, {
      schemaVersion: 1,
      id: 'F-001',
      title: 'Note id item',
      area: 'Ask',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/ask.py'],
      links: [],
      tickets: [],
    })
    saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-001',
      expectedRevision: 0,
      entries: [criterion],
    })
    const attached = attachAdvisorNotes({
      registryDir: registry,
      itemId: 'F-001',
      expectedRevision: 1,
      notes: [{ id: 'note-validation-only-risk', text: 'real risk' }],
    })
    expect(attached.criteria?.revision).toBe(2)
    expect(() =>
      approveCriteria({
        registryDir: registry,
        itemId: 'F-001',
        expectedRevision: 2,
        by: 'owner',
      }),
    ).toThrow(/note-validation-only-risk/)
  })
})

describe('legacy identity store adoption', () => {
  it('records the actual adopted classification in evidence and issues the missing owner credential once', () => {
    const registry = tempRegistry()
    writeFileSync(
      join(registry, IDENTITIES_FILE),
      JSON.stringify({
        schemaVersion: 1,
        workspaceClassification: 'validation',
        ownerIdentityId: 'owner',
        identities: [{ id: 'owner', kind: 'owner' }],
        delegations: [],
      }),
    )
    const ensured = ensureIdentityStore(registry)
    expect(ensured.ownerCredential).toBeTruthy()
    expect(ensured.store.classificationEvidence).toContain('validation')
    expect(ensured.store.classificationEvidence).not.toContain('existing production')
    expect(ensureIdentityStore(registry).ownerCredential).toBeUndefined()
  })
})

describe('validation writes leave production state intact', () => {
  it('keeps production unapproved exceptions through validation mapping and never unlocks Done', () => {
    const workspace = reviewWorkspace()
    dirs.push(workspace.root)
    const credential = ownerCredentialFor(workspace.registryDir)
    addIdentity({
      registryDir: workspace.registryDir,
      credential,
      id: 'validator',
      kind: 'validation',
    })
    const productionException = {
      tier: 'tier2' as const,
      sourceBehaviour: 'old wording',
      targetDifference: 'localise',
      reason: 'localise copy',
    }
    savePortItem(workspace.registryDir, {
      schemaVersion: 1,
      id: 'F-950',
      title: 'Validation exception target',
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
      proof: {
        behaviourChecks: [{ kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-1' }],
        tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
          tier,
          outcome: 'matched' as const,
          sourcePointer: `agent-desk:${tier}`,
          targetPointer: `nexuus-bot:${tier}`,
        })),
        exceptions: [productionException],
        leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
      },
    })
    writeProposalFixture(workspace.cacheDir, {
      runId: 'run-validation-map',
      id: 'P-001',
      kind: 'ports_to',
      createdAt: ISO,
      item: 'F-950',
      validationOnly: true,
      content: {
        itemId: 'F-950',
        conformance: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
          tier,
          outcome: 'matched' as const,
          sourcePointer: `agent-desk:${tier}`,
          targetPointer: `nexuus-bot:${tier}`,
          evidence: [`agent-desk:${tier}`],
        })),
        trackedBy: [],
        flows: [],
      },
    })
    setWorkspaceClassification(workspace.registryDir, 'validation', credential)
    const options = {
      cacheDir: workspace.cacheDir,
      registryDir: workspace.registryDir,
      eventLog: workspace.eventLog,
      identity: 'validator',
    }
    expect(decideProposal(options, 'run-validation-map/P-001', { action: 'accept' }).decision).toBe(
      'accepted',
    )
    expect(findPortItem(workspace.registryDir, 'F-950')?.proof?.exceptions).toEqual([
      productionException,
    ])
    expect(() =>
      confirmItemDone({
        registryDir: workspace.registryDir,
        itemId: 'F-950',
        by: 'validator',
        identity: 'validator',
        now: () => new Date(ISO),
      }),
    ).toThrow(/localise/)
    setWorkspaceClassification(workspace.registryDir, 'production', credential)
    const production = findPortItem(workspace.registryDir, 'F-950') as never as {
      proof: ProofRecord
    }
    expect(production.proof.exceptions).toEqual([productionException])
    expect(proofBlockers(production.proof).join(' ')).toContain(
      'exception "localise" is not approved by the owner',
    )
    expect(deriveStatus(production as never, []).status).not.toBe('verified')
    expect(() =>
      confirmItemDone({
        registryDir: workspace.registryDir,
        itemId: 'F-950',
        by: 'owner',
        identity: 'owner',
        now: () => new Date(ISO),
      }),
    ).toThrow(/localise/)
  })

  it('preserves production proof, tickets and flows when validation mapping accepts changes', () => {
    const workspace = reviewWorkspace()
    dirs.push(workspace.root)
    const credential = ownerCredentialFor(workspace.registryDir)
    addIdentity({
      registryDir: workspace.registryDir,
      credential,
      id: 'validator',
      kind: 'validation',
    })
    const productionFlow: Parameters<typeof saveFlow>[1] = {
      schemaVersion: 1,
      id: 'agent-desk:Flow/sign-in',
      name: 'Sign in',
      kind: 'prd-actions',
      sourceDocument: {
        repository: 'agent-desk',
        path: 'docs/PRD.md',
        startLine: 1,
        endLine: 2,
      },
      provenance: 'confirmed',
      steps: [
        {
          index: 1,
          text: 'Production sign in step',
          itemId: 'F-951',
          evidence: {
            repository: 'agent-desk',
            path: 'docs/PRD.md',
            startLine: 1,
            endLine: 2,
          },
          mentions: [],
        },
      ],
    }
    const savedProductionFlow = saveFlow(workspace.registryDir, productionFlow)
    const productionTiers = (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    }))
    const productionException = {
      tier: 'tier2' as const,
      sourceBehaviour: 'old wording',
      targetDifference: 'prod-diff',
      reason: 'localise',
      approver: 'owner',
    }
    savePortItem(workspace.registryDir, {
      schemaVersion: 1,
      id: 'F-951',
      title: 'Mapping target',
      area: 'Canvas',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/zoom.py'],
      links: [],
      tickets: [{ number: 7, kind: 'pr' }],
      criteria: {
        revision: 1,
        entries: [criterion],
        advisorNotes: [],
        approval: { revision: 1, by: 'owner', at: ISO },
      },
      proof: {
        behaviourChecks: [{ kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-1' }],
        tiers: productionTiers,
        exceptions: [productionException],
        leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
      },
    })
    writeProposalFixture(workspace.cacheDir, {
      runId: 'run-validation-map-2',
      id: 'P-001',
      kind: 'ports_to',
      createdAt: ISO,
      item: 'F-951',
      validationOnly: true,
      content: {
        itemId: 'F-951',
        conformance: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
          tier,
          outcome: tier === 'tier1' ? ('excepted' as const) : ('matched' as const),
          sourcePointer: `agent-desk:${tier}`,
          targetPointer: `nexuus-bot:${tier}`,
          evidence: [`agent-desk:${tier}`],
        })),
        exceptions: [
          {
            tier: 'tier1',
            sourceBehaviour: 'validation source',
            targetDifference: 'validation-diff',
            reason: 'validation reason',
          },
        ],
        trackedBy: [
          { number: 7, kind: 'pr' },
          { number: 8, kind: 'issue' },
        ],
        flows: [
          {
            id: 'sign-in',
            name: 'Changed sign in',
            steps: [
              {
                index: 1,
                text: 'Validation sign in step',
                evidence: {
                  repository: 'agent-desk',
                  path: 'docs/PRD.md',
                  startLine: 1,
                  endLine: 2,
                },
              },
            ],
          },
          {
            id: 'new-flow',
            name: 'New validation flow',
            steps: [
              {
                index: 1,
                text: 'Open validation flow',
                evidence: {
                  repository: 'agent-desk',
                  path: 'docs/PRD.md',
                  startLine: 1,
                  endLine: 2,
                },
              },
            ],
          },
        ],
      },
    })
    setWorkspaceClassification(workspace.registryDir, 'validation', credential)
    const result = decideProposal(
      {
        cacheDir: workspace.cacheDir,
        registryDir: workspace.registryDir,
        eventLog: workspace.eventLog,
        identity: 'validator',
      },
      'run-validation-map-2/P-001',
      { action: 'accept' },
    )
    expect(result.decision).toBe('accepted')
    const itemAfter = findPortItem(workspace.registryDir, 'F-951')
    expect(itemAfter?.proof?.tiers).toEqual(productionTiers)
    expect(itemAfter?.proof?.exceptions[0]).toEqual(productionException)
    expect(itemAfter?.proof?.exceptions[1]).toMatchObject({
      targetDifference: 'validation-diff',
      validationOnly: true,
    })
    expect(itemAfter?.tickets[0]).toEqual({ number: 7, kind: 'pr' })
    expect(itemAfter?.tickets[1]).toMatchObject({
      number: 8,
      kind: 'issue',
      validationOnly: true,
    })
    expect(result.acceptedFlowIds).toEqual(['agent-desk:Flow/new-flow'])
    expect(result.skippedMappingEntries).toContainEqual(
      expect.objectContaining({ label: 'sign-in', reason: 'production-conflict' }),
    )
    const allFlows = loadFlows(workspace.registryDir, { includeValidationOnly: true })
    expect(allFlows.find((flow) => flow.id === productionFlow.id)).toEqual(savedProductionFlow)
    expect(loadFlows(workspace.registryDir)).toEqual([savedProductionFlow])
    expect(allFlows.find((flow) => flow.id === 'agent-desk:Flow/new-flow')).toMatchObject({
      validationOnly: true,
    })
    setWorkspaceClassification(workspace.registryDir, 'production', credential)
    const productionItem = findPortItem(workspace.registryDir, 'F-951')
    expect(productionItem?.proof?.tiers).toEqual(productionTiers)
    expect(productionItem?.proof?.exceptions).toEqual([productionException])
    expect(productionItem?.tickets).toEqual([{ number: 7, kind: 'pr' }])
    expect(loadFlows(workspace.registryDir)).toEqual([savedProductionFlow])
  })

  it('validates criteria overlays and dispositions without changing production criteria', () => {
    const registry = configured()
    item(registry)
    const productionNote = {
      id: 'prod-note',
      text: 'Production risk',
      disposition: { kind: 'waived' as const, by: 'owner', at: ISO },
    }
    savePortItem(registry, {
      ...(findPortItem(registry, 'F-001') as never as Record<string, unknown>),
      criteria: {
        revision: 1,
        entries: [criterion],
        advisorNotes: [productionNote],
        approval: { revision: 1, by: 'owner', at: ISO },
      },
    } as never)
    const before = structuredClone(findPortItem(registry, 'F-001')?.criteria)
    setWorkspaceClassification(registry, 'validation', ownerCredentialFor(registry))
    const drafted = saveCriteriaDraft({
      registryDir: registry,
      itemId: 'F-001',
      expectedRevision: 1,
      identity: 'validator',
      entries: [{ ...criterion, expectedBehaviour: 'Validation rewrite' }],
      now: () => new Date(ISO),
    })
    expect(drafted.criteria).toEqual(before)
    const attached = attachAdvisorNotes({
      registryDir: registry,
      itemId: 'F-001',
      expectedRevision: 1,
      identity: 'validator',
      notes: [
        { id: 'prod-note', text: 'Overwrite attempt' },
        { id: 'validation-note', text: 'Validation risk' },
      ],
      now: () => new Date(ISO),
    })
    expect(attached.criteria?.revision).toBe(1)
    expect(attached.criteria?.entries).toEqual(before?.entries)
    expect(attached.criteria?.advisorNotes).toEqual(before?.advisorNotes)
    expect(attached.criteria?.approval).toEqual(before?.approval)
    expect(attached.criteria?.validationAdvisorNotes).toMatchObject([
      { id: 'validation-note', validationOnly: true },
    ])
    const waived = waiveAdvisorNote({
      registryDir: registry,
      itemId: 'F-001',
      expectedRevision: 1,
      identity: 'validator',
      noteId: 'prod-note',
      by: 'validator',
      now: () => new Date(ISO),
    })
    expect(waived.criteria?.advisorNotes).toEqual(before?.advisorNotes)
    expect(waived.criteria?.approval).toEqual(before?.approval)
    const converted = convertAdvisorNote({
      registryDir: registry,
      itemId: 'F-001',
      expectedRevision: 1,
      identity: 'validator',
      noteId: 'prod-note',
      by: 'validator',
      newCriterion: {
        id: 'validation-check',
        tier: 'tier2',
        currentBehaviour: 'old',
        expectedBehaviour: 'new',
        evidence: ['agent-desk:File/zoom.py'],
      },
      now: () => new Date(ISO),
    })
    expect(converted.criteria?.entries).toEqual(before?.entries)
    expect(converted.criteria?.advisorNotes).toEqual(before?.advisorNotes)
    expect(converted.criteria?.approval).toEqual(before?.approval)
    const overlayDisposed = waiveAdvisorNote({
      registryDir: registry,
      itemId: 'F-001',
      expectedRevision: 1,
      identity: 'validator',
      noteId: 'validation-note',
      by: 'validator',
      now: () => new Date(ISO),
    })
    expect(overlayDisposed.criteria?.advisorNotes).toEqual(before?.advisorNotes)
    expect(overlayDisposed.criteria?.validationAdvisorNotes?.[0]?.disposition).toMatchObject({
      kind: 'waived',
      gateRecord: { validationOnly: true },
    })
    const approved = approveCriteria({
      registryDir: registry,
      itemId: 'F-001',
      expectedRevision: 1,
      by: 'validator',
      identity: 'validator',
      now: () => new Date(ISO),
    })
    expect(approved.criteria?.approval).toEqual(before?.approval)
    expect(approved.criteria?.revision).toBe(1)
    setWorkspaceClassification(registry, 'production', ownerCredentialFor(registry))
    const production = findPortItem(registry, 'F-001')
    expect(production?.criteria?.advisorNotes).toEqual(before?.advisorNotes)
    expect(production?.criteria?.approval).toEqual(before?.approval)
    expect(criteriaGate(production?.criteria).passes).toBe(true)
  })

  it('keeps a production skip visible when validation records the same decision reference', () => {
    const registry = configured()
    item(registry)
    recordItemSkip({
      registryDir: registry,
      itemId: 'F-001',
      decisionRef: 'adr-production',
      by: 'owner',
      identity: 'owner',
    })
    const productionRecord = findPortItem(registry, 'F-001')?.decisionRefRecords?.[0]
    setWorkspaceClassification(registry, 'validation', ownerCredentialFor(registry))
    recordItemSkip({
      registryDir: registry,
      itemId: 'F-001',
      decisionRef: 'adr-production',
      by: 'validator',
      identity: 'validator',
    })
    recordItemSkip({
      registryDir: registry,
      itemId: 'F-001',
      decisionRef: 'adr-validation-only',
      by: 'validator',
      identity: 'validator',
    })
    const validationItem = findPortItem(registry, 'F-001')
    expect(validationItem?.decisionRefRecords).toContainEqual(productionRecord)
    expect(
      validationItem?.decisionRefRecords?.filter(
        (record) => record.decisionRef === 'adr-production',
      ),
    ).toHaveLength(1)
    expect(
      validationItem?.decisionRefRecords?.find(
        (record) => record.decisionRef === 'adr-validation-only',
      ),
    ).toMatchObject({ validationOnly: true })
    setWorkspaceClassification(registry, 'production', ownerCredentialFor(registry))
    const productionItem = findPortItem(registry, 'F-001')
    expect(deriveStatus(productionItem as never, [])).toMatchObject({
      status: 'skipped',
      reason: 'Skipped by decision adr-production.',
    })

    const legacyRegistry = configured()
    savePortItem(legacyRegistry, {
      schemaVersion: 1,
      id: 'F-952',
      title: 'Legacy skip',
      area: 'Canvas',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/legacy.py'],
      links: [],
      tickets: [],
      decisionRefs: ['adr-legacy'],
    })
    setWorkspaceClassification(legacyRegistry, 'validation', ownerCredentialFor(legacyRegistry))
    recordItemSkip({
      registryDir: legacyRegistry,
      itemId: 'F-952',
      decisionRef: 'adr-legacy',
      by: 'validator',
      identity: 'validator',
    })
    setWorkspaceClassification(legacyRegistry, 'production', ownerCredentialFor(legacyRegistry))
    expect(deriveStatus(findPortItem(legacyRegistry, 'F-952') as never, [])).toMatchObject({
      status: 'skipped',
      reason: 'Skipped by decision adr-legacy.',
    })
  })

  it('refuses validation approval of production exceptions or leanness', () => {
    const registry = configured()
    item(registry, true)
    const before = findPortItem(registry, 'F-001')?.proof
    setWorkspaceClassification(registry, 'validation', ownerCredentialFor(registry))
    const exceptionAttempt = approveProofException({
      registryDir: registry,
      itemId: 'F-001',
      by: 'validator',
      identity: 'validator',
      targetDifference: 'new wording',
      now: () => new Date(ISO),
    })
    expect(exceptionAttempt.proof?.exceptions).toEqual(before?.exceptions)
    expect(exceptionAttempt.proof?.exceptions[0]?.validationOnly).toBeUndefined()
    const leannessAttempt = approveLeannessBreach({
      registryDir: registry,
      itemId: 'F-001',
      by: 'validator',
      identity: 'validator',
      now: () => new Date(ISO),
    })
    expect(leannessAttempt.proof?.leanness).toEqual(before?.leanness)
    setWorkspaceClassification(registry, 'production', ownerCredentialFor(registry))
    expect(
      proofBlockers(findPortItem(registry, 'F-001')?.proof as ProofRecord).join(' '),
    ).toContain('exception "new wording" is not approved by the owner')
  })
})

describe('validation proof writes leave every production proof shape immutable', () => {
  it('returns tiers-only, empty and authoritativeValidation-shaped production proofs unchanged', () => {
    const registry = configured()
    item(registry)
    const base = findPortItem(registry, 'F-001') as never as Record<string, unknown>
    const tiersOnly = {
      behaviourChecks: [],
      tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
        tier,
        outcome: 'matched' as const,
        sourcePointer: `agent-desk:${tier}`,
        targetPointer: `nexuus-bot:${tier}`,
      })),
      exceptions: [],
    }
    savePortItem(registry, { ...base, proof: tiersOnly } as never)
    const itemPath = join(registry, 'items', 'F-001.json')
    enqueueItem({ registryDir: registry, itemId: 'F-001', now: () => new Date(ISO) })
    assignQueuedItem({
      registryDir: registry,
      itemId: 'F-001',
      agentId: 'validator',
      sourcePath: join(registry, 'source'),
      targetPath: join(registry, 'target'),
      now: () => new Date(ISO),
    })
    const beforeBytes = readFileSync(itemPath, 'utf8')
    setWorkspaceClassification(registry, 'validation', ownerCredentialFor(registry))
    recordAgentReturn({
      registryDir: registry,
      itemId: 'F-001',
      by: 'validator',
      identity: 'validator',
      proof: {
        behaviourChecks: [
          { kind: 'unit', name: 'replacement', result: 'passed', evidence: 'pr-9' },
        ],
        tiers: tiersOnly.tiers,
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 1 },
      },
      expectedCriteriaRevision: 1,
      now: () => new Date(ISO),
    })
    approveProofException({
      registryDir: registry,
      itemId: 'F-001',
      by: 'validator',
      identity: 'validator',
      targetDifference: 'missing',
      now: () => new Date(ISO),
    })
    approveLeannessBreach({
      registryDir: registry,
      itemId: 'F-001',
      by: 'validator',
      identity: 'validator',
      now: () => new Date(ISO),
    })
    confirmItemDone({
      registryDir: registry,
      itemId: 'F-001',
      by: 'validator',
      identity: 'validator',
      now: () => new Date(ISO),
    })
    expect(readFileSync(itemPath, 'utf8')).toBe(beforeBytes)
    expect(findPortItem(registry, 'F-001')?.proof).toEqual(tiersOnly)
    expect((JSON.parse(readFileSync(itemPath, 'utf8')) as { proof: unknown }).proof).toEqual(
      tiersOnly,
    )

    const emptyProof = { behaviourChecks: [], tiers: [], exceptions: [] }
    savePortItem(registry, { ...base, proof: emptyProof } as never)
    recordAgentReturn({
      registryDir: registry,
      itemId: 'F-001',
      by: 'validator',
      identity: 'validator',
      proof: {
        behaviourChecks: [
          { kind: 'unit', name: 'replacement', result: 'passed', evidence: 'pr-9' },
        ],
        tiers: [],
        exceptions: [],
      },
      expectedCriteriaRevision: 1,
      now: () => new Date(ISO),
    })
    expect(readFileSync(itemPath, 'utf8')).toBe(beforeBytes)
    expect(findPortItem(registry, 'F-001')?.proof).toMatchObject({
      behaviourChecks: [{ name: 'replacement', result: 'passed', evidence: 'pr-9' }],
      tiers: [],
      exceptions: [],
      validationOnly: true,
    })
    setWorkspaceClassification(registry, 'production', ownerCredentialFor(registry))
    expect(findPortItem(registry, 'F-001')?.proof).toEqual(tiersOnly)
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

  it('does not derive proxy annotations for new events with identityId or gateRecord', () => {
    const registry = configured()
    const rules = loadEventAnnotations(registry)
    const newEvent = {
      kind: 'criteria.approved',
      subjectId: 'r/P-001',
      actor: 'opencode-new',
      identityId: 'opencode-new',
      identityKind: 'delegated-operator',
      time: ISO,
      after: {
        revision: 1,
        gateRecord: { identityId: 'opencode-new', identityKind: 'delegated-operator' },
      },
    }
    expect(annotateEvent(newEvent, 0, rules)).toEqual([])
    const attributed = {
      kind: 'criteria.approved',
      subjectId: 'r/P-002',
      actor: 'open-proxy',
      identityId: 'open-proxy',
      identityKind: 'agent',
      time: ISO,
    }
    expect(annotateEvent(attributed, 1, rules)).toEqual([])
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
