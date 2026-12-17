/**
 * Review's decisions. The event log is the record: a decision is appended
 * before its files are written, so a crash leaves it recoverable. Incomplete
 * decisions are reported by `reviewQueue` and repaired by the explicit
 * `completeProposal` action, chosen over repairing on read so that a read
 * stays a read and the owner sees the gap before it is written; the test names
 * say the same.
 */
import { existsSync } from 'node:fs'
import {
  type AcceptanceCriteria,
  acceptanceCriteriaSchema,
  type GateRecord,
} from '../../shared/contracts.ts'
import {
  gateRecordRefusalReason,
  isValidationOnlyAttribution,
} from '../../shared/gate-authority.ts'
import { asJson, canonicalJson } from '../../shared/json.ts'
import {
  DECISION_EVENT_KINDS,
  EDIT_EVENT_KIND,
  isDecided,
  type OntologyProposal,
  type OntologyRelation,
  type OntologyTerm,
  PROPOSAL_KINDS,
  type ProposalDecision,
  type ProposalKind,
  type ProposalRecord,
  proposalKey,
  proposalRecordSchema,
  type RecordedDecisionKind,
} from '../../shared/proposal.ts'
import {
  attachAdvisorNotes,
  preservedAdvisorNotesForDraft,
  saveCriteriaDraft,
} from '../criteria/store.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import type { EventLog, EventRecord } from '../events/log.ts'
import {
  type Authorization,
  authorizeAction,
  eventIdentityFields,
  gateRecordFor,
  isValidationWorkspace,
  type ResolvedIdentity,
} from '../identity/store.ts'
import { findPortItem } from '../registry/items.ts'
import {
  acceptMappingProposal,
  type MappingAcceptanceResult,
  type MappingSkip,
} from '../registry/mapping.ts'
import { acceptMinedProposal, type MinedSkip } from '../registry/mining.ts'
import {
  type Ontology,
  ontologyApprovalBlocker,
  ontologyPath,
  readOntology,
  writeOntology,
} from '../registry/ontology.ts'
import { writeJsonAtomic } from '../registry/write.ts'
import {
  effectiveDecision,
  findProposal,
  type IncompleteDecision,
  issuesText,
  loadProposals,
  type MissingPart,
  orderProposals,
  type RecordedDecision,
  type ReviewQueue,
  type ReviewQueueOptions,
  recordedDecisions,
  reviewItem,
  type StoredProposal,
} from './queue.ts'

/** A review read sees the registry, to know whether an accepted ontology is there. */
export interface ReviewReadOptions extends ReviewQueueOptions {
  registryDir: string
}

export interface ReviewDecisionOptions extends ReviewReadOptions {
  now?: (() => Date) | undefined
  /**
   * Actual identity bound by the server/CLI (D38). Absent keeps the legacy
   * owner actor for direct core calls; present authorizes review decisions
   * against explicit delegation grants and records attribution.
   */
  identity?: string | ResolvedIdentity | undefined
}

function authorizeReview(options: ReviewDecisionOptions, by?: string): Authorization | null {
  if (options.identity === undefined) return null
  const identityId = typeof options.identity === 'string' ? options.identity : options.identity.id
  return authorizeAction({
    registryDir: options.registryDir,
    identity: identityId,
    action: 'proposal.review',
    ...(by === undefined ? {} : { by }),
    ...(options.now === undefined ? {} : { now: options.now() }),
  })
}

function reviewDecisions(options: ReviewReadOptions) {
  return recordedDecisions(options.eventLog, {
    includeValidationOnly: isValidationWorkspace(options.registryDir),
  })
}

function assertProposalWorkspace(
  options: ReviewDecisionOptions,
  proposal: ProposalRecord,
  key: string,
): void {
  if ((proposal.validationOnly === true) === isValidationWorkspace(options.registryDir)) return
  throw new AtlasError({
    code: ATLAS_CODES.proposalUnknown,
    message: `Unknown proposal: ${key}`,
    why: 'the proposal belongs to the other workspace classification, so it is hidden here and cannot be decided, edited or completed',
    fix: 'Act in the workspace classification that owns this proposal',
    preserved: 'nothing was changed: the review queue, proposal files and event log are unchanged',
  })
}

/** The one actor part 1 records: the owner. */
export const REVIEW_ACTOR = 'owner'

export type DecisionAction = 'accept' | 'reject' | 'duplicate' | 'snooze'

const ACTION_DECISION: Record<DecisionAction, Exclude<ProposalDecision, 'pending'>> = {
  accept: 'accepted',
  reject: 'rejected',
  duplicate: 'duplicate',
  snooze: 'snoozed',
}

export interface DecisionRequest {
  action: DecisionAction
  /** Optional claimed actor label checked against the bound identity (spoof guard). */
  by?: string | undefined
  /** A duplicate names the proposal it duplicates, by key. */
  duplicateOf?: string | undefined
  /**
   * Why a proposal is rejected (ticket #14). Kept with the rejected proposal
   * as its owner note, in the proposal file and the event log, so a later
   * mining run does not propose the same entries again.
   */
  reason?: string | undefined
}

