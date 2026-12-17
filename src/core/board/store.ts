import { join } from 'node:path'
import {
  type GateRecord,
  type IndependentAcceptance,
  type PortItem,
  type ProofRecord,
  proofRecordWriteSchema,
} from '../../shared/contracts.ts'
import {
  gateRecordRefusalReason,
  INAPPLICABILITY_APPROVAL_ACTION,
  inapplicabilityApprovalRefusal,
} from '../../shared/gate-authority.ts'
import { asJson } from '../../shared/json.ts'
import {
  inapplicabilitySupportIssue,
  PROOF_TIER_LABELS,
  type ProofTier,
} from '../../shared/vocab.ts'
import { assessAbsorption } from '../absorption/rules.ts'
import { criteriaGate } from '../criteria/gate.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { EventLog } from '../events/log.ts'
import {
  approvalEvidenceAvailable,
  mappingEvidenceIntegrityIssue,
  openGroundingContext,
} from '../evidence-grounding.ts'
import {
  type AuthorityScope,
  type Authorization,
  authorizeAction,
  eventIdentityFields,
  gateRecordFor,
  isValidationWorkspace,
  loadIdentityStore,
  type ResolvedIdentity,
} from '../identity/store.ts'
import { loadQueueRecordForActor } from '../queue/store.ts'
import { loadPortItems, requirePortItem, savePortItem } from '../registry/items.ts'
import { proofBlockers } from '../status/engine.ts'
import type { Workspace } from '../workspace/config.ts'
import { proofQualificationBlockers, qualifyProductProofWrite } from './qualification.ts'
import { registryProofAssessment, registryProofContextForItems } from './registry-blockers.ts'

/**
 * Board writes (ticket #72): the agent return and the owner gate actions.
 * These are the only paths that can move proof toward done.
 *
 * A return records the agent's proof on the item, but every owner approval
 * field the agent may have filled in (exception approvers, the leanness
 * breach approver, tier inapplicability approvers, the owner confirmation)
 * is stripped before saving: an agent cannot approve its own work. The
 * return must name the criteria revision it was written against, and must
 * come from the agent holding the job sheet; a stale revision or a non-holder
 * writes nothing.
 *
 * The owner actions each record who approved and when, on the item and in
 * the event log: approve one exception (named by its target difference),
 * approve one genuinely-not-applicable tier's structured support, approve a
 * leanness breach, and the final done confirmation. Final confirmation
 * refuses while any substantive proof blocker or criteria gate blocker
 * remains, naming them all.
 */

export interface BoardWriteOptions {
  registryDir: string
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
  /** The loaded workspace when a server or CLI already has it in memory. */
  workspace?: Workspace | undefined
  /**
   * The actual identity bound by the server/CLI. When present the gate
   * authority rules (D38) run against the identity store before anything is
   * written, and every approval carries its attribution record. Direct core
   * callers without an identity keep the pre-identity legacy shape.
   */
  identity?: string | ResolvedIdentity | undefined
}

function clock(options: BoardWriteOptions): string {
  return (options.now ?? (() => new Date()))().toISOString()
}

function authorizeBoard(
  options: BoardWriteOptions,
  action: AuthorityScope,
  by: string,
): Authorization | null {
  if (options.identity === undefined) return null
  const identityId = typeof options.identity === 'string' ? options.identity : options.identity.id
  return authorizeAction({
    registryDir: options.registryDir,
    identity: identityId,
    action,
    by,
    ...(options.now === undefined ? {} : { now: options.now() }),
  })
}

/**
 * Authorize the new inapplicability gate action. Direct core callers with no
 * bound identity use the workspace's implicit owner identity (local-first
 * default), so this new action always carries a D38 owner gate record and
 * never falls back to a bare approver string.
 */
function authorizeInapplicabilityGate(options: BoardWriteOptions, by: string): Authorization {
  const explicit = authorizeBoard(options, 'inapplicability.approve', by)
  if (explicit !== null) return explicit
  const store = loadIdentityStore(options.registryDir)
  return authorizeAction({
    registryDir: options.registryDir,
    identity: store.ownerIdentityId,
    action: 'inapplicability.approve',
    by,
    store,
    ...(options.now === undefined ? {} : { now: options.now() }),
  })
}

