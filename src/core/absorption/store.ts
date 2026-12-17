import { join } from 'node:path'
import { z } from 'zod'
import {
  type AbsorptionRecord,
  absorptionCriterionMappingSchema,
  absorptionRecordSchema,
  absorptionTargetRevisionSchema,
  type PortItem,
  sha256HexSchema,
} from '../../shared/contracts.ts'
import { ABSORPTION_DISPOSE_ACTION, ABSORPTION_RECORD_ACTION } from '../../shared/gate-authority.ts'
import { itemIdSchema } from '../../shared/ids.ts'
import { asJson, type Json } from '../../shared/json.ts'
import { registryProofAssessment } from '../board/registry-blockers.ts'
import { criteriaGate } from '../criteria/gate.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { EventLog } from '../events/log.ts'
import {
  type Authorization,
  authorizeAction,
  eventIdentityFields,
  gateRecordFor,
  isValidationWorkspace,
  loadIdentityStore,
  type ResolvedIdentity,
} from '../identity/store.ts'
import { proofDigest } from '../proof/digest.ts'
import {
  isValidationSimulationItem,
  loadPortItems,
  requirePortItem,
  savePortItem,
} from '../registry/items.ts'
import { proofBlockers } from '../status/engine.ts'
import { type AbsorptionContext, absorbingEvidencePointers, assessAbsorption } from './rules.ts'

/**
 * Absorption writes (ticket #201): explicit absorbedBy provenance and owner
 * disposal. Both are human owner gates: the bound identity must be the owner
 * in a production workspace with no delegated or validation-only authority,
 * and every refusal writes nothing. Coverage stays criterion-level and
 * revalidated: stale revisions, proofs or target trees are refused, and a
 * partial mapping leaves uncovered criteria unresolved.
 */

export interface AbsorptionWriteOptions {
  registryDir: string
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
  /** Actual identity bound by the server/CLI (D38); absent uses the implicit owner. */
  identity?: string | ResolvedIdentity | undefined
}

/** The file/server payload for the absorption mapping itself. */
export const absorptionDraftSchema = z.strictObject({
  targetRevision: absorptionTargetRevisionSchema,
  proofDigest: sha256HexSchema,
  criteria: z.array(absorptionCriterionMappingSchema).min(1),
})
export type AbsorptionDraft = z.infer<typeof absorptionDraftSchema>

export interface RecordAbsorptionInput extends AbsorptionWriteOptions {
  itemId: string
  absorbingItemId: string
  targetRevision: AbsorptionDraft['targetRevision']
  proofDigest: string
  criteria: AbsorptionDraft['criteria']
  decisionRef: string
  /** Explicitly refresh an existing mapping for the same absorbing item. */
  replace?: boolean | undefined
  by: string
}

function clock(options: AbsorptionWriteOptions): string {
  return (options.now ?? (() => new Date()))().toISOString()
}

function authorizeAbsorptionOwner(
  options: AbsorptionWriteOptions,
  action: typeof ABSORPTION_RECORD_ACTION | typeof ABSORPTION_DISPOSE_ACTION,
  by: string,
): Authorization {
  const store = loadIdentityStore(options.registryDir)
  const identityId =
    options.identity === undefined
      ? store.ownerIdentityId
      : typeof options.identity === 'string'
        ? options.identity
        : options.identity.id
  const authorization = authorizeAction({
    registryDir: options.registryDir,
    identity: identityId,
    action,
    by,
    store,
    ...(options.now === undefined ? {} : { now: options.now() }),
  })
  const validationSimulation =
    authorization.validationOnly && authorization.workspaceClassification === 'validation'
  const simulationAuthorityOk =
    validationSimulation &&
    (authorization.identityKind === 'owner' || authorization.identityKind === 'validation')
  const productionAuthorityOk =
    !authorization.validationOnly &&
    authorization.identityKind === 'owner' &&
    authorization.delegatedAuthority === null &&
    authorization.workspaceClassification === 'production'
  if (!simulationAuthorityOk && !productionAuthorityOk) {
    throw new AtlasError({
      code: ATLAS_CODES.absorptionOwnerRequired,
      message: `Absorption ${action === ABSORPTION_RECORD_ACTION ? 'recording' : 'disposal'} requires the human owner`,
      why: 'absorption provenance and disposal are owner gates: agents, delegated operators and production views cannot approve or dispose work; a validation-classified workspace accepts only validation-only owner or validation simulation',
      fix: 'Act with the owner identity in a production-classified workspace, or simulate as a validation identity in a validation-classified workspace',
      preserved: 'nothing was changed: no absorption record or disposition was written',
    })
  }
  return authorization
}

