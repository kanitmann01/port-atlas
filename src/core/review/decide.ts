import { asJson, canonicalJson } from '../../shared/json.ts'
import {
  DECISION_EVENT_KINDS,
  EDIT_EVENT_KIND,
  isDecided,
  type OntologyProposal,
  type OntologyRelation,
  type OntologyTerm,
  type ProposalDecision,
  type ProposalKind,
  type ProposalRecord,
  proposalRecordSchema,
} from '../../shared/proposal.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import type { EventRecord } from '../events/log.ts'
import { type Ontology, readOntology, writeOntology } from '../registry/ontology.ts'
import { writeJsonAtomic } from '../registry/write.ts'
import { findProposal, issuesText, type ReviewQueueOptions, recordedDecisions } from './queue.ts'

export interface ReviewDecisionOptions extends ReviewQueueOptions {
  registryDir: string
  now?: (() => Date) | undefined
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
  /** A duplicate names the proposal it duplicates, by key. */
  duplicateOf?: string | undefined
}

export interface DecisionResult {
  key: string
  decision: Exclude<ProposalDecision, 'pending'>
  decidedAt: string
  decidedBy: string
  duplicateOf: string | null
  event: EventRecord
  /** The ontology written by accepting an ontology proposal. */
  ontology: Ontology | null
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
  const recorded = recordedDecisions(options.eventLog).get(key)
  const current = recorded?.decision ?? before.decision
  if (isDecided(current)) {
    throw alreadyDecided(
      key,
      current,
      recorded?.decidedAt ?? before.decidedAt,
      recorded?.decidedBy ?? before.decidedBy,
    )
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
 * Approve the ontology proposal: the registry write goes through the one
 * writer, and an existing approval is never replaced.
 */
function approveOntology(registryDir: string, proposal: OntologyProposal, at: string): Ontology {
  const approved = readOntology(registryDir)
  if (approved !== null) {
    throw new AtlasError({
      code: ATLAS_CODES.ontologyApproved,
      message: 'An ontology is already approved',
      why: `the registry holds version ${approved.version}, approved by ${approved.approval.by} at ${approved.approval.at}`,
      fix: 'Change the ontology through Review instead of accepting another proposal',
      preserved: `the approved ontology (version ${approved.version}) is unchanged`,
    })
  }
  const ontology: Ontology = {
    schemaVersion: 1,
    version: 1,
    types: proposal.types,
    relations: proposal.relations,
    approval: { by: REVIEW_ACTOR, at },
  }
  writeOntology(registryDir, ontology)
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

/**
 * Record one decision: update the proposal, append the event (kind, subject,
 * actor, before, after, time) and, for an accepted ontology, write the
 * approved ontology. The event log is the durable record.
 */
export function decideProposal(
  options: ReviewDecisionOptions,
  key: string,
  request: DecisionRequest,
): DecisionResult {
  const { stored, before } = pendingProposal(options, key)
  const decision = ACTION_DECISION[request.action]
  const duplicateOf = resolveDuplicate(options, key, request)
  const time = clock(options)
  const ontology =
    request.action === 'accept' && before.kind === 'ontology'
      ? approveOntology(options.registryDir, before, time)
      : null
  const after = proposalRecordSchema.parse({
    ...before,
    decision,
    decidedAt: time,
    decidedBy: REVIEW_ACTOR,
    ...(duplicateOf === undefined ? {} : { duplicateOf }),
    ...(decision === 'accepted' ? { provenance: 'confirmed' } : {}),
  })
  const event = options.eventLog.append({
    kind: DECISION_EVENT_KINDS[decision],
    subjectId: key,
    actor: REVIEW_ACTOR,
    before: asJson(before),
    after: asJson(after),
    time,
  })
  writeJsonAtomic(stored.path, asJson(after))
  return {
    key,
    decision,
    decidedAt: time,
    decidedBy: REVIEW_ACTOR,
    duplicateOf: duplicateOf ?? null,
    event,
    ontology,
  }
}

export type EditableField = 'note' | 'title' | 'types' | 'relations'

/** What Review may edit per kind; the rest is the swarm's record. */
export const EDITABLE_FIELDS: Record<ProposalKind, readonly EditableField[]> = {
  ontology: ['note', 'types', 'relations'],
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

/**
 * Edit a pending proposal before accepting it: only the fields its kind
 * allows, validated as a whole, with the before and after in the event log.
 * An edit that changes nothing writes nothing.
 */
export function editProposal(
  options: ReviewDecisionOptions,
  key: string,
  edit: ProposalEdit,
): ProposalRecord {
  const { stored, before } = pendingProposal(options, key)
  assertEditable(before.kind, edit)
  const edited = editedProposal(before, edit)
  if (canonicalJson(asJson(edited)) === canonicalJson(asJson(before))) return before
  const time = clock(options)
  options.eventLog.append({
    kind: EDIT_EVENT_KIND,
    subjectId: key,
    actor: REVIEW_ACTOR,
    before: asJson(before),
    after: asJson(edited),
    time,
  })
  writeJsonAtomic(stored.path, asJson(edited))
  return edited
}