interface EventMeta {
  authorization?: Authorization | undefined
  decision?: string | undefined
  criteriaRevision?: number | undefined
}

function eventIdentity(
  meta: EventMeta | undefined,
  actor: string,
): Record<string, unknown> | { actor: string } {
  if (meta?.authorization === undefined) return { actor }
  return eventIdentityFields(meta.authorization, {
    actor,
    ...(meta.decision === undefined ? {} : { decision: meta.decision }),
    ...(meta.criteriaRevision === undefined ? {} : { criteriaRevision: meta.criteriaRevision }),
  })
}

function eventLogFor(options: BoardWriteOptions): EventLog {
  return options.eventLog ?? new EventLog(join(options.registryDir, 'events.jsonl'))
}

function record(
  options: BoardWriteOptions,
  kind: string,
  itemId: string,
  actor: string,
  after: Record<string, unknown>,
  meta?: EventMeta,
): void {
  eventLogFor(options).append({
    kind,
    subjectId: itemId,
    ...eventIdentity(meta, actor),
    time: clock(options),
    after: asJson(after),
  } as Parameters<EventLog['append']>[0])
}

function write(
  options: BoardWriteOptions,
  item: PortItem,
  proof: ProofRecord,
  kind: string,
  actor: string,
  after: Record<string, unknown>,
  meta?: EventMeta,
  qualifyProductWrite = false,
): PortItem {
  const nextProof =
    qualifyProductWrite &&
    proof.validationOnly !== true &&
    !isValidationWorkspace(options.registryDir)
      ? qualifyProductProofWrite({
          registryDir: options.registryDir,
          itemId: item.id,
          proof,
          actor: meta?.authorization?.identityId ?? actor,
          ...(options.now === undefined ? {} : { now: options.now }),
        })
      : proof
  const saved = savePortItem(options.registryDir, { ...item, proof: nextProof })
  record(options, kind, item.id, actor, after, meta)
  return saved
}

function proofMissing(itemId: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.boardProofMissing,
    message: `Item ${itemId} has no proof record`,
    why: 'the owner gate actions approve parts of a returned proof record, and none is recorded yet',
    fix: 'Read the item back once the assigned agent has returned proof, then retry',
    preserved: 'the item is unchanged',
  })
}

function requireProof(item: PortItem): ProofRecord {
  if (item.proof === undefined) throw proofMissing(item.id)
  return item.proof
}

function gateBlocked(itemId: string, blockers: readonly string[], fix: string): AtlasError {
  const why = blockers.join('; ')
  return new AtlasError({
    code: ATLAS_CODES.boardGateBlocked,
    message: `The board gate refuses item ${itemId}: ${why}`,
    why,
    fix,
    preserved: 'the proof record is unchanged',
  })
}

/**
 * The proof an agent may return: its own checks and tiers, no owner
 * approvals, and no caller-supplied authoritative validation binding. Only
 * the machine-generated prove path (which sets preserveAuthoritativeValidation)
 * may attach that binding, so an orchestrator cannot forge validation
 * evidence through this return.
 */
function agentProof(proof: ProofRecord, preserveAuthoritativeValidation: boolean): ProofRecord {
  // Independent acceptance evidence is never accepted from an agent return;
  // only the verifier task attaches it through recordIndependentAcceptance.
  // The comparison marker is applied by the authorized board write itself,
  // never read from the returned payload or minted by a plain item save.
  return {
    behaviourChecks: proof.behaviourChecks,
    tiers: proof.tiers.map((entry) => ({
      tier: entry.tier,
      outcome: entry.outcome,
      sourcePointer: entry.sourcePointer,
      ...(entry.targetPointer === undefined ? {} : { targetPointer: entry.targetPointer }),
      ...(entry.rationale === undefined ? {} : { rationale: entry.rationale }),
      ...(entry.inapplicability === undefined
        ? {}
        : {
            inapplicability: {
              basis: entry.inapplicability.basis,
              evidence: [...entry.inapplicability.evidence],
            },
          }),
    })),
    exceptions: proof.exceptions.map((exception) => ({
      tier: exception.tier,
      sourceBehaviour: exception.sourceBehaviour,
      targetDifference: exception.targetDifference,
      reason: exception.reason,
    })),
    ...(proof.leanness === undefined
      ? {}
      : {
          leanness: {
            singleUseHelpers: [...proof.leanness.singleUseHelpers],
            productionLoc: proof.leanness.productionLoc,
            testLoc: proof.leanness.testLoc,
            ...(proof.leanness.normalized === undefined
              ? {}
              : { normalized: proof.leanness.normalized }),
          },
        }),
    ...(preserveAuthoritativeValidation && proof.authoritativeValidation !== undefined
      ? { authoritativeValidation: proof.authoritativeValidation }
      : {}),
  }
}

