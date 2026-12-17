import type {
  AbsorptionCoveredBy,
  AbsorptionDisposition,
  AbsorptionRecord,
  AbsorptionTargetRevision,
  GateRecord,
  PortItem,
} from '../../shared/contracts.ts'
import {
  ABSORPTION_DISPOSE_ACTION,
  ABSORPTION_RECORD_ACTION,
  absorptionGateRefusalReason,
} from '../../shared/gate-authority.ts'
import { criteriaGate } from '../criteria/gate.ts'
import { proofDigest } from '../proof/digest.ts'
import { type ProofTrustOptions, proofBlockers } from '../status/engine.ts'

/** One criterion's derived absorption state: explicitly covered or unresolved. */
export interface AbsorptionCriterionState {
  criterionId: string
  status: 'covered' | 'unresolved'
  coveredBy: AbsorptionCoveredBy[]
  blockers: string[]
}

/** Derived absorption provenance and blockers for one absorbed item. */
export interface AbsorptionState {
  present: boolean
  absorbingItemId: string | null
  absorbedCriteriaRevision: number | null
  absorbingCriteriaRevision: number | null
  targetRevision: AbsorptionTargetRevision | null
  proofDigest: string | null
  recordedBy: string | null
  recordedAt: string | null
  gateRecord?: GateRecord | undefined
  decisionRef: string | null
  criteria: AbsorptionCriterionState[]
  coveredCount: number
  unresolvedCount: number
  /** True when every absorbed criterion is explicitly covered and traceable. */
  complete: boolean
  /** True when an owner disposition is recorded and still valid. */
  disposed: boolean
  dispositionValid: boolean
  disposition: AbsorptionDisposition | null
  /** Blockers preventing disposal and Done; includes missing owner disposition when coverage is complete. */
  blockers: string[]
  /** Blockers from the absorption record and coverage itself (before disposal state). */
  recordBlockers: string[]
}

export interface AbsorptionContext {
  /** Every registry item, so the absorbing item and cycles can be resolved. */
  items: readonly PortItem[]
  /** Registry proof blockers (qualification, suite integrity) keyed by item id. */
  registryProofBlockersById?: ReadonlyMap<string, readonly string[]> | undefined
  /** Item ids whose legacy-trusted-migration qualification was authenticated. */
  trustedLegacyQualificationById?: ReadonlySet<string> | undefined
  /** Current owner identity id from the registry identity store when available. */
  ownerIdentityId?: string | undefined
  /** Evaluate an isolated validation-only item in a validation-classified workspace. */
  validation?: boolean | undefined
}

const OWNER_CONFIRMATION_BLOCKER = 'owner confirmation is missing'

function absentState(): AbsorptionState {
  return {
    present: false,
    absorbingItemId: null,
    absorbedCriteriaRevision: null,
    absorbingCriteriaRevision: null,
    targetRevision: null,
    proofDigest: null,
    recordedBy: null,
    recordedAt: null,
    decisionRef: null,
    criteria: [],
    coveredCount: 0,
    unresolvedCount: 0,
    complete: false,
    disposed: false,
    dispositionValid: false,
    disposition: null,
    blockers: [],
    recordBlockers: [],
  }
}

/** Evidence pointers observable on the absorbing item, for traceability checks. */
export function absorbingEvidencePointers(item: PortItem): Set<string> {
  const pointers = new Set<string>()
  for (const criterion of item.criteria?.entries ?? []) {
    for (const pointer of criterion.evidence) pointers.add(pointer)
  }
  for (const check of item.proof?.behaviourChecks ?? []) pointers.add(check.evidence)
  for (const pointer of item.evidence ?? []) pointers.add(pointer)
  for (const entry of item.mappingEvidence ?? []) {
    pointers.add(typeof entry === 'string' ? entry : entry.pointer)
  }
  for (const pointer of item.tierPointers ?? []) pointers.add(pointer.pointer)
  for (const tier of item.proof?.tiers ?? []) {
    pointers.add(tier.sourcePointer)
    if (tier.targetPointer !== undefined) pointers.add(tier.targetPointer)
  }
  for (const evidence of item.proof?.independentAcceptance?.sourceEvidence ?? []) {
    pointers.add(evidence.pointer)
  }
  return pointers
}

function targetRevisionMatches(
  recorded: AbsorptionTargetRevision,
  implementation: {
    portingRunId: string
    branch: string
    baseCommit: string
    headCommit: string
    treeHash: string
  },
): string | undefined {
  if (
    recorded.portingRunId !== implementation.portingRunId ||
    recorded.branch !== implementation.branch ||
    recorded.baseCommit !== implementation.baseCommit ||
    recorded.headCommit !== implementation.headCommit ||
    recorded.treeHash !== implementation.treeHash
  ) {
    return `recorded target revision ${recorded.branch}@${recorded.headCommit} tree ${recorded.treeHash} does not match current supporting implementation ${implementation.branch}@${implementation.headCommit} tree ${implementation.treeHash}`
  }
  return undefined
}