export interface DecisionResult {
  key: string
  decision: Exclude<ProposalDecision, 'pending'>
  decidedAt: string
  decidedBy: string
  duplicateOf: string | null
  /** Null when the accept was already recorded: the repeat is a no-op. */
  event: EventRecord | null
  /** The ontology written by accepting an ontology proposal. */
  ontology: Ontology | null
  /**
   * Discovered features recorded by accepting a mined feature proposal
   * (tickets #14, #146), in allocation order; empty for every other
   * decision. Accepting records features only: no port items, no queue or
   * board entries, and no porting starts.
   */
  createdFeatureIds: string[]
  /** Mined entries skipped on acceptance (already covered, or the unknown bucket). */
  skippedMinedEntries: MinedSkip[]
  /**
   * Cross-mapping acceptance (ticket #18): items whose proof tiers this call
   * recorded conformance on. Empty for every other decision. Accepting
   * conformance sets no parity, approves no exception, and confers no Done.
   */
  conformanceItemIds: string[]
  /** Flow node ids an accepted mapping wrote as confirmed registry flows. */
  acceptedFlowIds: string[]
  /**
   * Mapping entries skipped on acceptance (unknown item, an invalid flow, a
   * duplicate exception, or a prior exception replaced by this acceptance,
   * ticket #170).
   */
  skippedMappingEntries: MappingSkip[]
  /**
   * Advisor note ids an accepted advisor proposal attached to the item
   * criteria (ticket #162); empty for every other decision, and empty when
   * every note was already attached.
   */
  advisorNotesAttached: string[]
  /**
   * Why advisor notes were not attached on an advisor acceptance:
   * 'no-criteria' when the item has no criteria draft yet (acceptance still
   * succeeds and no criteria are auto-drafted), or 'unknown-item' when the
   * named item is not recorded. Absent when notes attached or were already
   * attached, and for every non-advisor decision.
   */
  advisorNotesSkipped?: string | undefined
  /**
   * The item and revision an accepted criteria-draft proposal saved its
   * entries as (ticket #203); null for every other decision, for an unknown
   * item, and for a validation proposal blocked by production criteria.
   * Accepting a criteria draft never approves criteria, converts no advisor
   * note and starts no porting.
   */
  criteriaDrafted: { itemId: string; revision: number } | null
  /**
   * Why a criteria-draft acceptance saved no draft: 'unknown-item' when the
   * named item is not recorded, or 'production-criteria' when a validation
   * decision would overwrite production criteria. Absent otherwise.
   */
  criteriaSkipped?: string | undefined
}

function clock(options: ReviewDecisionOptions): string {
  return (options.now ?? (() => new Date()))().toISOString()
}

function alreadyDecided(
  key: string,
  decision: ProposalDecision,
  at: string | undefined,
  by: string | undefined,
): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.proposalDecided,
    message: `Proposal ${key} already has a decision`,
    why: `${by ?? 'the owner'} decided it ${decision}${at === undefined ? '' : ` at ${at}`}`,
    fix: 'Choose another proposal: a decision is never overwritten',
    preserved: `the existing decision (${decision}) is unchanged`,
  })
}

function pendingProposal(
  options: ReviewDecisionOptions,
  key: string,
): { stored: ReturnType<typeof findProposal>; before: ProposalRecord } {
  const stored = findProposal(options.cacheDir, key)
  const before = stored.proposal
  assertProposalWorkspace(options, before, key)
  const decisions = reviewDecisions(options)
  const current = effectiveDecision(before, decisions)
  if (isDecided(current)) {
    const recorded = decisions.get(key)
    throw alreadyDecided(key, current, recorded?.decidedAt, recorded?.decidedBy)
  }
  return { stored, before }
}

function duplicateInvalid(key: string, why: string, fix: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.duplicateInvalid,
    message: `Cannot mark ${key} as a duplicate`,
    why,
    fix,
    preserved: 'the proposal is unchanged and stays in the queue',
  })
}

/** Check that a duplicate names an existing other proposal; returns the key. */
function duplicateTarget(options: ReviewDecisionOptions, key: string, named: string): string {
  if (named === key) {
    throw duplicateInvalid(
      key,
      'A proposal cannot be a duplicate of itself',
      'Name another proposal',
    )
  }
  try {
    findProposal(options.cacheDir, named)
  } catch (error) {
    if (error instanceof AtlasError && error.code === ATLAS_CODES.proposalUnknown) {
      throw duplicateInvalid(
        key,
        `The proposal named as the duplicate does not exist: ${named}`,
        'Name a proposal from the Review queue',
      )
    }
    throw error
  }
  return named
}

/**
 * Refuse an accept when an ontology is already approved: the registry write
 * goes through the one writer, which never replaces an approval.
 */
function assertOntologyAvailable(
  registryDir: string,
  incomingGateRecord?: GateRecord | undefined,
): void {
  const approved = readOntology(registryDir)
  if (approved === null) return
  const blocker = ontologyApprovalBlocker(approved)
  if (
    blocker !== undefined &&
    incomingGateRecord !== undefined &&
    gateRecordRefusalReason(incomingGateRecord, 'ontology acceptance') === undefined
  ) {
    return
  }
  throw new AtlasError({
    code: ATLAS_CODES.ontologyApproved,
    message: 'An ontology is already approved',
    why: `the registry holds version ${approved.version}, approved by ${approved.approval.by} at ${approved.approval.at}${blocker === undefined ? '' : `; ${blocker}`}`,
    fix: 'Change the ontology through Review instead of accepting another proposal',
    preserved: `the approved ontology (version ${approved.version}) is unchanged`,
  })
}