export interface RecordAgentReturnInput extends BoardWriteOptions {
  itemId: string
  /** The returning agent identity, recorded as the event actor. */
  by: string
  proof: ProofRecord
  /** The criteria revision this proof was written against. */
  expectedCriteriaRevision: number
  /**
   * Internal machine-prove marker: keep the authoritative validation
   * binding. Board/orchestrator returns never set this and have any
   * caller-supplied binding stripped.
   */
  preserveAuthoritativeValidation?: boolean | undefined
  /** Preauthorized holder authorization for the machine prove path only. */
  authorization?: Authorization | undefined
}

/**
 * Record an assigned agent's return: its proof record, with every owner
 * approval stripped. The item lands in being checked when the proof passes
 * apart from owner confirmation, and in blocked with the gaps named when it
 * does not (see derive.ts). Refused for a non-holder and for a stale
 * criteria revision, writing nothing either way.
 */
export function recordAgentReturn(input: RecordAgentReturnInput): PortItem {
  const authorization = input.authorization ?? authorizeBoard(input, 'board.return', input.by)
  const validationOnly =
    authorization?.validationOnly === true || isValidationWorkspace(input.registryDir)
  const item = requirePortItem(input.registryDir, input.itemId)
  const entry = loadQueueRecordForActor(input.registryDir, {
    validationOnly,
  }).entries.find((candidate) => candidate.itemId === input.itemId)
  if (entry?.state !== 'assigned') {
    throw new AtlasError({
      code: ATLAS_CODES.queueNotAssigned,
      message: `Item ${input.itemId} is not assigned`,
      why: 'only the agent holding the job sheet can return its proof',
      fix: 'Assign the item first, then record the return from the holding agent',
      preserved: 'the item is unchanged, with no proof recorded',
    })
  }
  const holder = entry.assignment?.agentId
  const claimedReturner =
    authorization?.identityKind === 'agent' ? authorization.identityId : input.by
  if (holder !== claimedReturner) {
    throw gateBlocked(
      item.id,
      [
        `${claimedReturner} does not hold the job sheet for ${item.id}: held by ${holder ?? '(nobody)'}`,
      ],
      'Return proof as the holding agent, or release and reassign the job sheet first',
    )
  }
  if (authorization !== null && validationOnly && holder !== authorization.identityId) {
    throw gateBlocked(
      item.id,
      [
        `validation identity ${authorization.identityId} does not hold the job sheet for ${item.id}: held by ${holder ?? '(nobody)'}`,
      ],
      'Return simulated proof only for a validation identity assignment, or act with the production holder',
    )
  }
  const currentRevision = item.criteria?.revision ?? 0
  if (input.expectedCriteriaRevision !== currentRevision) {
    throw new AtlasError({
      code: ATLAS_CODES.boardStaleRevision,
      message: `Criteria for ${item.id} are at revision ${currentRevision}, not revision ${input.expectedCriteriaRevision}`,
      why: 'the returned proof was written against a criteria revision that is no longer current',
      fix: `Read criteria revision ${currentRevision} and its job sheet, then return proof against it`,
      preserved: 'the item is unchanged, with no proof recorded',
    })
  }
  if (
    validationOnly &&
    item.proof !== undefined &&
    item.proof.validationOnly !== true &&
    item.validationOnly !== true
  ) {
    return item
  }
  if (
    input.preserveAuthoritativeValidation !== true &&
    item.proof !== undefined &&
    (item.proof.authoritativeValidation !== undefined ||
      item.proof.independentAcceptance !== undefined)
  ) {
    throw new AtlasError({
      code: ATLAS_CODES.boardVerifiedEvidenceProtected,
      message: `Item ${item.id} already carries verified implementation or independent acceptance evidence`,
      why: 'a plain agent board return cannot overwrite or erase authoritative validation evidence or independent acceptance evidence; only the machine prove path or the verifier acceptance path may replace its own evidence',
      fix: 'Leave the verified evidence in place; re-prove the implementation as the holder, or have the verifier run acceptance verification again',
      preserved: 'the item and its verified evidence are unchanged',
    })
  }
  // New returns use the strict write shape: a genuinely-not-applicable claim
  // without structured support (ticket #211) is refused before anything lands.
  const stripped = agentProof(
    proofRecordWriteSchema.parse(input.proof),
    input.preserveAuthoritativeValidation === true,
  )
  const proof = validationOnly ? { ...stripped, validationOnly: true } : stripped
  const at = clock(input)
  return write(
    input,
    item,
    proof,
    'board.returned',
    input.by,
    {
      by: input.by,
      at,
      behaviourChecks: proof.behaviourChecks.length,
      failedChecks: proof.behaviourChecks
        .filter((check) => check.result === 'failed')
        .map((check) => check.name),
      exceptions: proof.exceptions.length,
    },
    {
      authorization: authorization ?? undefined,
      decision: 'proof returned',
      criteriaRevision: currentRevision,
    },
    true,
  )
}

