import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  AbsorptionCriterionMapping,
  AbsorptionRecord,
  AbsorptionTargetRevision,
  PortItem,
  ProofRecord,
} from '../../shared/contracts.ts'
import {
  acceptanceEvidenceFixture,
  authoritativeValidationFixture,
  productProofQualification,
  verifiedProofFixture,
  writeAcceptanceSuiteFixture,
} from '../../testing/acceptance-fixture.ts'
import { deriveBoardState } from '../board/derive.ts'
import { qualifyProductProofWrite } from '../board/qualification.ts'
import { absorptionOptionsForRegistry } from '../board/registry-blockers.ts'
import { confirmItemDone } from '../board/store.ts'
import { buildWorkView } from '../board/view.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { loadIdentityStore, saveIdentityStore } from '../identity/store.ts'
import { proofDigest } from '../proof/digest.ts'
import { findPortItem, loadPortItems, savePortItem } from '../registry/items.ts'
import { deriveStatus, isSkippedByEngineRules } from '../status/engine.ts'
import { type AbsorptionContext, absorptionStateFor, assessAbsorption } from './rules.ts'
import { assessRegistryAbsorption, disposeAbsorbedItem, recordAbsorption } from './store.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const LATER = '2026-12-13T01:00:00.000Z'
const HASH = 'a'.repeat(64)
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function tempRegistry(): string {
  const root = mkdtempSync(join(tmpdir(), 'atlas-absorption-'))
  tempDirs.push(root)
  const registry = join(root, 'registry')
  mkdirSync(join(registry, 'items'), { recursive: true })
  return registry
}