function eventLogFor(options: AbsorptionWriteOptions): EventLog {
  return options.eventLog ?? new EventLog(join(options.registryDir, 'events.jsonl'))
}

function fail(code: string, message: string, why: string, fix: string, preserved: string): never {
  throw new AtlasError({ code, message, why, fix, preserved })
}

function absorptionContextFor(
  registryDir: string,
  items: readonly PortItem[],
  options: { validationForItem?: ((item: PortItem) => boolean) | undefined } = {},
): AbsorptionContext {
  const registryProofBlockersById = new Map<string, string[]>()
  const trustedLegacyQualificationById = new Set<string>()
  for (const item of items) {
    if (item.proof === undefined) continue
    const validation = options.validationForItem?.(item) ?? false
    const assessment = registryProofAssessment(registryDir, item, { validation })
    if (assessment.blockers.length > 0) {
      registryProofBlockersById.set(item.id, assessment.blockers)
    }
    if (assessment.trustedLegacyQualification) trustedLegacyQualificationById.add(item.id)
  }
  const ownerIdentityId = loadIdentityStore(registryDir).ownerIdentityId
  return { items, registryProofBlockersById, trustedLegacyQualificationById, ownerIdentityId }
}

function cycleInChain(
  itemId: string,
  absorbingItemId: string,
  byId: ReadonlyMap<string, PortItem>,
): string[] | null {
  const seen = new Set<string>([itemId])
  const path: string[] = [itemId, absorbingItemId]
  let current: string | undefined = absorbingItemId
  while (current !== undefined) {
    if (seen.has(current)) return path
    seen.add(current)
    current = byId.get(current)?.absorbedBy?.itemId
    if (current !== undefined) path.push(current)
  }
  return null
}