export interface ApproveProofInapplicabilityInput extends BoardWriteOptions {
  itemId: string
  /** Who approves, recorded on the tier entry and in the event log. */
  by: string
  /** The tier whose structured genuinely-not-applicable claim is approved. */
  tier: ProofTier
}

/**
 * Approve one structured genuinely-not-applicable tier claim, recording the
 * owner approver on the tier entry and in the event log. Refused when the
 * tier is absent, is not genuinely-not-applicable, is already approved, or
 * lacks valid structured support (a substantive rationale, tier-matching
 * basis and concrete evidence pointer); nothing is written on refusal.
 */
export function approveProofInapplicability(input: ApproveProofInapplicabilityInput): PortItem {
  const authorization = authorizeInapplicabilityGate(input, input.by)
  const item = requirePortItem(input.registryDir, input.itemId)
  const proof = requireProof(item)
  if (authorization.validationOnly && proof.validationOnly !== true && item.validationOnly !== true)
    return item
  const validation = authorization.validationOnly === true
  const index = proof.tiers.findIndex((entry) => entry.tier === input.tier)
  if (index < 0) {
    throw gateBlocked(
      item.id,
      [`no ${input.tier} tier entry is recorded on the proof`],
      'Have the holding agent return the tier entry before approving its inapplicability',
    )
  }
  const existing = proof.tiers[index] as ProofRecord['tiers'][number]
  const label = PROOF_TIER_LABELS[input.tier]
  if (existing.outcome !== 'genuinely-not-applicable') {
    throw gateBlocked(
      item.id,
      [`${label} (${input.tier}) is ${existing.outcome}, not genuinely-not-applicable`],
      'Approve inapplicability only for a tier entry recorded as genuinely-not-applicable',
    )
  }
  const issue = inapplicabilitySupportIssue(existing)
  if (issue !== undefined) {
    throw gateBlocked(
      item.id,
      [`${label} (${input.tier}) inapplicability cannot be approved: ${issue}`],
      'Have the holding agent return valid structured support (substantive rationale, tier-matching basis and concrete evidence), then approve again',
    )
  }
  if (
    existing.approver !== undefined &&
    inapplicabilityApprovalRefusal(existing, { validation }) === undefined
  ) {
    throw gateBlocked(
      item.id,
      [`${label} (${input.tier}) inapplicability is already approved by ${existing.approver}`],
      'The recorded approval stands; no second approval is written',
    )
  }
  const grounding = openGroundingContext(input.registryDir, input.workspace)
  try {
    const mappingIssue = mappingEvidenceIntegrityIssue(item.mappingEvidence, grounding)
    if (mappingIssue !== undefined) {
      throw gateBlocked(
        item.id,
        [
          `${label} (${input.tier}) inapplicability evidence is not recorded on this item or unverified mapping evidence blocks approval: ${mappingIssue}`,
        ],
        'Re-accept the grounded mapping proposal or hand the item back for valid grounded evidence, then approve again',
      )
    }
    const missingEvidence = existing.inapplicability?.evidence.find(
      (pointer) => !approvalEvidenceAvailable(pointer, item.mappingEvidence, grounding),
    )
    if (missingEvidence !== undefined) {
      throw gateBlocked(
        item.id,
        [
          `${label} (${input.tier}) inapplicability evidence is not recorded on this item or grounded in workspace evidence: ${missingEvidence}`,
        ],
        'Have the holding agent return evidence grounded in the real source or target tree, graph or accepted mapping evidence, then approve again',
      )
    }
  } finally {
    grounding.close()
  }
  const at = clock(input)
  const gateRecord: GateRecord | undefined =
    authorization === null
      ? undefined
      : gateRecordFor(authorization, {
          at,
          decision: 'inapplicability approved',
          action: INAPPLICABILITY_APPROVAL_ACTION,
          ...(item.criteria?.revision === undefined
            ? {}
            : { criteriaRevision: item.criteria.revision }),
        })
  const tiers = proof.tiers.map((entry, candidateIndex) =>
    candidateIndex === index
      ? {
          tier: existing.tier,
          outcome: existing.outcome,
          sourcePointer: existing.sourcePointer,
          ...(existing.targetPointer === undefined
            ? {}
            : { targetPointer: existing.targetPointer }),
          ...(existing.rationale === undefined ? {} : { rationale: existing.rationale }),
          ...(existing.inapplicability === undefined
            ? {}
            : {
                inapplicability: {
                  basis: existing.inapplicability.basis,
                  evidence: [...existing.inapplicability.evidence],
                },
              }),
          approver: input.by,
          ...(gateRecord === undefined ? {} : { gateRecord }),
        }
      : entry,
  )
  return write(
    input,
    item,
    { ...proof, tiers },
    'board.inapplicabilityApproved',
    input.by,
    {
      by: input.by,
      at,
      tier: input.tier,
      ...(gateRecord === undefined ? {} : { gateRecord }),
    },
    {
      authorization: authorization ?? undefined,
      decision: 'inapplicability approved',
      ...(item.criteria?.revision === undefined
        ? {}
        : { criteriaRevision: item.criteria.revision }),
    },
  )
}