function criteria(ids: readonly string[], evidence = ['agent-desk:File/src/rel.py']) {
  return {
    revision: 1,
    entries: ids.map((id) => ({
      id,
      tier: 'tier2' as const,
      currentBehaviour: `old ${id}`,
      expectedBehaviour: `new ${id}`,
      evidence: [...evidence],
    })),
    advisorNotes: [],
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

function item(
  id: string,
  options: {
    criteriaIds?: readonly string[]
    checks?: ProofRecord['behaviourChecks']
    proof?: ProofRecord
  } = {},
): PortItem {
  const ids = options.criteriaIds ?? ['C-1', 'C-2']
  const criteriaValue = criteria(ids)
  const base: PortItem = {
    schemaVersion: 1,
    id,
    title: `Item ${id}`,
    area: 'Ask',
    parity: 'partial',
    sourceNodeIds: ['agent-desk:File/src/rel.py'],
    links: [],
    tickets: [],
    criteria: criteriaValue,
  }
  if (options.proof !== undefined) return { ...base, proof: options.proof }
  return base
}

function pureAbsorbingProof(
  soaking: PortItem,
  checks: ProofRecord['behaviourChecks'] = [
    { kind: 'unit', name: 'absorb check', result: 'passed', evidence: 'pr-absorb output' },
  ],
): ProofRecord {
  const evidence = acceptanceEvidenceFixture({
    itemId: soaking.id,
    criteriaRevision: soaking.criteria?.revision ?? 1,
    criteria: soaking.criteria?.entries.map((entry) => entry.id) ?? [],
  })
  return {
    behaviourChecks: checks,
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
    authoritativeValidation: authoritativeValidationFixture(
      evidence.target,
      evidence.validationConfig.digest,
    ),
    independentAcceptance: evidence,
    qualification: productProofQualification(),
  }
}

function sealedProof(registryDir: string, target: PortItem, suiteId: string): ProofRecord {
  const evidence = acceptanceEvidenceFixture({
    itemId: target.id,
    criteriaRevision: target.criteria?.revision ?? 1,
    criteria: target.criteria?.entries.map((entry) => entry.id) ?? [],
    suiteId,
  })
  writeAcceptanceSuiteFixture(registryDir, evidence)
  return qualifyProductProofWrite({
    registryDir,
    itemId: target.id,
    actor: 'verifier-1',
    proof: {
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
      authoritativeValidation: authoritativeValidationFixture(
        evidence.target,
        evidence.validationConfig.digest,
      ),
      independentAcceptance: evidence,
    },
  })
}

function targetRevisionOf(proof: ProofRecord): AbsorptionTargetRevision {
  const implementation = proof.authoritativeValidation?.implementationRevision
  if (implementation === undefined) throw new Error('fixture proof has no implementation revision')
  return {
    portingRunId: implementation.portingRunId,
    branch: implementation.branch,
    baseCommit: implementation.baseCommit,
    headCommit: implementation.headCommit,
    treeHash: implementation.treeHash,
  }
}

function ownerGateRecord(action: string, at = ISO, decision = 'absorption recorded') {
  return {
    identityId: 'owner',
    identityKind: 'owner' as const,
    at,
    decision,
    action,
    criteriaRevision: 1,
    workspaceClassification: 'production' as const,
  }
}

function disposableRecord(
  absorbed: PortItem,
  absorbing: PortItem,
  criteriaMappings: AbsorptionCriterionMapping[],
  overrides: Partial<AbsorptionRecord> = {},
): AbsorptionRecord {
  const proof = absorbing.proof as ProofRecord
  return {
    schemaVersion: 1,
    itemId: absorbing.id,
    absorbedCriteriaRevision: absorbed.criteria?.revision ?? 0,
    absorbingCriteriaRevision: absorbing.criteria?.revision ?? 0,
    targetRevision: targetRevisionOf(proof),
    proofDigest: proofDigest(proof),
    criteria: criteriaMappings,
    recordedBy: 'owner',
    recordedAt: ISO,
    gateRecord: ownerGateRecord('absorption.record'),
    decisionRef: 'shared:Decision/adr-absorption',
    ...overrides,
  }
}

function fullMapping(): AbsorptionCriterionMapping[] {
  return [
    {
      criterionId: 'C-1',
      coveredBy: [
        {
          criterionId: 'A-1',
          checkNames: ['absorb check'],
          evidence: ['pr-absorb output'],
        },
      ],
    },
    {
      criterionId: 'C-2',
      coveredBy: [
        {
          criterionId: 'A-2',
          checkNames: ['absorb check'],
          evidence: ['pr-absorb output'],
        },
      ],
    },
  ]
}

function partialMapping(): AbsorptionCriterionMapping[] {
  return [fullMapping()[0] as AbsorptionCriterionMapping]
}

function context(items: readonly PortItem[]): AbsorptionContext {
  return {
    items,
    trustedLegacyQualificationById: new Set(items.map((entry) => entry.id)),
  }
}

function registryWithAbsorbing(): {
  registry: string
  absorbed: PortItem
  absorbing: PortItem
  originalAbsorbingFile: string
} {
  const registry = tempRegistry()
  let absorbed = item('F-015', { criteriaIds: ['C-1', 'C-2'] })
  let absorbing = item('F-017', { criteriaIds: ['A-1', 'A-2'] })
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
  const proof = verifiedProofFixture(registry, absorbing, baseProof, {
    criteriaRevision: absorbing.criteria?.revision ?? 1,
    criteria: absorbing.criteria?.entries.map((entry) => entry.id) ?? [],
  })
  absorbing = { ...absorbing, proof }
  absorbed = savePortItem(registry, absorbed)
  absorbing = savePortItem(registry, absorbing)
  const originalAbsorbingFile = readFileSync(join(registry, 'items', 'F-017.json'), 'utf8')
  return { registry, absorbed, absorbing, originalAbsorbingFile }
}

function expectAtlasCode(action: () => unknown, code: string): AtlasError {
  try {
    action()
  } catch (error) {
    expect(error).toBeInstanceOf(AtlasError)
    expect((error as AtlasError).code).toBe(code)
    return error as AtlasError
  }
  throw new Error(`expected ${code}`)
}

function events(registry: string): string {
  const path = join(registry, 'events.jsonl')
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

describe('absorption provenance rule table', () => {
  it('keeps partial coverage visibly incomplete with criterion-level traceability', () => {
    const absorbedBase = item('F-015', { criteriaIds: ['C-1', 'C-2'] })
    const absorbingBase = item('F-017', { criteriaIds: ['A-1', 'A-2'] })
    const absorbing = { ...absorbingBase, proof: pureAbsorbingProof(absorbingBase) }
    const absorbed: PortItem = {
      ...absorbedBase,
      absorbedBy: disposableRecord(absorbedBase, absorbing, partialMapping()),
    }
    const items = [absorbed, absorbing]
    const state = assessAbsorption(absorbed, context(items))
    expect(state.present).toBe(true)
    expect(state.absorbingItemId).toBe('F-017')
    expect(state.criteria.map((entry) => [entry.criterionId, entry.status])).toEqual([
      ['C-1', 'covered'],
      ['C-2', 'unresolved'],
    ])
    expect(state.criteria[0]?.coveredBy[0]).toEqual({
      criterionId: 'A-1',
      checkNames: ['absorb check'],
      evidence: ['pr-absorb output'],
    })
    expect(state.criteria[1]?.blockers.join(' ')).toContain('no explicit absorption mapping')
    expect(state.complete).toBe(false)
    expect(state.unresolvedCount).toBe(1)
    expect(state.disposed).toBe(false)
    expect(state.blockers.join(' ')).toContain('no explicit absorption mapping is recorded')

    const options = { absorptionItems: items, trustedLegacyQualificationById: new Set(['F-017']) }
    expect(deriveStatus(absorbed, [], [], options).status).toBe('inreview')
    expect(deriveStatus(absorbed, [], [], options).reason).toContain('unresolved')
    const board = deriveBoardState(absorbed, undefined, [], [], options)
    expect(board.column).toBe('blocked')
    expect(board.absorptionBlockers.join(' ')).toContain('unresolved')
  })

  it('never infers coverage from similar code absent an explicit mapping', () => {
    const absorbedBase = item('F-015', { criteriaIds: ['C-1', 'C-2'] })
    const absorbingBase = item('F-017', { criteriaIds: ['A-1', 'A-2'] })
    const absorbing = { ...absorbingBase, proof: pureAbsorbingProof(absorbingBase) }
    const absorbed: PortItem = {
      ...absorbedBase,
      absorbedBy: disposableRecord(absorbedBase, absorbing, partialMapping()),
    }
    const state = assessAbsorption(absorbed, context([absorbed, absorbing]))
    expect(state.criteria[1]?.status).toBe('unresolved')
    expect(state.complete).toBe(false)
    expect(state.criteria[1]?.coveredBy).toEqual([])
  })

  it('rejects stale proof digest, target revision, absorbing evidence and failed proof as unresolved', () => {
    const absorbedBase = item('F-015', { criteriaIds: ['C-1', 'C-2'] })
    const absorbingBase = item('F-017', { criteriaIds: ['A-1', 'A-2'] })
    const proof = pureAbsorbingProof(absorbingBase)
    const absorbing = { ...absorbingBase, proof }
    const record = disposableRecord(absorbedBase, absorbing, fullMapping())
    const absorbed: PortItem = { ...absorbedBase, absorbedBy: record }

    const staleDigest = assessAbsorption(
      { ...absorbed, absorbedBy: { ...record, proofDigest: HASH } },
      context([absorbed, absorbing]),
    )
    expect(staleDigest.complete).toBe(false)
    expect(staleDigest.blockers.join(' ')).toContain('proof digest is stale')

    const staleTarget = assessAbsorption(
      {
        ...absorbed,
        absorbedBy: {
          ...record,
          targetRevision: { ...record.targetRevision, headCommit: 'other-head' },
        },
      },
      context([absorbed, absorbing]),
    )
    expect(staleTarget.complete).toBe(false)
    expect(staleTarget.blockers.join(' ')).toContain(
      'does not match current supporting implementation',
    )

    const failingProof = pureAbsorbingProof(absorbingBase, [
      { kind: 'unit', name: 'absorb check', result: 'failed', evidence: 'pr-absorb output' },
    ])
    const failingAbsorbing = { ...absorbingBase, proof: failingProof }
    const failingState = assessAbsorption(
      { ...absorbed, absorbedBy: { ...record, proofDigest: proofDigest(failingProof) } },
      context([absorbed, failingAbsorbing]),
    )
    expect(failingState.complete).toBe(false)
    expect(failingState.criteria[0]?.status).toBe('unresolved')
    expect(failingState.blockers.join(' ')).toContain('did not pass')

    const wrongEvidence = assessAbsorption(
      {
        ...absorbed,
        absorbedBy: {
          ...record,
          criteria: fullMapping().map((entry) => ({
            criterionId: entry.criterionId,
            coveredBy: entry.coveredBy.map((cover) => ({
              ...cover,
              evidence: ['unverified pointer'],
            })),
          })),
        },
      },
      context([absorbed, absorbing]),
    )
    expect(wrongEvidence.complete).toBe(false)
    expect(wrongEvidence.blockers.join(' ')).toContain('not traceable')
  })

  it('marks every criterion unresolved when the supporting implementation or criteria revision changes', () => {
    const absorbedBase = item('F-015', { criteriaIds: ['C-1', 'C-2'] })
    const absorbingBase = item('F-017', { criteriaIds: ['A-1', 'A-2'] })
    const proof = pureAbsorbingProof(absorbingBase)
    const absorbing = { ...absorbingBase, proof }
    const absorbed: PortItem = {
      ...absorbedBase,
      absorbedBy: disposableRecord(absorbedBase, absorbing, fullMapping()),
    }
    expect(assessAbsorption(absorbed, context([absorbed, absorbing])).complete).toBe(true)

    const changedProof = pureAbsorbingProof(absorbingBase, [
      { kind: 'unit', name: 'absorb check', result: 'passed', evidence: 'pr-changed output' },
    ])
    const changedAbsorbing = { ...absorbingBase, proof: changedProof }
    const changed = assessAbsorption(absorbed, context([absorbed, changedAbsorbing]))
    expect(changed.complete).toBe(false)
    expect(changed.criteria.every((entry) => entry.status === 'unresolved')).toBe(true)
    expect(changed.blockers.join(' ')).toContain('proof digest is stale')

    const revisedAbsorbing = {
      ...absorbing,
      criteria: { ...criteria(['A-1', 'A-2']), revision: 2 },
    }
    const revised = assessAbsorption(absorbed, context([absorbed, revisedAbsorbing]))
    expect(revised.complete).toBe(false)
    expect(revised.blockers.join(' ')).toContain('absorbing criteria revision is stale')

    const revisedAbsorbed = {
      ...absorbed,
      criteria: { ...criteria(['C-1', 'C-2']), revision: 2 },
    }
    const absorbedRevision = assessAbsorption(
      revisedAbsorbed,
      context([revisedAbsorbed, absorbing]),
    )
    expect(absorbedRevision.complete).toBe(false)
    expect(absorbedRevision.blockers.join(' ')).toContain('absorbed criteria revision is stale')
  })

  it('rejects self absorption, circular chains, duplicate assignments, conflicts and unknown references in writes', () => {
    const { registry, absorbed, absorbing } = registryWithAbsorbing()
    const proof = absorbing.proof as ProofRecord
    const baseInput = {
      registryDir: registry,
      itemId: 'F-015',
      absorbingItemId: 'F-017',
      targetRevision: targetRevisionOf(proof),
      proofDigest: proofDigest(proof),
      criteria: fullMapping(),
      decisionRef: 'shared:Decision/adr-1',
      by: 'owner',
      now: () => new Date(ISO),
    }
    const before = readFileSync(join(registry, 'items', 'F-015.json'), 'utf8')
    expectAtlasCode(
      () => recordAbsorption({ ...baseInput, absorbingItemId: 'F-015' }),
      ATLAS_CODES.absorptionSelf,
    )
    expect(readFileSync(join(registry, 'items', 'F-015.json'), 'utf8')).toBe(before)

    expectAtlasCode(
      () => recordAbsorption({ ...baseInput, absorbingItemId: 'F-999' }),
      ATLAS_CODES.absorptionUnknownItem,
    )
    expectAtlasCode(
      () =>
        recordAbsorption({
          ...baseInput,
          criteria: [{ ...fullMapping()[0]!, criterionId: 'C-404' }],
        }),
      ATLAS_CODES.absorptionUnknownCriterion,
    )
    expectAtlasCode(
      () =>
        recordAbsorption({
          ...baseInput,
          criteria: [
            {
              criterionId: 'C-1',
              coveredBy: [
                {
                  criterionId: 'A-404',
                  checkNames: ['absorb check'],
                  evidence: ['pr-absorb output'],
                },
              ],
            },
          ],
        }),
      ATLAS_CODES.absorptionUnknownCriterion,
    )
    expectAtlasCode(
      () =>
        recordAbsorption({
          ...baseInput,
          criteria: [
            { criterionId: 'C-1', coveredBy: [fullMapping()[0]!.coveredBy[0]!] },
            { criterionId: 'C-1', coveredBy: [fullMapping()[0]!.coveredBy[0]!] },
          ],
        }),
      ATLAS_CODES.absorptionDuplicate,
    )
    expectAtlasCode(
      () =>
        recordAbsorption({
          ...baseInput,
          criteria: [
            {
              criterionId: 'C-1',
              coveredBy: [
                {
                  criterionId: 'A-1',
                  checkNames: ['absorb check'],
                  evidence: ['pr-absorb output'],
                },
                {
                  criterionId: 'A-1',
                  checkNames: ['absorb check'],
                  evidence: ['pr-absorb output'],
                },
              ],
            },
          ],
        }),
      ATLAS_CODES.absorptionDuplicate,
    )
    expectAtlasCode(
      () =>
        recordAbsorption({
          ...baseInput,
          criteria: [
            {
              criterionId: 'C-1',
              coveredBy: [
                {
                  criterionId: 'A-1',
                  checkNames: ['missing check'],
                  evidence: ['pr-absorb output'],
                },
              ],
            },
          ],
        }),
      ATLAS_CODES.absorptionUnknownCheck,
    )
    expectAtlasCode(
      () =>
        recordAbsorption({
          ...baseInput,
          criteria: [
            {
              criterionId: 'C-1',
              coveredBy: [
                { criterionId: 'A-1', checkNames: ['absorb check'], evidence: ['ghost evidence'] },
              ],
            },
          ],
        }),
      ATLAS_CODES.absorptionUnknownEvidence,
    )
    expectAtlasCode(
      () => recordAbsorption({ ...baseInput, proofDigest: HASH }),
      ATLAS_CODES.absorptionStale,
    )
    expectAtlasCode(
      () =>
        recordAbsorption({
          ...baseInput,
          targetRevision: { ...baseInput.targetRevision, treeHash: HASH },
        }),
      ATLAS_CODES.absorptionStale,
    )
    expectAtlasCode(
      () => recordAbsorption({ ...baseInput, decisionRef: '   ' }),
      ATLAS_CODES.absorptionDecisionRequired,
    )
    expect(readFileSync(join(registry, 'items', 'F-015.json'), 'utf8')).toBe(before)
    expect(events(registry)).toBe('')

    recordAbsorption(baseInput)
    const duplicate = expectAtlasCode(
      () => recordAbsorption(baseInput),
      ATLAS_CODES.absorptionDuplicate,
    )
    expect(duplicate.why).toContain('duplicate absorption assignments')
    const secondAbsorbing = savePortItem(registry, item('F-021', { criteriaIds: ['A-1', 'A-2'] }))
    expectAtlasCode(
      () =>
        recordAbsorption({
          ...baseInput,
          absorbingItemId: secondAbsorbing.id,
        }),
      ATLAS_CODES.absorptionConflict,
    )

    // Circular chain: make F-017 absorbed by F-015 by hand (corrupt state), then refuse F-015 -> F-017.
    const corrupted = {
      ...absorbing,
      absorbedBy: disposableRecord(absorbing, absorbing, fullMapping(), {
        itemId: 'F-015',
      }),
    }
    savePortItem(registry, corrupted)
    delete (absorbed as PortItem & { absorbedBy?: unknown }).absorbedBy
    savePortItem(registry, { ...item('F-015', { criteriaIds: ['C-1', 'C-2'] }) })
    expectAtlasCode(
      () =>
        recordAbsorption({
          ...baseInput,
          replace: true,
        }),
      ATLAS_CODES.absorptionCycle,
    )
  })

  it('enforces human owner authority and refuses agent, delegated and validation identities without writing', () => {
    const { registry } = registryWithAbsorbing()
    const store = loadIdentityStore(registry)
    saveIdentityStore(registry, {
      ...store,
      identities: [
        ...store.identities,
        { id: 'agent-1', kind: 'agent' },
        { id: 'delegate-1', kind: 'delegated-operator' },
        { id: 'validation-1', kind: 'validation' },
      ],
    })
    const before = readFileSync(join(registry, 'items', 'F-015.json'), 'utf8')
    expectAtlasCode(
      () =>
        recordAbsorption({
          registryDir: registry,
          itemId: 'F-015',
          absorbingItemId: 'F-017',
          targetRevision: targetRevisionOf(findPortItem(registry, 'F-017')!.proof as ProofRecord),
          proofDigest: proofDigest(findPortItem(registry, 'F-017')!.proof as ProofRecord),
          criteria: fullMapping(),
          decisionRef: 'shared:Decision/adr-1',
          by: 'agent-1',
          identity: 'agent-1',
          now: () => new Date(ISO),
        }),
      ATLAS_CODES.identityDenied,
    )
    expectAtlasCode(
      () =>
        recordAbsorption({
          registryDir: registry,
          itemId: 'F-015',
          absorbingItemId: 'F-017',
          targetRevision: targetRevisionOf(findPortItem(registry, 'F-017')!.proof as ProofRecord),
          proofDigest: proofDigest(findPortItem(registry, 'F-017')!.proof as ProofRecord),
          criteria: fullMapping(),
          decisionRef: 'shared:Decision/adr-1',
          by: 'delegate-1',
          identity: 'delegate-1',
          now: () => new Date(ISO),
        }),
      ATLAS_CODES.identityOwnerRequired,
    )
    expectAtlasCode(
      () =>
        recordAbsorption({
          registryDir: registry,
          itemId: 'F-015',
          absorbingItemId: 'F-017',
          targetRevision: targetRevisionOf(findPortItem(registry, 'F-017')!.proof as ProofRecord),
          proofDigest: proofDigest(findPortItem(registry, 'F-017')!.proof as ProofRecord),
          criteria: fullMapping(),
          decisionRef: 'shared:Decision/adr-1',
          by: 'validation-1',
          identity: 'validation-1',
          now: () => new Date(ISO),
        }),
      ATLAS_CODES.validationWorkspaceRequired,
    )
    expect(readFileSync(join(registry, 'items', 'F-015.json'), 'utf8')).toBe(before)
    expect(events(registry)).toBe('')
  })

  it('blocks done confirmation and rejects duplicate check/evidence references on stored records', () => {
    const { registry, absorbing } = registryWithAbsorbing()
    const absorbedBase = item('F-015', { criteriaIds: ['C-1', 'C-2'] })
    savePortItem(registry, {
      ...absorbedBase,
      proof: sealedProof(registry, absorbedBase, 'SUITE-ABSORBED'),
    })
    const proof = absorbing.proof as ProofRecord
    recordAbsorption({
      registryDir: registry,
      itemId: 'F-015',
      absorbingItemId: 'F-017',
      targetRevision: targetRevisionOf(proof),
      proofDigest: proofDigest(proof),
      criteria: fullMapping(),
      decisionRef: 'shared:Decision/adr-1',
      by: 'owner',
      now: () => new Date(ISO),
    })
    const doneAttempt = expectAtlasCode(
      () =>
        confirmItemDone({
          registryDir: registry,
          itemId: 'F-015',
          by: 'owner',
          now: () => new Date(LATER),
        }),
      ATLAS_CODES.boardGateBlocked,
    )
    expect(doneAttempt.why).toContain('owner disposal decision reference is missing')
    expect(findPortItem(registry, 'F-015')?.proof?.ownerConfirmation).toBeUndefined()

    disposeAbsorbedItem({
      registryDir: registry,
      itemId: 'F-015',
      decisionRef: 'shared:Decision/adr-dispose',
      by: 'owner',
      now: () => new Date(LATER),
    })
    const disposedAttempt = expectAtlasCode(
      () =>
        confirmItemDone({
          registryDir: registry,
          itemId: 'F-015',
          by: 'owner',
          now: () => new Date(LATER),
        }),
      ATLAS_CODES.boardGateBlocked,
    )
    expect(disposedAttempt.why).toContain('absorbed by F-017 and disposed')
    expect(findPortItem(registry, 'F-015')?.proof?.ownerConfirmation).toBeUndefined()
    const identityStore = loadIdentityStore(registry)
    saveIdentityStore(registry, {
      ...identityStore,
      ownerIdentityId: 'alice',
      identities: [{ id: 'alice', kind: 'owner' }],
    })
    const identityMismatchAttempt = expectAtlasCode(
      () =>
        confirmItemDone({
          registryDir: registry,
          itemId: 'F-015',
          by: 'owner',
          now: () => new Date(LATER),
        }),
      ATLAS_CODES.boardGateBlocked,
    )
    expect(identityMismatchAttempt.why).toContain('does not match the current owner identity alice')
    expect(findPortItem(registry, 'F-015')?.proof?.ownerConfirmation).toBeUndefined()

    const stored = findPortItem(registry, 'F-015') as PortItem
    const record = stored.absorbedBy as AbsorptionRecord
    const duplicateRecord: AbsorptionRecord = {
      ...record,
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
    }
    const storedDuplicate = assessAbsorption(
      {
        ...stored,
        absorbedBy: {
          ...duplicateRecord,
          criteria: [
            {
              criterionId: 'C-1',
              coveredBy: [
                {
                  criterionId: 'A-1',
                  checkNames: ['absorb check'],
                  evidence: ['pr-absorb output'],
                },
                {
                  criterionId: 'A-2',
                  checkNames: ['absorb check'],
                  evidence: ['pr-absorb output'],
                },
              ],
            },
          ],
        },
      },
      context([stored, absorbing]),
    )
    expect(storedDuplicate.criteria[0]?.status).toBe('unresolved')
    expect(storedDuplicate.blockers.join(' ')).toContain('referenced twice')
  })

  it('revalidates stored non-owner gate records and refuses disposal until every criterion is covered and valid', () => {
    const absorbedBase = item('F-015', { criteriaIds: ['C-1', 'C-2'] })
    const absorbingBase = item('F-017', { criteriaIds: ['A-1', 'A-2'] })
    const absorbing = { ...absorbingBase, proof: pureAbsorbingProof(absorbingBase) }
    const forged = disposableRecord(absorbedBase, absorbing, fullMapping(), {
      gateRecord: {
        ...ownerGateRecord('absorption.record'),
        identityId: 'agent-1',
        identityKind: 'agent',
      },
      recordedBy: 'agent-1',
    })
    const absorbedForged: PortItem = { ...absorbedBase, absorbedBy: forged }
    const forgedState = assessAbsorption(absorbedForged, context([absorbedForged, absorbing]))
    expect(forgedState.complete).toBe(false)
    expect(forgedState.blockers.join(' ')).toContain('not the human owner')

    const { registry, absorbing: storedAbsorbing } = registryWithAbsorbing()
    const proof = storedAbsorbing.proof as ProofRecord
    recordAbsorption({
      registryDir: registry,
      itemId: 'F-015',
      absorbingItemId: 'F-017',
      targetRevision: targetRevisionOf(proof),
      proofDigest: proofDigest(proof),
      criteria: partialMapping(),
      decisionRef: 'shared:Decision/adr-1',
      by: 'owner',
      now: () => new Date(ISO),
    })
    const partialDispose = expectAtlasCode(
      () =>
        disposeAbsorbedItem({
          registryDir: registry,
          itemId: 'F-015',
          decisionRef: 'shared:Decision/adr-dispose',
          by: 'owner',
          now: () => new Date(LATER),
        }),
      ATLAS_CODES.absorptionIncomplete,
    )
    expect(partialDispose.why).toContain('criterion "C-2" is unresolved')
    expect(findPortItem(registry, 'F-015')?.absorbedBy?.disposition).toBeUndefined()
    expect(events(registry)).toContain('absorption.recorded')
    expect(events(registry)).not.toContain('absorption.disposed')

    recordAbsorption({
      registryDir: registry,
      itemId: 'F-015',
      absorbingItemId: 'F-017',
      targetRevision: targetRevisionOf(proof),
      proofDigest: proofDigest(proof),
      criteria: fullMapping(),
      decisionRef: 'shared:Decision/adr-1',
      replace: true,
      by: 'owner',
      now: () => new Date(LATER),
    })
    const beforeDispose = findPortItem(registry, 'F-015') as PortItem
    expect(assessRegistryAbsorption(registry, 'F-015')?.complete).toBe(true)
    disposeAbsorbedItem({
      registryDir: registry,
      itemId: 'F-015',
      decisionRef: 'shared:Decision/adr-dispose',
      by: 'owner',
      now: () => new Date(LATER),
    })
    const disposed = findPortItem(registry, 'F-015') as PortItem
    expect(disposed.absorbedBy?.disposition?.decisionRef).toBe('shared:Decision/adr-dispose')
    expect(disposed.absorbedBy?.disposition?.gateRecord).toMatchObject({
      identityKind: 'owner',
      action: 'absorption.dispose',
    })
    expect(events(registry)).toContain('absorption.disposed')
    const state = assessRegistryAbsorption(registry, 'F-015')
    expect(state?.disposed).toBe(true)
    expect(state?.blockers).toEqual([])
    const derived = deriveStatus(disposed, [], [], {
      absorptionItems: [disposed, storedAbsorbing],
    })
    expect(derived.status).toBe('skipped')
    expect(derived.reason).toContain('Absorbed by F-017')
    const work = buildWorkView(
      [disposed, storedAbsorbing],
      { schemaVersion: 1, entries: [] },
      registry,
    )
    expect(work.rows.find((row) => row.itemId === 'F-015')?.column).toBeNull()
    expect(work.rows.find((row) => row.itemId === 'F-015')?.absorption?.disposed).toBe(true)
    expect(assessRegistryAbsorption(registry, 'F-015')?.complete).toBe(true)
    expect(beforeDispose.absorbedBy?.disposition).toBeUndefined()

    // Stale support after disposal invalidates the skip and returns to blocked.
    const broken = {
      ...storedAbsorbing,
      proof: {
        ...proof,
        behaviourChecks: [
          {
            kind: 'unit' as const,
            name: 'absorb check',
            result: 'failed' as const,
            evidence: 'pr-absorb output',
          },
        ],
      },
    }
    savePortItem(registry, broken)
    const invalidated = assessRegistryAbsorption(registry, 'F-015')
    expect(invalidated?.disposed).toBe(false)
    expect(invalidated?.complete).toBe(false)
    expect(invalidated?.blockers.length).toBeGreaterThan(0)
    const workAfter = buildWorkView(
      [findPortItem(registry, 'F-015') as PortItem, broken],
      { schemaVersion: 1, entries: [] },
      registry,
    )
    expect(workAfter.rows.find((row) => row.itemId === 'F-015')?.column).toBe('blocked')
  })
  it('cross-checks stored owner identity against the current owner and remediates an invalid disposition', () => {
    const absorbedBase = item('F-015', { criteriaIds: ['C-1', 'C-2'] })
    const absorbingBase = item('F-017', { criteriaIds: ['A-1', 'A-2'] })
    const absorbing = { ...absorbingBase, proof: pureAbsorbingProof(absorbingBase) }
    const record = disposableRecord(absorbedBase, absorbing, fullMapping())
    const ghostRecord = {
      ...record,
      recordedBy: 'ghost-owner',
      gateRecord: {
        ...ownerGateRecord('absorption.record'),
        identityId: 'ghost-owner',
        identityKind: 'owner' as const,
      },
    }
    const ghostAbsorbed: PortItem = { ...absorbedBase, absorbedBy: ghostRecord }
    const ghostState = assessAbsorption(ghostAbsorbed, {
      items: [ghostAbsorbed, absorbing],
      ownerIdentityId: 'owner',
      trustedLegacyQualificationById: new Set(['F-017']),
    })
    expect(ghostState.complete).toBe(false)
    expect(ghostState.blockers.join(' ')).toContain(
      'does not match the current owner identity owner',
    )
    const ghostDisposed: PortItem = {
      ...absorbedBase,
      absorbedBy: {
        ...record,
        disposition: {
          decisionRef: 'shared:Decision/adr-d',
          by: 'ghost-owner',
          at: ISO,
          gateRecord: {
            ...ownerGateRecord('absorption.dispose', ISO, 'absorbed item disposed'),
            identityId: 'ghost-owner',
            identityKind: 'owner' as const,
          },
        },
      },
    }
    const ghostDisposedState = assessAbsorption(ghostDisposed, {
      items: [ghostDisposed, absorbing],
      ownerIdentityId: 'owner',
      trustedLegacyQualificationById: new Set(['F-017']),
    })
    expect(ghostDisposedState.disposed).toBe(false)
    expect(ghostDisposedState.blockers.join(' ')).toContain(
      'does not match the current owner identity owner',
    )

    const { registry, absorbing: storedAbsorbing } = registryWithAbsorbing()
    const proof = storedAbsorbing.proof as ProofRecord
    recordAbsorption({
      registryDir: registry,
      itemId: 'F-015',
      absorbingItemId: 'F-017',
      targetRevision: targetRevisionOf(proof),
      proofDigest: proofDigest(proof),
      criteria: fullMapping(),
      decisionRef: 'shared:Decision/adr-1',
      by: 'owner',
      now: () => new Date(ISO),
    })
    const current = findPortItem(registry, 'F-015') as PortItem
    const tampered = savePortItem(registry, {
      ...current,
      absorbedBy: {
        ...(current.absorbedBy as AbsorptionRecord),
        disposition: {
          decisionRef: 'tampered',
          by: 'agent-1',
          at: ISO,
          gateRecord: {
            ...ownerGateRecord('absorption.dispose', ISO, 'absorbed item disposed'),
            identityId: 'agent-1',
            identityKind: 'agent' as const,
          },
        },
      },
    })
    expect(tampered.absorbedBy?.disposition?.decisionRef).toBe('tampered')
    const remediated = disposeAbsorbedItem({
      registryDir: registry,
      itemId: 'F-015',
      decisionRef: 'shared:Decision/adr-remediated',
      by: 'owner',
      now: () => new Date(LATER),
    })
    expect(remediated.absorbedBy?.disposition).toMatchObject({
      decisionRef: 'shared:Decision/adr-remediated',
      by: 'owner',
    })
    expect(remediated.absorbedBy?.disposition?.gateRecord.identityKind).toBe('owner')
    expectAtlasCode(
      () =>
        disposeAbsorbedItem({
          registryDir: registry,
          itemId: 'F-015',
          decisionRef: 'shared:Decision/adr-again',
          by: 'owner',
          now: () => new Date(LATER),
        }),
      ATLAS_CODES.absorptionAlreadyDisposed,
    )
  })
  it('reports an owner identity mismatch consistently on skip, status, board and work view surfaces', () => {
    const { registry, absorbing: storedAbsorbing } = registryWithAbsorbing()
    const proof = storedAbsorbing.proof as ProofRecord
    recordAbsorption({
      registryDir: registry,
      itemId: 'F-015',
      absorbingItemId: 'F-017',
      targetRevision: targetRevisionOf(proof),
      proofDigest: proofDigest(proof),
      criteria: fullMapping(),
      decisionRef: 'shared:Decision/adr-1',
      by: 'owner',
      now: () => new Date(ISO),
    })
    disposeAbsorbedItem({
      registryDir: registry,
      itemId: 'F-015',
      decisionRef: 'shared:Decision/adr-dispose',
      by: 'owner',
      now: () => new Date(LATER),
    })
    const validItems = loadPortItems(registry)
    const validOptions = absorptionOptionsForRegistry(registry, validItems)
    const validAbsorbed = validItems.find((item) => item.id === 'F-015') as PortItem
    expect(validOptions.ownerIdentityId).toBe('owner')
    expect(isSkippedByEngineRules(validAbsorbed, [], validOptions)).toBe(true)
    expect(deriveStatus(validAbsorbed, [], [], validOptions).status).toBe('skipped')

    // A different current owner identity invalidates the stored owner gates on every surface.
    const store = loadIdentityStore(registry)
    saveIdentityStore(registry, {
      ...store,
      ownerIdentityId: 'alice',
      identities: [{ id: 'alice', kind: 'owner' }],
    })
    const items = loadPortItems(registry)
    const absorbed = items.find((item) => item.id === 'F-015') as PortItem
    const options = absorptionOptionsForRegistry(registry, items)
    expect(options.ownerIdentityId).toBe('alice')
    expect(findPortItem(registry, 'F-015')?.absorbedBy?.disposition).toBeDefined()
    expect(assessRegistryAbsorption(registry, 'F-015')?.disposed).toBe(false)
    const state = absorptionStateFor(absorbed, options)
    expect(state?.disposed).toBe(false)
    expect(state?.blockers.join(' ')).toContain('does not match the current owner identity alice')
    expect(isSkippedByEngineRules(absorbed, [], options)).toBe(false)
    const status = deriveStatus(absorbed, [], [], options)
    expect(status.status).not.toBe('skipped')
    expect(status.reason).toContain('does not match the current owner identity alice')
    const board = deriveBoardState(absorbed, undefined, [], [], options)
    expect(board.column).toBe('blocked')
    expect(board.absorptionBlockers.join(' ')).toContain(
      'does not match the current owner identity alice',
    )
    const row = buildWorkView(items, { schemaVersion: 1, entries: [] }, registry).rows.find(
      (entry) => entry.itemId === 'F-015',
    )
    expect(row?.status).not.toBe('skipped')
    expect(row?.column).toBe('blocked')
    expect(row?.absorption?.disposed).toBe(false)
    expect(row?.absorption?.blockers.join(' ')).toContain(
      'does not match the current owner identity alice',
    )
  })

  it('allows valid disposal once for a renamed non-default owner identity', () => {
    const { registry, absorbing: storedAbsorbing } = registryWithAbsorbing()
    const store = loadIdentityStore(registry)
    saveIdentityStore(registry, {
      ...store,
      ownerIdentityId: 'alice',
      identities: [{ id: 'alice', kind: 'owner' }],
    })
    const proof = storedAbsorbing.proof as ProofRecord
    recordAbsorption({
      registryDir: registry,
      itemId: 'F-015',
      absorbingItemId: 'F-017',
      targetRevision: targetRevisionOf(proof),
      proofDigest: proofDigest(proof),
      criteria: fullMapping(),
      decisionRef: 'shared:Decision/adr-alice',
      by: 'owner',
      now: () => new Date(ISO),
    })
    expect(findPortItem(registry, 'F-015')?.absorbedBy?.recordedBy).toBe('alice')
    disposeAbsorbedItem({
      registryDir: registry,
      itemId: 'F-015',
      decisionRef: 'shared:Decision/adr-alice-dispose',
      by: 'owner',
      now: () => new Date(LATER),
    })
    const items = loadPortItems(registry)
    const absorbed = items.find((item) => item.id === 'F-015') as PortItem
    const options = absorptionOptionsForRegistry(registry, items)
    expect(options.ownerIdentityId).toBe('alice')
    expect(absorbed.absorbedBy?.disposition?.gateRecord.identityId).toBe('alice')
    expect(assessRegistryAbsorption(registry, 'F-015')?.disposed).toBe(true)
    expect(isSkippedByEngineRules(absorbed, [], options)).toBe(true)
    expect(deriveStatus(absorbed, [], [], options).status).toBe('skipped')
    const row = buildWorkView(items, { schemaVersion: 1, entries: [] }, registry).rows.find(
      (entry) => entry.itemId === 'F-015',
    )
    expect(row?.status).toBe('skipped')
    expect(row?.column).toBeNull()
    expect(row?.absorption?.disposed).toBe(true)
  })
})