export function recordAbsorption(input: RecordAbsorptionInput): PortItem {
  const authorization = authorizeAbsorptionOwner(input, ABSORPTION_RECORD_ACTION, input.by)
  const itemIdResult = itemIdSchema.safeParse(input.itemId)
  const absorbingIdResult = itemIdSchema.safeParse(input.absorbingItemId)
  if (!itemIdResult.success || !absorbingIdResult.success) {
    fail(
      ATLAS_CODES.absorptionUnknownItem,
      `Absorption names an unknown item`,
      `itemId ${JSON.stringify(input.itemId)} or absorbing item id ${JSON.stringify(input.absorbingItemId)} is not a valid item id`,
      'Pass the absorbed and absorbing item ids (F-012 style), then retry',
      'nothing was changed: no absorption record was written',
    )
  }
  const draft = absorptionDraftSchema.safeParse({
    targetRevision: input.targetRevision,
    proofDigest: input.proofDigest,
    criteria: input.criteria,
  })
  if (!draft.success) {
    fail(
      ATLAS_CODES.absorptionInvalid,
      `The absorption mapping for ${input.itemId} is not valid`,
      draft.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
      'Send targetRevision, proofDigest and criterion-level criteria mappings with traceable checks and evidence',
      'nothing was changed: no absorption record was written',
    )
  }
  const decisionRef = input.decisionRef.trim()
  if (decisionRef === '') {
    fail(
      ATLAS_CODES.absorptionDecisionRequired,
      `Absorption for ${input.itemId} needs an owner decision reference`,
      'absorption provenance must cite the owner decision it rests on',
      'Pass the owner decision reference, then retry',
      'nothing was changed: no absorption record was written',
    )
  }
  const items = loadPortItems(input.registryDir)
  const byId = new Map(items.map((item) => [item.id, item]))
  const item = byId.get(input.itemId)
  if (item === undefined) {
    fail(
      ATLAS_CODES.absorptionUnknownItem,
      `No port item ${input.itemId}`,
      `No file under the registry items folder carries the id ${input.itemId}`,
      'Read the item ids from the registry, then retry',
      'nothing was changed: no absorption record was written',
    )
  }
  if (authorization.validationOnly && item.validationOnly !== true) {
    fail(
      ATLAS_CODES.validationWriteUnsupported,
      `Validation simulation cannot record absorption on production item ${item.id}`,
      'validation absorption writes only to validation-created simulation items; production items keep their own absorption state',
      'Replay absorption against a validation-created item, or act in a production-classified workspace as the owner',
      'nothing was changed: no absorption record was written',
    )
  }
  const absorbing = byId.get(input.absorbingItemId)
  if (absorbing === undefined) {
    fail(
      ATLAS_CODES.absorptionUnknownItem,
      `No absorbing port item ${input.absorbingItemId}`,
      `No file under the registry items folder carries the id ${input.absorbingItemId}`,
      'Read the item ids from the registry, then retry with an existing absorbing item',
      'nothing was changed: no absorption record was written',
    )
  }
  if (input.itemId === input.absorbingItemId) {
    fail(
      ATLAS_CODES.absorptionSelf,
      `Item ${input.itemId} cannot be absorbed by itself`,
      'absorbedBy must point from the absorbed item to a different absorbing item',
      'Name a different absorbing item, then retry',
      'nothing was changed: no absorption record was written',
    )
  }
  const existing = item.absorbedBy
  if (existing !== undefined) {
    if (existing.itemId !== input.absorbingItemId) {
      fail(
        ATLAS_CODES.absorptionConflict,
        `Item ${input.itemId} is already absorbed by ${existing.itemId}`,
        `an absorbed item has one absorbing item; conflicting assignment to ${input.absorbingItemId} is refused`,
        `Use absorbing item ${existing.itemId}, or remove the existing absorption explicitly before reassigning`,
        'nothing was changed: no absorption record was written',
      )
    }
    if (input.replace !== true) {
      fail(
        ATLAS_CODES.absorptionDuplicate,
        `Item ${input.itemId} already has an absorption record for ${input.absorbingItemId}`,
        'duplicate absorption assignments and double counting are refused',
        'Pass replace to refresh the existing mapping against a newer proof or criteria revision',
        'nothing was changed: no absorption record was written',
      )
    }
  }
  const cycle = cycleInChain(input.itemId, input.absorbingItemId, byId)
  if (cycle !== null) {
    fail(
      ATLAS_CODES.absorptionCycle,
      `Absorption of ${input.itemId} by ${input.absorbingItemId} would create a circular chain`,
      `absorption chain would cycle: ${cycle.join(' -> ')}`,
      'Point the absorption at an item outside that chain, then retry',
      'nothing was changed: no absorption record was written',
    )
  }
  const absorbedCriteria = item.criteria
  if (absorbedCriteria === undefined || absorbedCriteria.entries.length === 0) {
    fail(
      ATLAS_CODES.absorptionIncomplete,
      `Item ${input.itemId} has no criteria to absorb`,
      'absorption maps each absorbed criterion explicitly, so the absorbed item needs recorded criteria entries',
      'Draft the criteria for the absorbed item first, then record absorption',
      'nothing was changed: no absorption record was written',
    )
  }
  const absorbingCriteria = absorbing.criteria
  if (absorbingCriteria === undefined || absorbingCriteria.entries.length === 0) {
    fail(
      ATLAS_CODES.absorptionUnknownCriterion,
      `Absorbing item ${input.absorbingItemId} has no criteria recorded`,
      'each criterion mapping must trace to a criterion on the absorbing item',
      'Draft and approve the absorbing item criteria first, then retry',
      'nothing was changed: no absorption record was written',
    )
  }
  const mapped = new Set<string>()
  for (const mapping of draft.data.criteria) {
    if (mapped.has(mapping.criterionId)) {
      fail(
        ATLAS_CODES.absorptionDuplicate,
        `Absorbed criterion ${mapping.criterionId} is mapped twice`,
        'duplicate criterion mappings would double count the same absorbed criterion',
        'Keep one mapping per absorbed criterion, then retry',
        'nothing was changed: no absorption record was written',
      )
    }
    mapped.add(mapping.criterionId)
    if (!absorbedCriteria.entries.some((entry) => entry.id === mapping.criterionId)) {
      fail(
        ATLAS_CODES.absorptionUnknownCriterion,
        `Unknown absorbed criterion ${mapping.criterionId} on item ${input.itemId}`,
        `absorbed item ${input.itemId} criteria revision ${absorbedCriteria.revision} has no entry ${mapping.criterionId}`,
        'Map criteria from the current absorbed criteria entries, then retry',
        'nothing was changed: no absorption record was written',
      )
    }
    const covered = new Set<string>()
    const referencedChecks = new Set<string>()
    const referencedEvidence = new Set<string>()
    for (const cover of mapping.coveredBy) {
      if (covered.has(cover.criterionId)) {
        fail(
          ATLAS_CODES.absorptionDuplicate,
          `Absorbing criterion ${cover.criterionId} is mapped twice for ${mapping.criterionId}`,
          'the same absorbing criterion cannot be counted twice for one absorbed criterion',
          'Combine its checks and evidence in one coverage entry, then retry',
          'nothing was changed: no absorption record was written',
        )
      }
      covered.add(cover.criterionId)
      if (!absorbingCriteria.entries.some((entry) => entry.id === cover.criterionId)) {
        fail(
          ATLAS_CODES.absorptionUnknownCriterion,
          `Unknown absorbing criterion ${cover.criterionId} on item ${input.absorbingItemId}`,
          `absorbing item ${input.absorbingItemId} criteria revision ${absorbingCriteria.revision} has no entry ${cover.criterionId}`,
          'Map to criteria that exist on the absorbing item current revision, then retry',
          'nothing was changed: no absorption record was written',
        )
      }
      for (const checkName of cover.checkNames) {
        if (referencedChecks.has(checkName)) {
          fail(
            ATLAS_CODES.absorptionDuplicate,
            `Duplicate absorbing check ${checkName} referenced for ${mapping.criterionId}`,
            'a check cannot be counted twice in the same criterion coverage',
            'List each check once, then retry',
            'nothing was changed: no absorption record was written',
          )
        }
        referencedChecks.add(checkName)
      }
      for (const pointer of cover.evidence) {
        if (referencedEvidence.has(pointer)) {
          fail(
            ATLAS_CODES.absorptionDuplicate,
            `Duplicate absorbing evidence ${pointer} referenced for ${mapping.criterionId}`,
            'an evidence pointer cannot be counted twice in the same criterion coverage',
            'List each evidence pointer once, then retry',
            'nothing was changed: no absorption record was written',
          )
        }
        referencedEvidence.add(pointer)
      }
    }
  }
  const proof = absorbing.proof
  if (proof === undefined) {
    fail(
      ATLAS_CODES.absorptionProofInvalid,
      `Absorbing item ${absorbing.id} has no proof record`,
      'absorption coverage must trace to the absorbing item current proof and supporting implementation',
      'Prove the absorbing item first, then record absorption',
      'nothing was changed: no absorption record was written',
    )
  }
  const currentDigest = proofDigest(proof)
  if (currentDigest !== draft.data.proofDigest) {
    fail(
      ATLAS_CODES.absorptionStale,
      `Absorption for ${input.itemId} is bound to a stale proof digest of ${absorbing.id}`,
      `recorded proof digest ${draft.data.proofDigest} does not match current digest ${currentDigest}`,
      `Read ${absorbing.id} again for its current proof digest, then record absorption`,
      'nothing was changed: no absorption record was written',
    )
  }
  const implementation = proof.authoritativeValidation?.implementationRevision
  if (implementation === undefined) {
    fail(
      ATLAS_CODES.absorptionProofInvalid,
      `Absorbing item ${absorbing.id} proof has no authoritative implementation revision`,
      'absorption target revision and tree hash must bind to the absorbing item current supporting implementation',
      'Run the absorbing item through an authorized product prove path so its proof carries an implementation revision binding, then retry',
      'nothing was changed: no absorption record was written',
    )
  }
  const recordedTarget = draft.data.targetRevision
  if (
    recordedTarget.portingRunId !== implementation.portingRunId ||
    recordedTarget.branch !== implementation.branch ||
    recordedTarget.baseCommit !== implementation.baseCommit ||
    recordedTarget.headCommit !== implementation.headCommit ||
    recordedTarget.treeHash !== implementation.treeHash
  ) {
    fail(
      ATLAS_CODES.absorptionStale,
      `Absorption for ${input.itemId} targets a stale implementation revision of ${absorbing.id}`,
      `recorded target ${recordedTarget.branch}@${recordedTarget.headCommit} tree ${recordedTarget.treeHash} does not match current supporting implementation ${implementation.branch}@${implementation.headCommit} tree ${implementation.treeHash}`,
      `Re-read ${absorbing.id} and its current proof binding, then record absorption against the current revision`,
      'nothing was changed: no absorption record was written',
    )
  }
  const acceptanceTarget = proof.independentAcceptance?.target
  if (
    acceptanceTarget !== undefined &&
    (recordedTarget.portingRunId !== acceptanceTarget.portingRunId ||
      recordedTarget.branch !== acceptanceTarget.branch ||
      recordedTarget.baseCommit !== acceptanceTarget.baseCommit ||
      recordedTarget.headCommit !== acceptanceTarget.headCommit ||
      recordedTarget.treeHash !== acceptanceTarget.treeHash)
  ) {
    fail(
      ATLAS_CODES.absorptionStale,
      `Absorption for ${input.itemId} does not match ${absorbing.id} independent acceptance target`,
      `recorded target ${recordedTarget.branch}@${recordedTarget.headCommit} tree ${recordedTarget.treeHash} does not match acceptance target ${acceptanceTarget.branch}@${acceptanceTarget.headCommit} tree ${acceptanceTarget.treeHash}`,
      'Record absorption against the target revision both proof gates agree on, then retry',
      'nothing was changed: no absorption record was written',
    )
  }
  const validation = authorization.validationOnly
  const assessment = registryProofAssessment(input.registryDir, absorbing, { validation })
  const supportBlockers = [
    ...proofBlockers(proof, absorbing, {
      trustedLegacyQualification: assessment.trustedLegacyQualification,
      validation,
    }).filter((blocker) => blocker !== 'owner confirmation is missing'),
    ...assessment.blockers,
    ...criteriaGate(absorbing.criteria, { validation }).blockers,
  ]
  if (supportBlockers.length > 0) {
    fail(
      ATLAS_CODES.absorptionProofInvalid,
      `Absorbing item ${absorbing.id} does not have valid supporting proof`,
      supportBlockers.join('; '),
      'Resolve the named proof and criteria gate blockers on the absorbing item, then record absorption again',
      'nothing was changed: no absorption record was written',
    )
  }
  const evidencePointers = absorbingEvidencePointers(absorbing)
  for (const mapping of draft.data.criteria) {
    for (const cover of mapping.coveredBy) {
      for (const checkName of cover.checkNames) {
        const check = proof.behaviourChecks.find((entry) => entry.name === checkName)
        if (check === undefined) {
          fail(
            ATLAS_CODES.absorptionUnknownCheck,
            `Unknown absorbing check "${checkName}" for ${mapping.criterionId}`,
            `absorbing proof for ${absorbing.id} records no behaviour check named "${checkName}"`,
            'Reference checks that exist on the absorbing proof, then retry',
            'nothing was changed: no absorption record was written',
          )
        }
        if (check.result !== 'passed') {
          fail(
            ATLAS_CODES.absorptionProofInvalid,
            `Absorbing check "${checkName}" did not pass`,
            `absorbing proof check "${checkName}" has result ${check.result}; only successful evidence can cover a criterion`,
            'Re-prove the absorbing item until the referenced checks pass, then retry',
            'nothing was changed: no absorption record was written',
          )
        }
      }
      for (const pointer of cover.evidence) {
        if (!evidencePointers.has(pointer)) {
          fail(
            ATLAS_CODES.absorptionUnknownEvidence,
            `Absorbing evidence "${pointer}" is not traceable for ${mapping.criterionId}`,
            `absorbing item ${absorbing.id} criteria, checks, tiers and mapping evidence do not carry pointer "${pointer}"`,
            'Cite evidence recorded on the absorbing item, then retry',
            'nothing was changed: no absorption record was written',
          )
        }
      }
    }
  }
  const at = clock(input)
  const gateRecord = gateRecordFor(authorization, {
    at,
    decision: 'absorption recorded',
    action: ABSORPTION_RECORD_ACTION,
    criteriaRevision: absorbedCriteria.revision,
  })
  const record: AbsorptionRecord = absorptionRecordSchema.parse({
    schemaVersion: 1,
    itemId: absorbing.id,
    absorbedCriteriaRevision: absorbedCriteria.revision,
    absorbingCriteriaRevision: absorbingCriteria.revision,
    targetRevision: recordedTarget,
    proofDigest: currentDigest,
    criteria: draft.data.criteria,
    recordedBy: authorization.identityId,
    recordedAt: at,
    gateRecord,
    decisionRef,
    ...(validation ? { validationOnly: true } : {}),
  })
  const saved = savePortItem(input.registryDir, { ...item, absorbedBy: record })
  eventLogFor(input).append({
    kind: 'absorption.recorded',
    subjectId: item.id,
    ...eventIdentityFields(authorization, {
      actor: input.by,
      decision: input.replace === true ? 'absorption refreshed' : 'absorption recorded',
      criteriaRevision: absorbedCriteria.revision,
    }),
    time: at,
    before: asJson({ absorbedBy: existing ?? null } as Json),
    after: asJson({
      absorbingItemId: absorbing.id,
      absorbedCriteriaRevision: absorbedCriteria.revision,
      absorbingCriteriaRevision: absorbingCriteria.revision,
      criteria: draft.data.criteria.map((entry) => entry.criterionId),
      proofDigest: currentDigest,
      targetRevision: recordedTarget,
      decisionRef,
      gateRecord,
    } as Json),
  })
  return saved
}