export interface ApproveProofExceptionInput extends BoardWriteOptions {
  itemId: string
  /** Who approves, recorded on the exception and in the event log. */
  by: string
  /** The exception to approve, named by its target difference. */
  targetDifference: string
}

/**
 * Approve one unapproved exception on the returned proof, recording the
 * approver and the time. An exception already approved, or no exception
 * with that target difference, refuses without overwriting anything.
 */
export function approveProofException(input: ApproveProofExceptionInput): PortItem {
  const authorization = authorizeBoard(input, 'exception.approve', input.by)
  const item = requirePortItem(input.registryDir, input.itemId)
  const proof = requireProof(item)
  if (
    authorization?.validationOnly === true &&
    proof.validationOnly !== true &&
    item.validationOnly !== true
  )
    return item
  const validation = authorization?.validationOnly === true
  const index = proof.exceptions.findIndex(
    (exception) => exception.targetDifference === input.targetDifference,
  )
  if (index < 0) {
    throw new AtlasError({
      code: ATLAS_CODES.boardExceptionUnknown,
      message: `Item ${item.id} has no exception "${input.targetDifference}"`,
      why: `the proof record names these differences: ${proof.exceptions.map((exception) => exception.targetDifference).join(', ') || '(none)'}`,
      fix: 'Approve an exception by the target difference the proof record carries',
      preserved: 'the proof record is unchanged',
    })
  }
  const existing = proof.exceptions[index] as ProofRecord['exceptions'][number]
  if (
    existing.approver !== undefined &&
    gateRecordRefusalReason(existing.gateRecord, 'exception approval', { validation }) === undefined
  ) {
    throw gateBlocked(
      item.id,
      [`exception "${existing.targetDifference}" is already approved by ${existing.approver}`],
      'The recorded approval stands; no second approval is written',
    )
  }
  const at = clock(input)
  const gateRecord: GateRecord | undefined =
    authorization === null
      ? undefined
      : gateRecordFor(authorization, {
          at,
          decision: 'exception approved',
          ...(item.criteria?.revision === undefined
            ? {}
            : { criteriaRevision: item.criteria.revision }),
        })
  const exceptions = proof.exceptions.map((exception, candidateIndex) =>
    candidateIndex === index
      ? {
          tier: exception.tier,
          sourceBehaviour: exception.sourceBehaviour,
          targetDifference: exception.targetDifference,
          reason: exception.reason,
          approver: input.by,
          ...(gateRecord === undefined ? {} : { gateRecord }),
        }
      : exception,
  )
  return write(
    input,
    item,
    { ...proof, exceptions },
    'board.exceptionApproved',
    input.by,
    {
      by: input.by,
      at,
      targetDifference: input.targetDifference,
      ...(gateRecord === undefined ? {} : { gateRecord }),
    },
    {
      authorization: authorization ?? undefined,
      decision: 'exception approved',
      ...(item.criteria?.revision === undefined
        ? {}
        : { criteriaRevision: item.criteria.revision }),
    },
  )
}