/** Write the approved ontology through the registry's one writer. */
function writeApprovedOntology(
  registryDir: string,
  proposal: OntologyProposal,
  at: string,
  actor: string = REVIEW_ACTOR,
  gateRecord?: GateRecord | undefined,
  replaceValidationOnly = false,
): Ontology {
  const ontology: Ontology = {
    schemaVersion: 1,
    version: 1,
    types: proposal.types,
    relations: proposal.relations,
    approval: { by: actor, at, ...(gateRecord === undefined ? {} : { gateRecord }) },
  }
  writeOntology(registryDir, ontology, { replaceValidationOnly })
  return ontology
}

/** Check the duplicate request; returns the named proposal key, if any. */
function resolveDuplicate(
  options: ReviewDecisionOptions,
  key: string,
  request: DecisionRequest,
): string | undefined {
  if (request.action !== 'duplicate') {
    if (request.duplicateOf !== undefined) {
      throw duplicateInvalid(
        key,
        'Only a duplicate decision names another proposal',
        'Drop duplicateOf, or decide the proposal as a duplicate',
      )
    }
    return undefined
  }
  if (request.duplicateOf === undefined) {
    throw duplicateInvalid(
      key,
      'A duplicate decision names the proposal it duplicates',
      `Pass duplicateOf, for example ${key}`,
    )
  }
  return duplicateTarget(options, key, request.duplicateOf)
}

function invalidDecision(key: string, why: string, fix: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.duplicateInvalid,
    message: `Cannot decide ${key} as requested`,
    why,
    fix,
    preserved: 'the proposal is unchanged and stays in the queue',
  })
}

/** A rejection reason names the decision it belongs to, or it is refused. */
function resolveReason(key: string, request: DecisionRequest): string | undefined {
  if (request.reason === undefined) return undefined
  if (request.action !== 'reject') {
    throw invalidDecision(
      key,
      'Only a rejection carries a reason',
      'Drop reason, or decide the proposal as a rejection',
    )
  }
  if (request.reason.trim() === '') {
    throw invalidDecision(
      key,
      'A rejection reason is empty',
      'Give the reason the proposal is rejected, or drop reason',
    )
  }
  return request.reason.trim()
}

function needsDecisionWrite(proposal: ProposalRecord, recorded: RecordedDecision): boolean {
  return (
    proposal.decision !== recorded.decision ||
    proposal.decidedAt !== recorded.decidedAt ||
    proposal.decidedBy !== recorded.decidedBy ||
    proposal.duplicateOf !== recorded.duplicateOf ||
    (recorded.note !== undefined && proposal.note !== recorded.note) ||
    (recorded.gateRecord !== undefined &&
      canonicalJson(asJson(proposal.gateRecord)) !== canonicalJson(asJson(recorded.gateRecord))) ||
    (recorded.decision === 'accepted' && proposal.provenance !== 'confirmed')
  )
}

function missingParts(
  proposal: ProposalRecord,
  recorded: RecordedDecision,
  registryDir: string,
): MissingPart[] {
  const missing: MissingPart[] = []
  const ontologyMissing =
    recorded.decision === 'accepted' &&
    proposal.kind === 'ontology' &&
    !existsSync(ontologyPath(registryDir))
  if (ontologyMissing) missing.push('ontology')
  if (needsDecisionWrite(proposal, recorded)) missing.push('proposal')
  return missing
}

/**
 * The queue read: pending proposals in order, what remains by kind, and the
 * decisions the log holds but the files do not, each named with what is
 * missing. Reads never write; completeProposal repairs what this reports.
 */
export function reviewQueue(options: ReviewReadOptions): ReviewQueue {
  const validationWorkspace = isValidationWorkspace(options.registryDir)
  const decisions = recordedDecisions(options.eventLog, {
    includeValidationOnly: validationWorkspace,
  })
  const proposals = loadProposals(options.cacheDir)
    .map((stored) => stored.proposal)
    .filter((proposal) => (proposal.validationOnly === true) === validationWorkspace)
  const pending = proposals.filter(
    (proposal) => effectiveDecision(proposal, decisions) === 'pending',
  )
  const items = orderProposals(pending).map((proposal) => reviewItem(proposal, decisions))
  const decided = proposals.filter((proposal) =>
    decisions.has(proposalKey(proposal.runId, proposal.id)),
  )
  const incomplete = orderProposals(decided).flatMap((proposal): IncompleteDecision[] => {
    const key = proposalKey(proposal.runId, proposal.id)
    const recorded = decisions.get(key)
    if (recorded === undefined) return []
    const missing = missingParts(proposal, recorded, options.registryDir)
    return missing.length === 0
      ? []
      : [{ key, id: proposal.id, decision: recorded.decision, missing }]
  })
  const remaining = Object.fromEntries(
    PROPOSAL_KINDS.map((kind) => [kind, items.filter((item) => item.kind === kind).length]),
  ) as Record<ProposalKind, number>
  return { items, next: items[0] ?? null, total: items.length, remaining, incomplete }
}