export interface DisposeAbsorbedItemInput extends AbsorptionWriteOptions {
  itemId: string
  decisionRef: string
  by: string
}

/**
 * Dispose of an absorbed item with an owner decision reference. Refused
 * while any criterion is unresolved, any traceability/staleness/proof
 * blocker remains, or the item has no valid absorption record; nothing is
 * written on refusal.
 */
export function disposeAbsorbedItem(input: DisposeAbsorbedItemInput): PortItem {
  const authorization = authorizeAbsorptionOwner(input, ABSORPTION_DISPOSE_ACTION, input.by)
  const decisionRef = input.decisionRef.trim()
  if (decisionRef === '') {
    fail(
      ATLAS_CODES.absorptionDecisionRequired,
      `Disposal of ${input.itemId} needs an owner decision reference`,
      'disposal is an owner gate that must cite its decision reference',
      'Pass the owner decision reference, then retry',
      'nothing was changed: no disposal was recorded',
    )
  }
  const item = requirePortItem(input.registryDir, input.itemId)
  if (authorization.validationOnly && item.validationOnly !== true) {
    fail(
      ATLAS_CODES.validationWriteUnsupported,
      `Validation simulation cannot dispose production item ${item.id}`,
      'validation absorption disposal writes only to validation-created simulation items; production items keep their own absorption state',
      'Replay absorption disposal against a validation-created item, or act in a production-classified workspace as the owner',
      'nothing was changed: no disposal was recorded',
    )
  }
  const items = loadPortItems(input.registryDir)
  const record = item.absorbedBy
  if (record === undefined) {
    fail(
      ATLAS_CODES.absorptionMissing,
      `Item ${input.itemId} has no absorption record to dispose`,
      'disposal only applies to an item with explicit absorbedBy provenance',
      'Record absorption first, then dispose the absorbed item once every criterion is covered',
      'nothing was changed: no disposal was recorded',
    )
  }
  const validation = authorization.validationOnly
  const context = absorptionContextFor(input.registryDir, items, {
    validationForItem: (entry) =>
      entry.validationOnly === true && isValidationWorkspace(input.registryDir),
  })
  const assessment = assessAbsorption(item, { ...context, validation })
  if (record.disposition !== undefined && assessment.dispositionValid && assessment.complete) {
    fail(
      ATLAS_CODES.absorptionAlreadyDisposed,
      `Item ${input.itemId} is already disposed under absorption by ${record.itemId}`,
      `existing disposition cites decision ${record.disposition.decisionRef} by ${record.disposition.by}`,
      'Leave the recorded disposition in place; refresh absorption with replace only if the mapping changed',
      'nothing was changed: the recorded disposition stands',
    )
  }
  if (!assessment.complete || assessment.recordBlockers.length > 0) {
    const blockers = assessment.recordBlockers
    const stale = blockers.some((blocker) =>
      /stale|proof digest|target revision|criteria revision/i.test(blocker),
    )
    const proofInvalid = blockers.some((blocker) =>
      /supporting proof|proof record|no proof/i.test(blocker),
    )
    const code = stale
      ? ATLAS_CODES.absorptionStale
      : proofInvalid
        ? ATLAS_CODES.absorptionProofInvalid
        : ATLAS_CODES.absorptionIncomplete
    fail(
      code,
      `Item ${input.itemId} cannot be disposed: absorption coverage is not complete and valid`,
      blockers.join('; '),
      'Cover every criterion explicitly with traceable successful evidence against the absorbing item current proof and target revision, then retry',
      'nothing was changed: no disposal was recorded',
    )
  }
  const at = clock(input)
  const gateRecord = gateRecordFor(authorization, {
    at,
    decision: 'absorbed item disposed',
    action: ABSORPTION_DISPOSE_ACTION,
    criteriaRevision: item.criteria?.revision ?? 0,
  })
  const disposition = {
    decisionRef,
    by: authorization.identityId,
    at,
    gateRecord,
  }
  const saved = savePortItem(input.registryDir, {
    ...item,
    absorbedBy: { ...record, disposition },
  })
  eventLogFor(input).append({
    kind: 'absorption.disposed',
    subjectId: item.id,
    ...eventIdentityFields(authorization, {
      actor: input.by,
      decision: 'absorbed item disposed',
      criteriaRevision: item.criteria?.revision ?? 0,
    }),
    time: at,
    before: asJson({ disposition: null } as Json),
    after: asJson({
      absorbingItemId: record.itemId,
      decisionRef,
      disposition,
    } as Json),
  })
  return saved
}

/** Run the full absorption assessment for one item from the registry. */
export function assessRegistryAbsorption(
  registryDir: string,
  itemId: string,
  items?: readonly PortItem[],
): ReturnType<typeof assessAbsorption> | null {
  const all = items ?? loadPortItems(registryDir)
  const item = all.find((candidate) => candidate.id === itemId)
  if (item === undefined) return null
  const validation = isValidationSimulationItem(registryDir, item)
  return assessAbsorption(item, {
    ...absorptionContextFor(registryDir, all, {
      validationForItem: (entry) => isValidationSimulationItem(registryDir, entry),
    }),
    validation,
  })
}