export interface ApproveLeannessBreachInput extends BoardWriteOptions {
  itemId: string
  by: string
}

/**
 * Approve the leanness breach on the returned proof (its single-use
 * helpers), recording the approver and the time. Refused when leanness is
 * unrecorded, when there is no breach, or when already approved.
 */
export function approveLeannessBreach(input: ApproveLeannessBreachInput): PortItem {
  const authorization = authorizeBoard(input, 'leanness.approve', input.by)
  const item = requirePortItem(input.registryDir, input.itemId)
  const proof = requireProof(item)
  if (
    authorization?.validationOnly === true &&
    proof.validationOnly !== true &&
    item.validationOnly !== true
  )
    return item
  const validation = authorization?.validationOnly === true
  if (proof.leanness === undefined) {
    throw gateBlocked(
      item.id,
      ['leanness is not recorded'],
      'Record leanness on the proof, then retry',
    )
  }
  if (proof.leanness.singleUseHelpers.length === 0) {
    throw gateBlocked(
      item.id,
      ['no leanness breach: the proof records no single-use helpers'],
      'Nothing needs approving; approve the remaining gates instead',
    )
  }
  if (
    proof.leanness.breachApprover !== undefined &&
    gateRecordRefusalReason(proof.leanness.gateRecord, 'leanness breach approval', {
      validation,
    }) === undefined
  ) {
    throw gateBlocked(
      item.id,
      [`leanness breach is already approved by ${proof.leanness.breachApprover}`],
      'The recorded approval stands; no second approval is written',
    )
  }
  const at = clock(input)
  const gateRecord: GateRecord | undefined =
    authorization === null
      ? undefined
      : gateRecordFor(authorization, {
          at,
          decision: 'leanness breach approved',
          ...(item.criteria?.revision === undefined
            ? {}
            : { criteriaRevision: item.criteria.revision }),
        })
  const leanness = {
    ...proof.leanness,
    breachApprover: input.by,
    ...(gateRecord === undefined ? {} : { gateRecord }),
  }
  return write(
    input,
    item,
    { ...proof, leanness },
    'board.leannessApproved',
    input.by,
    {
      by: input.by,
      at,
      singleUseHelpers: [...leanness.singleUseHelpers],
      ...(gateRecord === undefined ? {} : { gateRecord }),
    },
    {
      authorization: authorization ?? undefined,
      decision: 'leanness breach approved',
      ...(item.criteria?.revision === undefined
        ? {}
        : { criteriaRevision: item.criteria.revision }),
    },
  )
}