export interface CompletionResult {
  key: string
  decision: RecordedDecisionKind
  /** What this call wrote, in repair order; empty when nothing was missing. */
  completed: MissingPart[]
  ontology: Ontology | null
  /** Discovered features this completion recorded (none when already there). */
  createdFeatureIds: string[]
  /** Mined entries skipped on completion (already covered, or the unknown bucket). */
  skippedMinedEntries: MinedSkip[]
  /** Items this completion recorded mapping conformance on (ticket #18). */
  conformanceItemIds: string[]
  /** Flow node ids this completion wrote as confirmed registry flows. */
  acceptedFlowIds: string[]
  /**
   * Mapping entries skipped on completion (unknown item, an invalid flow, a
   * duplicate exception, or a prior exception replaced by this acceptance,
   * ticket #170).
   */
  skippedMappingEntries: MappingSkip[]
  /** Advisor note ids this completion attached to criteria (ticket #162). */
  advisorNotesAttached: string[]
  /** Why advisor notes were not attached on completion; see DecisionResult. */
  advisorNotesSkipped?: string | undefined
  /** The item and revision a criteria draft saved on completion (ticket #203). */
  criteriaDrafted: { itemId: string; revision: number } | null
  /** Why a criteria draft was not saved on completion; see DecisionResult. */
  criteriaSkipped?: string | undefined
}

type AdvisorProposalRecord = Extract<ProposalRecord, { kind: 'advisor' }>
type CriteriaProposalRecord = Extract<ProposalRecord, { kind: 'criteria' }>

interface AdvisorAttachOutcome {
  attached: string[]
  skipped?: string | undefined
}

/**
 * Attach an accepted advisor proposal's notes to its item criteria through
 * the one criteria writer (ticket #162, D32): notes whose id is already
 * attached are skipped, all fresh notes land in one revision bump, and a
 * repeat attach writes nothing. With no criteria draft yet nothing is
 * written and no criteria are auto-drafted: the outcome names the skip so
 * Review can say to draft criteria first. Disposition stays on the proof
 * detail surface (D33).
 */