function absorptionCyclePath(
  itemId: string,
  record: AbsorptionRecord,
  byId: ReadonlyMap<string, PortItem>,
): string[] | null {
  const path: string[] = []
  const seen = new Set<string>()
  let current: string | undefined = itemId
  let currentRecord: AbsorptionRecord | undefined = record
  while (currentRecord !== undefined) {
    if (seen.has(current)) {
      return [...path, current]
    }
    seen.add(current)
    path.push(current)
    current = currentRecord.itemId
    if (current === itemId) return [...path, current]
    currentRecord = byId.get(current)?.absorbedBy
  }
  return null
}

/**
 * Revalidate absorption provenance for one item against the registry items.
 * Pure over its inputs: every criterion is explicit or unresolved, and stale
 * proof/revision/implementation bindings never count as valid coverage.
 */
export function assessAbsorption(item: PortItem, context: AbsorptionContext): AbsorptionState {
  const record = item.absorbedBy
  if (record === undefined) return absentState()
  const validation = context.validation === true
  const byId = new Map(context.items.map((entry) => [entry.id, entry]))
  if (!byId.has(item.id)) byId.set(item.id, item)
  const recordBlockers: string[] = []
  const pushUnique = (list: string[], value: string): void => {
    if (!list.includes(value)) list.push(value)
  }

  const gateRefusal = absorptionGateRefusalReason(
    record.gateRecord,
    ABSORPTION_RECORD_ACTION,
    'absorption record',
    { validation },
  )
  if (gateRefusal !== undefined) recordBlockers.push(gateRefusal)
  if (
    !validation &&
    context.ownerIdentityId !== undefined &&
    record.gateRecord.identityId !== context.ownerIdentityId
  ) {
    recordBlockers.push(
      `absorption record identity ${record.gateRecord.identityId} does not match the current owner identity ${context.ownerIdentityId}`,
    )
  }
  if (record.recordedBy !== record.gateRecord.identityId) {
    recordBlockers.push(
      `absorption recordedBy ${record.recordedBy} does not match the bound identity ${record.gateRecord.identityId}`,
    )
  }
  if (record.recordedAt !== record.gateRecord.at) {
    recordBlockers.push(
      `absorption recordedAt ${record.recordedAt} does not match the gate record time ${record.gateRecord.at}`,
    )
  }
  if (record.decisionRef.trim() === '') {
    recordBlockers.push('absorption has no owner decision reference')
  }

  if (record.itemId === item.id) {
    recordBlockers.push(`item ${item.id} cannot be absorbed by itself`)
  }
  const absorbing = byId.get(record.itemId)
  if (absorbing === undefined) {
    recordBlockers.push(`absorbing item ${record.itemId} is not present in the registry`)
  }
  const cycle = absorptionCyclePath(item.id, record, byId)
  if (cycle !== null) {
    recordBlockers.push(`absorption chain is circular: ${cycle.join(' -> ')}`)
  }

  const absorbedEntries = item.criteria?.entries ?? []
  if (item.criteria === undefined) {
    recordBlockers.push(`absorbed item ${item.id} has no acceptance criteria recorded`)
  } else if (absorbedEntries.length === 0) {
    recordBlockers.push(`absorbed item ${item.id} has no criteria entries to cover`)
  }
  const currentAbsorbedRevision = item.criteria?.revision ?? 0
  if (record.absorbedCriteriaRevision !== currentAbsorbedRevision) {
    recordBlockers.push(
      `absorbed criteria revision is stale: absorption is bound to revision ${record.absorbedCriteriaRevision}, current revision is ${currentAbsorbedRevision}`,
    )
  }

  const absorbingEntries = absorbing?.criteria?.entries ?? []
  if (absorbing !== undefined) {
    if (absorbing.criteria === undefined) {
      recordBlockers.push(`absorbing item ${absorbing.id} has no acceptance criteria recorded`)
    }
    const currentAbsorbingRevision = absorbing.criteria?.revision ?? 0
    if (record.absorbingCriteriaRevision !== currentAbsorbingRevision) {
      recordBlockers.push(
        `absorbing criteria revision is stale: absorption is bound to revision ${record.absorbingCriteriaRevision}, current revision is ${currentAbsorbingRevision}`,
      )
    }
    const gateBlockers = criteriaGate(absorbing.criteria, { validation }).blockers
    for (const blocker of gateBlockers) {
      recordBlockers.push(`absorbing item ${absorbing.id} criteria gate: ${blocker}`)
    }
    const proof = absorbing.proof
    if (proof === undefined) {
      recordBlockers.push(`absorbing item ${absorbing.id} has no proof record`)
    } else {
      const currentDigest = proofDigest(proof)
      if (currentDigest !== record.proofDigest) {
        recordBlockers.push(
          `absorbing proof digest is stale: absorption is bound to ${record.proofDigest}, current proof digest is ${currentDigest}`,
        )
      }
      if (proof.validationOnly === true && !validation) {
        recordBlockers.push(`absorbing item ${absorbing.id} proof is validation-only`)
      }
      const implementation = proof.authoritativeValidation?.implementationRevision
      if (implementation === undefined) {
        recordBlockers.push(
          `absorbing item ${absorbing.id} proof has no authoritative implementation revision binding to validate the target revision against`,
        )
      } else {
        const mismatch = targetRevisionMatches(record.targetRevision, implementation)
        if (mismatch !== undefined) recordBlockers.push(mismatch)
      }
      const acceptanceTarget = proof.independentAcceptance?.target
      if (acceptanceTarget !== undefined) {
        const mismatch = targetRevisionMatches(record.targetRevision, acceptanceTarget)
        if (mismatch !== undefined) {
          recordBlockers.push(`independent acceptance target mismatch: ${mismatch}`)
        }
      }
      const trustOptions: ProofTrustOptions = {
        trustedLegacyQualification:
          context.trustedLegacyQualificationById?.has(absorbing.id) ?? false,
        validation,
      }
      for (const blocker of proofBlockers(proof, absorbing, trustOptions)) {
        if (blocker === OWNER_CONFIRMATION_BLOCKER) continue
        pushUnique(recordBlockers, `absorbing item ${absorbing.id} supporting proof: ${blocker}`)
      }
      for (const blocker of context.registryProofBlockersById?.get(absorbing.id) ?? []) {
        pushUnique(recordBlockers, `absorbing item ${absorbing.id} proof record: ${blocker}`)
      }
    }
  }

  const mappedIds = new Set<string>()
  for (const mapping of record.criteria) {
    if (mappedIds.has(mapping.criterionId)) {
      recordBlockers.push(`absorbed criterion ${mapping.criterionId} is assigned twice`)
    }
    mappedIds.add(mapping.criterionId)
    if (!absorbedEntries.some((entry) => entry.id === mapping.criterionId)) {
      recordBlockers.push(
        `absorption names unknown absorbed criterion ${mapping.criterionId} on item ${item.id}`,
      )
    }
  }

  const evidencePointers =
    absorbing === undefined ? new Set<string>() : absorbingEvidencePointers(absorbing)
  const criterionBlockerList: string[] = []
  const criterionStates: AbsorptionCriterionState[] = absorbedEntries.map((criterion) => {
    const mapping = record.criteria.find((entry) => entry.criterionId === criterion.id)
    if (mapping === undefined) {
      const blocker = `criterion "${criterion.id}" is unresolved: no explicit absorption mapping is recorded`
      pushUnique(criterionBlockerList, blocker)
      return {
        criterionId: criterion.id,
        status: 'unresolved',
        coveredBy: [],
        blockers: [blocker],
      }
    }
    const blockers: string[] = []
    const seenCoverCriteria = new Set<string>()
    const seenChecks = new Set<string>()
    const seenEvidence = new Set<string>()
    for (const cover of mapping.coveredBy) {
      if (seenCoverCriteria.has(cover.criterionId)) {
        blockers.push(`absorbing criterion "${cover.criterionId}" is mapped twice`)
      }
      seenCoverCriteria.add(cover.criterionId)
      if (
        absorbing !== undefined &&
        !absorbingEntries.some((entry) => entry.id === cover.criterionId)
      ) {
        blockers.push(
          `absorbing criterion "${cover.criterionId}" does not exist on ${absorbing.id} at criteria revision ${absorbing.criteria?.revision ?? 0}`,
        )
      }
      for (const checkName of cover.checkNames) {
        if (seenChecks.has(checkName)) {
          blockers.push(`absorbing check "${checkName}" is referenced twice`)
        }
        seenChecks.add(checkName)
        const check = absorbing?.proof?.behaviourChecks.find((entry) => entry.name === checkName)
        if (check === undefined) {
          blockers.push(
            `absorbing check "${checkName}" is not recorded on the proof for ${record.itemId}`,
          )
        } else if (check.result !== 'passed') {
          blockers.push(
            `absorbing check "${checkName}" on ${record.itemId} did not pass (${check.result})`,
          )
        }
      }
      for (const pointer of cover.evidence) {
        if (seenEvidence.has(pointer)) {
          blockers.push(`absorbing evidence "${pointer}" is referenced twice`)
        }
        seenEvidence.add(pointer)
        if (!evidencePointers.has(pointer)) {
          blockers.push(`absorbing evidence "${pointer}" is not traceable on ${record.itemId}`)
        }
      }
    }
    const criterionBlockers = blockers.map(
      (blocker) => `criterion "${criterion.id}" is unresolved: ${blocker}`,
    )
    for (const blocker of criterionBlockers) pushUnique(criterionBlockerList, blocker)
    const covered = blockers.length === 0 && recordBlockers.length === 0
    return {
      criterionId: criterion.id,
      status: covered ? 'covered' : 'unresolved',
      coveredBy: mapping.coveredBy.map((cover) => ({
        criterionId: cover.criterionId,
        checkNames: [...cover.checkNames],
        evidence: [...cover.evidence],
      })),
      blockers: criterionBlockers,
    }
  })

  const allRecordBlockers = [...recordBlockers, ...criterionBlockerList]
  const complete =
    allRecordBlockers.length === 0 &&
    absorbedEntries.length > 0 &&
    criterionStates.length > 0 &&
    criterionStates.every((entry) => entry.status === 'covered')
  const disposition = record.disposition ?? null
  const dispositionBlockers: string[] = []
  if (disposition !== null) {
    const disposalRefusal = absorptionGateRefusalReason(
      disposition.gateRecord,
      ABSORPTION_DISPOSE_ACTION,
      'absorption disposal',
      { validation },
    )
    if (disposalRefusal !== undefined) dispositionBlockers.push(disposalRefusal)
    if (
      !validation &&
      context.ownerIdentityId !== undefined &&
      disposition.gateRecord.identityId !== context.ownerIdentityId
    ) {
      dispositionBlockers.push(
        `absorption disposal identity ${disposition.gateRecord.identityId} does not match the current owner identity ${context.ownerIdentityId}`,
      )
    }
    if (disposition.by !== disposition.gateRecord.identityId) {
      dispositionBlockers.push(
        `absorption disposal by ${disposition.by} does not match the bound identity ${disposition.gateRecord.identityId}`,
      )
    }
    if (disposition.at !== disposition.gateRecord.at) {
      dispositionBlockers.push(
        `absorption disposal time ${disposition.at} does not match the gate record time ${disposition.gateRecord.at}`,
      )
    }
    if (disposition.decisionRef.trim() === '') {
      dispositionBlockers.push('absorption disposal has no owner decision reference')
    }
  }
  const dispositionValid = disposition !== null && dispositionBlockers.length === 0 && complete
  const disposed = dispositionValid
  const blockers = [...allRecordBlockers, ...dispositionBlockers]
  if (blockers.length === 0 && disposition === null) {
    blockers.push(
      `absorption coverage is complete for ${item.id}, but the owner disposal decision reference is missing`,
    )
  }

  return {
    present: true,
    absorbingItemId: record.itemId,
    absorbedCriteriaRevision: record.absorbedCriteriaRevision,
    absorbingCriteriaRevision: record.absorbingCriteriaRevision,
    targetRevision: { ...record.targetRevision },
    proofDigest: record.proofDigest,
    recordedBy: record.recordedBy,
    recordedAt: record.recordedAt,
    gateRecord: record.gateRecord,
    decisionRef: record.decisionRef,
    criteria: criterionStates,
    coveredCount: criterionStates.filter((entry) => entry.status === 'covered').length,
    unresolvedCount: criterionStates.filter((entry) => entry.status === 'unresolved').length,
    complete,
    disposed,
    dispositionValid,
    disposition,
    blockers,
    recordBlockers: allRecordBlockers,
  }
}

/** The absorption blockers for one item from the proof trust options context. */
export function absorptionBlockersFor(
  item: PortItem,
  options?: ProofTrustOptions | undefined,
): string[] {
  if (item.absorbedBy === undefined) return []
  const items = options?.absorptionItems ?? [item]
  return assessAbsorption(item, {
    items,
    registryProofBlockersById: options?.registryProofBlockersById,
    trustedLegacyQualificationById: options?.trustedLegacyQualificationById,
    ownerIdentityId: options?.ownerIdentityId,
    validation: options?.validation,
  }).blockers
}

export function absorptionStateFor(
  item: PortItem,
  options?: ProofTrustOptions | undefined,
): AbsorptionState | null {
  if (item.absorbedBy === undefined) return null
  return assessAbsorption(item, {
    items: options?.absorptionItems ?? [item],
    registryProofBlockersById: options?.registryProofBlockersById,
    trustedLegacyQualificationById: options?.trustedLegacyQualificationById,
    ownerIdentityId: options?.ownerIdentityId,
    validation: options?.validation,
  })
}