export interface ConfirmItemDoneInput extends BoardWriteOptions {
  itemId: string
  by: string
}

/**
 * The final owner confirmation: the only path that completes a proof
 * record. Refused while any substantive proof blocker (failing check,
 * missing tier, unapproved exception or leanness breach, unrecorded
 * leanness) or criteria gate blocker remains, naming them all; refused
 * again once confirmed, so who confirmed and when is never overwritten.
 */
export function confirmItemDone(input: ConfirmItemDoneInput): PortItem {
  const authorization = authorizeBoard(input, 'done.confirm', input.by)
  const item = requirePortItem(input.registryDir, input.itemId)
  const proof = requireProof(item)
  if (
    authorization?.validationOnly === true &&
    proof.validationOnly !== true &&
    item.validationOnly !== true
  )
    return item
  const validation = authorization?.validationOnly === true && item.validationOnly === true
  if (
    proof.ownerConfirmation !== undefined &&
    gateRecordRefusalReason(proof.ownerConfirmation.gateRecord, 'owner confirmation', {
      validation,
    }) === undefined
  ) {
    throw new AtlasError({
      code: ATLAS_CODES.boardAlreadyConfirmed,
      message: `Item ${item.id} is already confirmed done by ${proof.ownerConfirmation.by}`,
      why: `the owner confirmation at ${proof.ownerConfirmation.at} stands, and a second confirmation would overwrite it`,
      fix: 'Leave the recorded confirmation as it is',
      preserved: 'the proof record is unchanged',
    })
  }
  const proofForBlockers = { ...proof }
  if (proofForBlockers.ownerConfirmation !== undefined) delete proofForBlockers.ownerConfirmation
  const assessment = registryProofAssessment(
    input.registryDir,
    { ...item, proof: proofForBlockers },
    { validation },
  )
  const allItems = loadPortItems(input.registryDir)
  const absorptionContext = registryProofContextForItems(input.registryDir, allItems, {
    validationForItem: (entry) =>
      entry.validationOnly === true || entry.proof?.validationOnly === true,
  })
  const absorption = assessAbsorption(item, {
    items: allItems,
    registryProofBlockersById: absorptionContext.registryProofBlockersById,
    trustedLegacyQualificationById: absorptionContext.trustedLegacyQualificationById,
    ownerIdentityId: absorptionContext.ownerIdentityId,
    validation,
  })
  const trustOptions = {
    trustedLegacyQualification: assessment.trustedLegacyQualification,
    validation,
  }
  const blockers = [
    ...new Set([
      ...proofBlockers(proofForBlockers, item, trustOptions).filter(
        (blocker) => blocker !== 'owner confirmation is missing',
      ),
      ...assessment.blockers,
      ...(absorption.present ? absorption.blockers : []),
      ...(absorption.present && absorption.disposed
        ? [
            `item ${item.id} is absorbed by ${absorption.absorbingItemId} and disposed under owner decision ${absorption.disposition?.decisionRef ?? '(recorded)'}; owner confirmation does not apply`,
          ]
        : []),
      ...criteriaGate(item.criteria, { validation }).blockers,
    ]),
  ]
  // Validation-only items must genuinely pass every simulation gate. A
  // validation approval over a base item's validation proof keeps the earlier
  // lenient behaviour because production views always block that proof.
  if (blockers.length > 0 && !(authorization?.validationOnly === true && !validation)) {
    throw gateBlocked(
      item.id,
      blockers,
      'Pass every named blocker (checks, tiers, exception and leanness approvals, criteria gate), then confirm done',
    )
  }
  const at = clock(input)
  const gateRecord: GateRecord | undefined =
    authorization === null
      ? undefined
      : gateRecordFor(authorization, {
          at,
          decision: 'done confirmed',
          ...(item.criteria?.revision === undefined
            ? {}
            : { criteriaRevision: item.criteria.revision }),
        })
  return write(
    input,
    item,
    {
      ...proof,
      ownerConfirmation: {
        by: input.by,
        at,
        ...(gateRecord === undefined ? {} : { gateRecord }),
      },
    },
    'board.doneConfirmed',
    input.by,
    { by: input.by, at, ...(gateRecord === undefined ? {} : { gateRecord }) },
    {
      authorization: authorization ?? undefined,
      decision: 'done confirmed',
      ...(item.criteria?.revision === undefined
        ? {}
        : { criteriaRevision: item.criteria.revision }),
    },
  )
}