function attachAcceptedAdvisorNotes(
  options: ReviewDecisionOptions,
  proposal: AdvisorProposalRecord,
  validationOnly = false,
  gateRecord?: GateRecord | undefined,
): AdvisorAttachOutcome {
  const item = findPortItem(options.registryDir, proposal.item)
  if (item === null) return { attached: [], skipped: 'unknown-item' }
  if (item.criteria === undefined) return { attached: [], skipped: 'no-criteria' }
  const known = new Set(
    item.criteria.advisorNotes
      .filter((note) => validationOnly || !isValidationOnlyAttribution(note))
      .map((note) => note.id),
  )
  const seen = new Set<string>()
  const fresh = proposal.notes.filter((note) => {
    if (known.has(note.id) || seen.has(note.id)) return false
    seen.add(note.id)
    return true
  })
  if (fresh.length === 0) return { attached: [] }
  attachAdvisorNotes({
    registryDir: options.registryDir,
    itemId: item.id,
    expectedRevision: item.criteria.revision,
    notes: fresh,
    eventLog: options.eventLog,
    ...(validationOnly ? { validationOnly: true } : {}),
    ...(gateRecord === undefined ? {} : { gateRecord }),
    ...(options.identity === undefined ? {} : { identity: options.identity }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  return { attached: fresh.map((note) => note.id) }
}

interface CriteriaDraftOutcome {
  drafted: { itemId: string; revision: number } | null
  skipped?: string | undefined
}

type CriteriaDraftPlan =
  | { kind: 'skip'; skipped: 'unknown-item' | 'production-criteria' }
  | { kind: 'noop'; drafted: { itemId: string; revision: number } }
  | {
      kind: 'apply'
      expectedRevision: number
      drafted: { itemId: string; revision: number }
    }

function criteriaDraftRefusal(itemId: string, issues: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.criteriaDraftIncompatible,
    message: `Cannot accept criteria draft for ${itemId}: the draft would invalidate existing advisor notes`,
    why: issues,
    fix: 'Keep the criterion every converted advisor note points at in the draft, or waive or re-dispose those notes on the proof detail before accepting',
    preserved: 'nothing was changed: no decision event, no criteria write and no proposal change',
  })
}

/**
 * Prevalidate one accepted criteria-draft proposal against the complete
 * resulting criteria state before any event or file write (ticket #203):
 * item existence, validation protection, idempotence, the next revision with
 * its preserved advisor notes and dispositions, and the full criteria schema.
 * An incompatible state is refused with a coded AtlasError, so no decision
 * event is ever logged without an applicable draft.
 */
function planAcceptedCriteriaDraft(
  options: ReviewDecisionOptions,
  proposal: CriteriaProposalRecord,
  validationOnly = false,
): CriteriaDraftPlan {
  const item = findPortItem(options.registryDir, proposal.item)
  if (item === null) return { kind: 'skip', skipped: 'unknown-item' }
  if (validationOnly && item.criteria !== undefined && item.criteria.validationOnly !== true) {
    return { kind: 'skip', skipped: 'production-criteria' }
  }
  const currentEntries = item.criteria?.entries ?? []
  const entries = proposal.entries.map((entry) => ({
    ...entry,
    evidence: [...entry.evidence],
  }))
  if (canonicalJson(asJson(currentEntries)) === canonicalJson(asJson(entries))) {
    return {
      kind: 'noop',
      drafted: { itemId: item.id, revision: item.criteria?.revision ?? 0 },
    }
  }
  const expectedRevision = item.criteria?.revision ?? 0
  const revision = expectedRevision + 1
  const advisorNotes = preservedAdvisorNotesForDraft(item.criteria, validationOnly)
  const candidate: AcceptanceCriteria = validationOnly
    ? { revision, entries, advisorNotes, validationOnly: true }
    : { revision, entries, advisorNotes }
  const parsed = acceptanceCriteriaSchema.safeParse(candidate)
  if (!parsed.success) throw criteriaDraftRefusal(item.id, issuesText(parsed.error))
  return {
    kind: 'apply',
    expectedRevision,
    drafted: { itemId: item.id, revision },
  }
}

/**
 * Apply a prevalidated criteria-draft acceptance through the one criteria
 * writer (ticket #203, D32), saving its entries as an unapproved draft
 * revision. This never approves criteria (saveCriteriaDraft clears any
 * approval and records none), leaves advisor notes untouched, and writes no
 * queue, proof or porting state. A repeat acceptance whose entries already
 * match the stored revision writes nothing, and a validation decision never
 * overwrites production criteria.
 */
function applyAcceptedCriteriaDraft(
  options: ReviewDecisionOptions,
  proposal: CriteriaProposalRecord,
  validationOnly = false,
  gateRecord?: GateRecord | undefined,
  planned?: CriteriaDraftPlan,
): CriteriaDraftOutcome {
  const plan = planned ?? planAcceptedCriteriaDraft(options, proposal, validationOnly)
  if (plan.kind === 'skip') return { drafted: null, skipped: plan.skipped }
  if (plan.kind === 'noop') return { drafted: plan.drafted }
  const saved = saveCriteriaDraft({
    registryDir: options.registryDir,
    itemId: plan.drafted.itemId,
    expectedRevision: plan.expectedRevision,
    entries: proposal.entries.map((entry) => ({ ...entry, evidence: [...entry.evidence] })),
    eventLog: options.eventLog,
    ...(validationOnly ? { validationOnly: true } : {}),
    ...(gateRecord === undefined ? {} : { gateRecord }),
    ...(options.identity === undefined ? {} : { identity: options.identity }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  return {
    drafted: { itemId: saved.id, revision: saved.criteria?.revision ?? 0 },
  }
}

/** Finish a recorded decision's file writes; no event is ever appended. */
function completeRecorded(
  options: ReviewDecisionOptions,
  stored: StoredProposal,
  recorded: RecordedDecision,
): CompletionResult {
  const before = stored.proposal
  const recordedValidationOnly =
    recorded.gateRecord !== undefined &&
    isValidationOnlyAttribution({ gateRecord: recorded.gateRecord })
  const completed: MissingPart[] = []
  let ontology: Ontology | null = null
  let createdFeatureIds: string[] = []
  let skippedMinedEntries: MinedSkip[] = []
  let conformanceItemIds: string[] = []
  let acceptedFlowIds: string[] = []
  let skippedMappingEntries: MappingSkip[] = []
  let advisorNotesAttached: string[] = []
  let advisorNotesSkipped: string | undefined
  let criteriaDrafted: { itemId: string; revision: number } | null = null
  let criteriaSkipped: string | undefined
  if (recorded.decision === 'accepted' && before.kind === 'ontology') {
    const existing = readOntology(options.registryDir)
    const replaceValidationOnly =
      existing !== null &&
      ontologyApprovalBlocker(existing) !== undefined &&
      recorded.gateRecord !== undefined &&
      gateRecordRefusalReason(recorded.gateRecord, 'ontology acceptance') === undefined
    if (existing === null || replaceValidationOnly) {
      ontology = writeApprovedOntology(
        options.registryDir,
        before,
        recorded.decidedAt,
        recorded.decidedBy,
        recorded.gateRecord,
        replaceValidationOnly,
      )
      completed.push('ontology')
    } else {
      ontology = existing
    }
  }
  if (recorded.decision === 'accepted' && before.kind === 'feature') {
    // Idempotent: entries whose signature is already recorded are skipped.
    const mined = acceptMinedProposal({
      registryDir: options.registryDir,
      proposal: before,
      acceptedBy: recorded.decidedBy,
      validationOnly: recordedValidationOnly,
      ...(recorded.gateRecord === undefined ? {} : { gateRecord: recorded.gateRecord }),
      now: () => new Date(recorded.decidedAt),
    })
    createdFeatureIds = mined.createdFeatureIds
    skippedMinedEntries = mined.skipped
  }
  if (recorded.decision === 'accepted' && before.kind === 'ports_to') {
    // Idempotent: tiers upsert, exceptions replace per tier as a set
    // (ticket #170), hints dedupe, flow records overwrite by id.
    const mapped: MappingAcceptanceResult = acceptMappingProposal({
      registryDir: options.registryDir,
      proposal: before,
      validationOnly: recordedValidationOnly,
      ...(recorded.gateRecord === undefined ? {} : { gateRecord: recorded.gateRecord }),
    })
    conformanceItemIds = mapped.conformanceItemIds
    acceptedFlowIds = mapped.acceptedFlowIds
    skippedMappingEntries = mapped.skipped
  }
  if (recorded.decision === 'accepted' && before.kind === 'advisor') {
    // Idempotent: notes whose id is already attached are skipped, and an
    // item with no criteria draft yet attaches nothing (ticket #162).
    const attached = attachAcceptedAdvisorNotes(
      options,
      before,
      recordedValidationOnly,
      recorded.gateRecord,
    )
    advisorNotesAttached = attached.attached
    advisorNotesSkipped = attached.skipped
  }
  if (recorded.decision === 'accepted' && before.kind === 'criteria') {
    // Idempotent: entries already stored at the current revision write
    // nothing, and a validation decision never overwrites production criteria.
    const drafted = applyAcceptedCriteriaDraft(
      options,
      before,
      recordedValidationOnly,
      recorded.gateRecord,
    )
    criteriaDrafted = drafted.drafted
    criteriaSkipped = drafted.skipped
  }
  const after = proposalRecordSchema.parse({
    ...before,
    decision: recorded.decision,
    decidedAt: recorded.decidedAt,
    decidedBy: recorded.decidedBy,
    ...(recorded.duplicateOf === undefined ? {} : { duplicateOf: recorded.duplicateOf }),
    ...(recorded.note === undefined ? {} : { note: recorded.note }),
    ...(recorded.gateRecord === undefined ? {} : { gateRecord: recorded.gateRecord }),
    ...(recorded.decision === 'accepted' ? { provenance: 'confirmed' } : {}),
  })
  if (canonicalJson(asJson(after)) !== canonicalJson(asJson(before))) {
    writeJsonAtomic(stored.path, asJson(after))
    completed.push('proposal')
  }
  return {
    key: proposalKey(before.runId, before.id),
    decision: recorded.decision,
    completed,
    ontology,
    createdFeatureIds,
    skippedMinedEntries,
    conformanceItemIds,
    acceptedFlowIds,
    skippedMappingEntries,
    advisorNotesAttached,
    advisorNotesSkipped,
    criteriaDrafted,
    criteriaSkipped,
  }
}

/**
 * Repair one incomplete decision the queue reported: write the missing
 * ontology and proposal file from the log, and append no second event. This
 * is the explicit action Review calls; the queue read itself never writes.
 */
export function completeProposal(options: ReviewDecisionOptions, key: string): CompletionResult {
  authorizeReview(options)
  const stored = findProposal(options.cacheDir, key)
  assertProposalWorkspace(options, stored.proposal, key)
  const recorded = reviewDecisions(options).get(key)
  if (recorded === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.proposalPending,
      message: `Proposal ${key} has no recorded decision`,
      why: 'Nothing in the event log decided it, so there is nothing to complete',
      fix: 'Decide the proposal first',
      preserved: 'the proposal is unchanged',
    })
  }
  return completeRecorded(options, stored, recorded)
}

function resultOfCompletion(
  key: string,
  recorded: RecordedDecision,
  done: CompletionResult,
): DecisionResult {
  return {
    key,
    decision: done.decision,
    decidedAt: recorded.decidedAt,
    decidedBy: recorded.decidedBy,
    duplicateOf: recorded.duplicateOf ?? null,
    event: null,
    ontology: done.ontology,
    createdFeatureIds: done.createdFeatureIds,
    skippedMinedEntries: done.skippedMinedEntries,
    conformanceItemIds: done.conformanceItemIds,
    acceptedFlowIds: done.acceptedFlowIds,
    skippedMappingEntries: done.skippedMappingEntries,
    advisorNotesAttached: done.advisorNotesAttached,
    advisorNotesSkipped: done.advisorNotesSkipped,
    criteriaDrafted: done.criteriaDrafted,
    criteriaSkipped: done.criteriaSkipped,
  }
}

/**
 * The answer when the log already holds a decision: a repeat of the same
 * decision completes its files and answers success; anything else is refused.
 */
function existingDecision(
  options: ReviewDecisionOptions,
  key: string,
  stored: StoredProposal,
  recorded: RecordedDecision | undefined,
  request: DecisionRequest,
): DecisionResult | null {
  if (recorded === undefined) return null
  const requested = ACTION_DECISION[request.action]
  const sameTarget =
    request.action !== 'duplicate' ||
    request.duplicateOf === undefined ||
    request.duplicateOf === recorded.duplicateOf
  if (recorded.decision !== requested || !sameTarget) {
    throw alreadyDecided(key, recorded.decision, recorded.decidedAt, recorded.decidedBy)
  }
  return resultOfCompletion(key, recorded, completeRecorded(options, stored, recorded))
}

/**
 * Log a new decision, then write its files: the ontology when the proposal is
 * an accepted ontology, then the proposal. The event is the durable record.
 */
function recordDecision(
  options: ReviewDecisionOptions,
  key: string,
  stored: StoredProposal,
  request: DecisionRequest,
): DecisionResult {
  const authorization = authorizeReview(options, request.by)
  const before = stored.proposal
  const decision = ACTION_DECISION[request.action]
  const duplicateOf = resolveDuplicate(options, key, request)
  const reason = resolveReason(key, request)
  const time = clock(options)
  const validationOnly = authorization?.validationOnly === true
  const decidedBy = authorization?.identityId ?? REVIEW_ACTOR
  const gateRecord: GateRecord | undefined =
    authorization === null ? undefined : gateRecordFor(authorization, { at: time, decision })
  if (request.action === 'accept' && before.kind === 'ontology') {
    assertOntologyAvailable(options.registryDir, gateRecord)
  }
  if (request.action === 'accept' && before.kind === 'advisor' && options.identity !== undefined) {
    const item = findPortItem(options.registryDir, before.item)
    if (item?.criteria !== undefined) {
      const known = new Set(item.criteria.advisorNotes.map((note) => note.id))
      if (before.notes.some((note) => !known.has(note.id))) {
        const identityId =
          typeof options.identity === 'string' ? options.identity : options.identity.id
        authorizeAction({
          registryDir: options.registryDir,
          identity: identityId,
          action: 'criteria.prepare',
          ...(options.now === undefined ? {} : { now: options.now() }),
        })
      }
    }
  }
  const criteriaPlan =
    request.action === 'accept' && before.kind === 'criteria'
      ? planAcceptedCriteriaDraft(options, before, validationOnly)
      : null
  if (criteriaPlan?.kind === 'apply' && options.identity !== undefined) {
    const identityId = typeof options.identity === 'string' ? options.identity : options.identity.id
    authorizeAction({
      registryDir: options.registryDir,
      identity: identityId,
      action: 'criteria.prepare',
      ...(options.now === undefined ? {} : { now: options.now() }),
    })
  }
  const after = proposalRecordSchema.parse({
    ...before,
    decision,
    decidedAt: time,
    decidedBy,
    ...(duplicateOf === undefined ? {} : { duplicateOf }),
    ...(reason === undefined ? {} : { note: reason }),
    ...(gateRecord === undefined ? {} : { gateRecord }),
    ...(decision === 'accepted' ? { provenance: 'confirmed' } : {}),
  })
  const identityFields =
    authorization === null
      ? { actor: REVIEW_ACTOR }
      : eventIdentityFields(authorization, {
          actor: authorization.identityId,
          decision,
        })
  const event = options.eventLog.append({
    kind: DECISION_EVENT_KINDS[decision],
    subjectId: key,
    ...identityFields,
    before: asJson(before),
    after: asJson(after),
    time,
  })
  const replaceValidationOnly =
    gateRecord !== undefined &&
    gateRecordRefusalReason(gateRecord, 'ontology acceptance') === undefined
  const ontology =
    request.action === 'accept' && before.kind === 'ontology'
      ? writeApprovedOntology(
          options.registryDir,
          before,
          time,
          decidedBy,
          gateRecord,
          replaceValidationOnly,
        )
      : null
  // Accepting a mined feature proposal records its discovered features
  // (tickets #14, #146); a generic feature proposal records nothing. The
  // features file is written before the proposal file, like the ontology,
  // so a repeat decision completes whichever write a crash lost.
  const mined =
    request.action === 'accept' && before.kind === 'feature'
      ? acceptMinedProposal({
          registryDir: options.registryDir,
          proposal: before,
          acceptedBy: decidedBy,
          validationOnly,
          ...(gateRecord === undefined ? {} : { gateRecord }),
          now: () => new Date(time),
        })
      : null
  // Accepting a cross-mapping proposal records conformance, tracked_by hints
  // and confirmed flows on the named item (ticket #18); a generic ports_to
  // proposal applies nothing. Written before the proposal file, like the
  // mined features, so a repeat decision completes a lost write.
  const mapped =
    request.action === 'accept' && before.kind === 'ports_to'
      ? acceptMappingProposal({
          registryDir: options.registryDir,
          proposal: before,
          validationOnly,
          ...(gateRecord === undefined ? {} : { gateRecord }),
        })
      : null
  // Accepting an advisor proposal attaches its notes to the item criteria
  // through the criteria store (ticket #162, D32), written before the
  // proposal file like the mined features, so a repeat decision completes a
  // lost write. With no criteria draft yet it attaches nothing and the
  // result names the skip; the acceptance itself still stands.
  const advisorAttach =
    request.action === 'accept' && before.kind === 'advisor'
      ? attachAcceptedAdvisorNotes(options, before, validationOnly, gateRecord)
      : null
  // Accepting a criteria-draft proposal saves its entries as an unapproved
  // criteria draft revision through the criteria store (ticket #203, D32),
  // written before the proposal file like the mined features. It approves no
  // criteria, converts no advisor note and starts no porting.
  const criteriaDraft =
    request.action === 'accept' && before.kind === 'criteria' && criteriaPlan !== null
      ? applyAcceptedCriteriaDraft(options, before, validationOnly, gateRecord, criteriaPlan)
      : null
  writeJsonAtomic(stored.path, asJson(after))
  return {
    key,
    decision,
    decidedAt: time,
    decidedBy,
    duplicateOf: duplicateOf ?? null,
    event,
    ontology,
    createdFeatureIds: mined?.createdFeatureIds ?? [],
    skippedMinedEntries: mined?.skipped ?? [],
    conformanceItemIds: mapped?.conformanceItemIds ?? [],
    acceptedFlowIds: mapped?.acceptedFlowIds ?? [],
    skippedMappingEntries: mapped?.skipped ?? [],
    advisorNotesAttached: advisorAttach?.attached ?? [],
    advisorNotesSkipped: advisorAttach?.skipped,
    criteriaDrafted: criteriaDraft?.drafted ?? null,
    criteriaSkipped: criteriaDraft?.skipped,
  }
}

/** One decision on one proposal: complete a repeat, refuse a conflict, or record. */
export function decideProposal(
  options: ReviewDecisionOptions,
  key: string,
  request: DecisionRequest,
): DecisionResult {
  authorizeReview(options, request.by)
  const stored = findProposal(options.cacheDir, key)
  assertProposalWorkspace(options, stored.proposal, key)
  const recorded = reviewDecisions(options).get(key)
  return (
    existingDecision(options, key, stored, recorded, request) ??
    recordDecision(options, key, stored, request)
  )
}

export type EditableField = 'note' | 'title' | 'types' | 'relations'

/** What Review may edit per kind; the rest is the swarm's record. */
export const EDITABLE_FIELDS: Record<ProposalKind, readonly EditableField[]> = {
  ontology: ['note', 'types', 'relations'],
  advisor: ['note', 'title'],
  criteria: ['note', 'title'],
  feature: ['note', 'title'],
  ports_to: ['note', 'title'],
  tracked_by: ['note', 'title'],
  flow: ['note', 'title'],
}

export interface ProposalEdit {
  note?: string | undefined
  title?: string | undefined
  types?: OntologyTerm[] | undefined
  relations?: OntologyRelation[] | undefined
}

function definedEntries(edit: ProposalEdit): Partial<ProposalEdit> {
  return Object.fromEntries(Object.entries(edit).filter(([, value]) => value !== undefined))
}

/** Refuse an edit of a field this proposal kind does not allow. */
function assertEditable(kind: ProposalKind, edit: ProposalEdit): void {
  const editable = EDITABLE_FIELDS[kind]
  for (const field of Object.keys(edit) as EditableField[]) {
    if (editable.includes(field)) continue
    throw new AtlasError({
      code: ATLAS_CODES.proposalNotEditable,
      message: `A ${kind} proposal's ${field} cannot be edited`,
      why: `Review edits ${editable.join(', ')} for this kind`,
      fix: 'Edit one of those fields, or accept the proposal as it is',
      preserved: 'the proposal is unchanged',
    })
  }
}

/** Apply the edit and validate the whole proposal again. */
function editedProposal(before: ProposalRecord, edit: ProposalEdit): ProposalRecord {
  const parsed = proposalRecordSchema.safeParse({ ...before, ...definedEntries(edit) })
  if (!parsed.success) {
    throw new AtlasError({
      code: ATLAS_CODES.proposalInvalid,
      message: 'The edited proposal is not valid',
      why: issuesText(parsed.error),
      fix: 'Fix the field, or cancel the edit',
      preserved: 'the proposal on disk is unchanged',
    })
  }
  return parsed.data
}

/** The last edit the log holds for a proposal, if its record is readable. */
function lastLoggedEdit(eventLog: EventLog, key: string): ProposalRecord | null {
  let latest: ProposalRecord | null = null
  for (const event of eventLog.read()) {
    if (event.kind !== EDIT_EVENT_KIND || event.subjectId !== key) continue
    const parsed = proposalRecordSchema.safeParse(event.after)
    if (parsed.success) latest = parsed.data
  }
  return latest
}

/**
 * Edit a pending proposal before accepting it: only the fields its kind
 * allows, validated as a whole, with the before and after in the event log.
 * An edit that changes nothing writes nothing, and repeating an edit whose
 * file write failed only writes the file (the log already holds it).
 */
export function editProposal(
  options: ReviewDecisionOptions,
  key: string,
  edit: ProposalEdit,
  by?: string,
): ProposalRecord {
  const authorization = authorizeReview(options, by)
  const { stored, before } = pendingProposal(options, key)
  assertEditable(before.kind, edit)
  const edited = editedProposal(before, edit)
  if (canonicalJson(asJson(edited)) === canonicalJson(asJson(before))) return before
  const logged = lastLoggedEdit(options.eventLog, key)
  const alreadyLogged =
    logged !== null && canonicalJson(asJson(logged)) === canonicalJson(asJson(edited))
  if (!alreadyLogged) {
    const identityFields =
      authorization === null
        ? { actor: REVIEW_ACTOR }
        : eventIdentityFields(authorization, {
            actor: authorization.identityId,
            decision: 'proposal edited',
          })
    options.eventLog.append({
      kind: EDIT_EVENT_KIND,
      subjectId: key,
      ...identityFields,
      before: asJson(before),
      after: asJson(edited),
      time: clock(options),
    })
  }
  writeJsonAtomic(stored.path, asJson(edited))
  return edited
}