export interface RecordIndependentAcceptanceInput extends BoardWriteOptions {
  itemId: string
  /** The verifier identity recorded as the event actor. */
  by: string
  evidence: IndependentAcceptance
  /** Preauthorized verifier authorization for the verify task only. */
  authorization?: Authorization | undefined
}

/**
 * Record verifier-owned independent acceptance evidence on an item's existing
 * proof. This is the only write path for `independentAcceptance`: it refuses
 * any non-verifier identity, never touches the implementation behaviour
 * checks or authoritative validation binding, and appends an event naming the
 * verifier, suite version, target revision and outcome.
 */
export function recordIndependentAcceptance(input: RecordIndependentAcceptanceInput): PortItem {
  const authorization = input.authorization ?? authorizeBoard(input, 'verification.run', input.by)
  if (
    authorization === null ||
    authorization.identityKind !== 'verifier' ||
    (authorization.validationOnly && authorization.workspaceClassification !== 'validation')
  ) {
    throw new AtlasError({
      code: ATLAS_CODES.verifierRequired,
      message: `Independent acceptance evidence for ${input.itemId} requires a verifier identity`,
      why: 'implementation agents, delegated operators and the owner cannot manufacture independent verification',
      fix: 'Run verification as a verifier identity with its credential',
      preserved: 'the item is unchanged, with no acceptance evidence recorded',
    })
  }
  const validation = authorization.validationOnly === true
  const item = requirePortItem(input.registryDir, input.itemId)
  const proof = requireProof(item)
  if (validation && item.validationOnly !== true && proof.validationOnly !== true) {
    throw gateBlocked(
      item.id,
      ['a validation simulation cannot replace production proof evidence'],
      'Run verification in a production-classified workspace, or verify a validation-only simulated proof',
    )
  }
  if (!validation) {
    const qualificationBlockers = proofQualificationBlockers(input.registryDir, item.id, proof)
    if (qualificationBlockers.length > 0) {
      throw gateBlocked(
        item.id,
        qualificationBlockers,
        'Run the item through an authorized product proof write before attaching independent acceptance evidence',
      )
    }
    if (
      proof.qualification?.policy !== 'both-evidence-required' ||
      proof.qualification.writtenBy !== 'atlas'
    ) {
      throw gateBlocked(
        item.id,
        ['proof qualification policy is not both-evidence-required'],
        'Re-prove the item as the assignment holder so current both-evidence policy applies before independent acceptance',
      )
    }
  }
  const at = clock(input)
  const nextProof: ProofRecord = {
    ...proof,
    independentAcceptance: validation
      ? { ...input.evidence, validationOnly: true }
      : input.evidence,
  }
  return write(
    input,
    item,
    nextProof,
    'acceptance.verified',
    input.by,
    {
      by: input.by,
      at,
      evidenceId: input.evidence.evidenceId,
      suiteId: input.evidence.suite.suiteId,
      suiteVersion: input.evidence.suite.version,
      suiteManifestDigest: input.evidence.suite.manifestDigest,
      criteriaRevision: input.evidence.criteriaRevision,
      target: input.evidence.target,
      outcome: input.evidence.results.outcome,
      cases: input.evidence.results.cases.length,
      failedCases: input.evidence.results.cases
        .filter((entry) => entry.outcome === 'failed')
        .map((entry) => entry.caseId),
      sourceEquivalence: input.evidence.sourceEquivalence,
      verifier: input.evidence.verifier,
    },
    {
      authorization,
      decision:
        input.evidence.results.outcome === 'passed'
          ? 'independent acceptance passed'
          : 'independent acceptance failed',
      criteriaRevision: input.evidence.criteriaRevision,
    },
    true,
  )
}
