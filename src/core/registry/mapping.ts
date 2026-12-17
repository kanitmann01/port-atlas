import type { DocumentedFlow } from '../../extract/flows/shapes.ts'
import type {
  GateRecord,
  MappingEvidenceEntry,
  MappingEvidenceRecord,
  ProofException,
  TicketRef,
} from '../../shared/contracts.ts'
import { isValidationOnlyAttribution } from '../../shared/gate-authority.ts'
import {
  type GenericProposal,
  type MappingContent,
  type MappingFlow,
  mappingConformanceSignature,
  mappingContentSchema,
  mappingFlowSignature,
  mappingTrackedBySignature,
  proposalKey,
} from '../../shared/proposal.ts'
import type { EventLog } from '../events/log.ts'
import { verifyMappingEvidenceRecord } from '../evidence-grounding.ts'
import { effectiveDecision, loadProposals, recordedDecisions } from '../review/queue.ts'
import { loadFlows, saveFlow } from './flows.ts'
import { findPortItem, savePortItem } from './items.ts'

/**
 * Cross-mapping acceptance (ticket #18): accepting a `ports_to` mapping
 * proposal records its per-tier conformance on the named item's proof tiers
 * (all six D35 outcomes and their rationale, verbatim from validated content),
 * its tracked_by hints on the item's tickets, and its usage flows as
 * confirmed registry flow records. It never sets a parity value, never
 * approves an exception (an excepted tier's exception lands unapproved for
 * the owner approval gate on the proof detail), and never confers Done:
 * acceptance alone proves no behaviour checks and confirms nothing. When
 * it upserts tiers or exceptions onto an existing proof it strips any
 * ownerConfirmation (ticket #158): confirmation of the old conformance
 * must not ride forward onto the newly accepted tiers.
 *
 * Exception replacement (ticket #170) is a per-tier set operation applied
 * once per acceptance, never exception-by-exception splicing inside one
 * acceptance: tiers this proposal names (in conformance or in exceptions)
 * have their prior exception set replaced wholesale by this proposal's
 * deduped exception set for that tier, so every proposal exception,
 * including several for one tier, persists. Prior exceptions on tiers
 * this proposal does not name ride forward untouched. An owner approval
 * carries only onto an identical exception (the identity rule above),
 * and every exception this call does not persist (a repeated identical
 * proposal exception, or a prior exception its tier's replacement
 * removes) is named in `skipped`, never dropped silently.
 *
 * A `ports_to` proposal whose content is not mapping content (the generic
 * fixtures other callers write) applies nothing and reports `mapped: false`,
 * so its Review behaviour is unchanged.
 */
export interface MappingSkip {
  label: string
  reason:
    | 'unknown-item'
    | 'invalid-flow'
    | 'duplicate-exception'
    | 'replaced-exception'
    | 'production-conflict'
  detail?: string
}

/**
 * The identity of one exception (ticket #170): tier, sourceBehaviour,
 * targetDifference and reason, every field the exception schemas carry
 * apart from `approver`. Neither schema carries a pointer on an exception
 * (pointers live on the conformance entry), so there is no pointer in the
 * identity. Two exceptions identical on all four fields are the same
 * exception; differing in any field makes them distinct exceptions, and
 * both persist.
 */
function exceptionIdentity(exception: {
  tier: ProofException['tier']
  sourceBehaviour: string
  targetDifference: string
  reason: string
}): string {
  return [
    exception.tier,
    exception.sourceBehaviour,
    exception.targetDifference,
    exception.reason,
  ].join('\u0000')
}

/** The label naming one exception in a skip record (ticket #170). */
function exceptionLabel(exception: {
  tier: ProofException['tier']
  targetDifference: string
}): string {
  return `${exception.tier} ${exception.targetDifference}`
}

export interface MappingAcceptanceResult {
  mapped: boolean
  /** Item ids whose conformance or tickets this call recorded. */
  conformanceItemIds: string[]
  /** Ticket refs the hints added to the item, in proposal order. */
  trackedByRefs: TicketRef[]
  /** Flow node ids written as confirmed registry flows. */
  acceptedFlowIds: string[]
  /** Entries this call did not apply, each with its reason. */
  skipped: MappingSkip[]
}

/** The mapping content of a ports_to proposal, or null when it carries none. */
export function mappingContentOf(proposal: GenericProposal): MappingContent | null {
  if (proposal.kind !== 'ports_to') return null
  const parsed = mappingContentSchema.safeParse(proposal.content)
  return parsed.success ? parsed.data : null
}

export interface AcceptMappingInput {
  registryDir: string
  proposal: GenericProposal
  /** True when a validation identity accepted this proposal in simulation. */
  validationOnly?: boolean | undefined
  gateRecord?: GateRecord | undefined
}

/** The source repository token of a pointer, when it is a node id. */
function repositoryOfPointer(pointer: string): string | null {
  const colon = pointer.indexOf(':')
  if (colon <= 0) return null
  const repo = pointer.slice(0, colon)
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(repo) ? repo : null
}

/**
 * Build the confirmed flow record one proposed flow accepts to. The flow id
 * keys by the source repository of its first conformance source pointer (the
 * old side), falling back to the first step's evidence repository. Steps keep
 * their evidence verbatim and name the mapped item.
 */
function confirmedFlow(
  content: MappingContent,
  flow: MappingFlow,
  provenance?: { validationOnly?: boolean; gateRecord?: GateRecord },
): DocumentedFlow {
  const sourceRepo =
    content.conformance
      .map((entry) => repositoryOfPointer(entry.sourcePointer))
      .find((repo) => repo !== null) ??
    flow.steps[0]?.evidence.repository ??
    'shared'
  return {
    schemaVersion: 1,
    id: `${sourceRepo}:Flow/${flow.id}`,
    name: flow.name,
    kind: 'ticket-spec',
    sourceDocument: {
      repository: flow.steps[0]?.evidence.repository ?? sourceRepo,
      path: flow.steps[0]?.evidence.path ?? flow.name,
      startLine: flow.steps[0]?.evidence.startLine ?? 1,
      endLine: flow.steps[0]?.evidence.endLine ?? 1,
    },
    provenance: 'confirmed',
    steps: flow.steps.map((step) => ({
      index: step.index,
      text: step.text,
      itemId: content.itemId,
      evidence: { ...step.evidence },
      mentions: [],
    })),
    ...(provenance?.validationOnly === true ? { validationOnly: true } : {}),
    ...(provenance?.gateRecord === undefined ? {} : { gateRecord: provenance.gateRecord }),
  }
}

/**
 * Apply one accepted mapping proposal. Idempotent: tiers upsert by tier,
 * exceptions replace as a per-tier set (ticket #170, see the file header),
 * ticket hints dedupe, and flow records overwrite their own id, so completing
 * a recorded acceptance writes the same state again and no more.
 */
export function acceptMappingProposal(input: AcceptMappingInput): MappingAcceptanceResult {
  const validationOnly = input.validationOnly === true
  const provenance =
    validationOnly || input.gateRecord !== undefined
      ? {
          ...(validationOnly ? { validationOnly: true } : {}),
          ...(input.gateRecord === undefined ? {} : { gateRecord: input.gateRecord }),
        }
      : undefined
  const content = mappingContentOf(input.proposal)
  if (content === null) {
    return {
      mapped: false,
      conformanceItemIds: [],
      trackedByRefs: [],
      acceptedFlowIds: [],
      skipped: [],
    }
  }
  const skipped: MappingSkip[] = []
  const item = findPortItem(input.registryDir, content.itemId)
  if (item === null) {
    skipped.push({ label: content.itemId, reason: 'unknown-item' })
    return { mapped: true, conformanceItemIds: [], trackedByRefs: [], acceptedFlowIds: [], skipped }
  }
  const proof = item.proof ?? { behaviourChecks: [], tiers: [], exceptions: [] }
  const priorTiers = validationOnly
    ? [...proof.tiers]
    : proof.tiers.filter((candidate) => !isValidationOnlyAttribution(candidate))
  const tiers = [...priorTiers]
  for (const entry of content.conformance) {
    const at = tiers.findIndex((candidate) => candidate.tier === entry.tier)
    if (
      validationOnly &&
      proof.validationOnly !== true &&
      at >= 0 &&
      !isValidationOnlyAttribution(tiers[at] as (typeof tiers)[number])
    ) {
      continue
    }
    const tier = {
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
      ...(validationOnly ? { validationOnly: true } : {}),
      ...(validationOnly && input.gateRecord !== undefined ? { gateRecord: input.gateRecord } : {}),
    }
    if (at >= 0) tiers[at] = tier
    else tiers.push(tier)
  }
  // Exception set replacement (ticket #170): dedupe this proposal's
  // exceptions by identity first (first occurrence wins, repeats are named
  // duplicate-exception skips), then replace the prior exception set of
  // every tier this proposal names, as one set, applied once. Prior
  // exceptions on unnamed tiers ride forward untouched; removing one on a
  // named tier is a named replaced-exception skip, never a silent drop.
  const proposalExceptions: ProofException[] = []
  const proposalIdentities = new Set<string>()
  for (const exception of content.exceptions ?? []) {
    const identity = exceptionIdentity(exception)
    if (proposalIdentities.has(identity)) {
      skipped.push({
        label: exceptionLabel(exception),
        reason: 'duplicate-exception',
        detail: exception.reason,
      })
      continue
    }
    proposalIdentities.add(identity)
    proposalExceptions.push({
      ...exception,
      ...(validationOnly ? { validationOnly: true } : {}),
      ...(validationOnly && input.gateRecord !== undefined ? { gateRecord: input.gateRecord } : {}),
    })
  }
  let exceptions: ProofException[]
  if (validationOnly) {
    // Validation simulation may add its own marked exceptions, but never
    // replaces, removes or conceals an existing production exception.
    exceptions = [...proof.exceptions]
    const existingIdentities = new Set(exceptions.map(exceptionIdentity))
    for (const exception of proposalExceptions) {
      const identity = exceptionIdentity(exception)
      if (existingIdentities.has(identity)) continue
      existingIdentities.add(identity)
      exceptions.push(exception)
    }
  } else {
    const replacedTiers = new Set<ProofException['tier']>([
      ...content.conformance.map((entry) => entry.tier),
      ...proposalExceptions.map((exception) => exception.tier),
    ])
    const priorExceptions = proof.exceptions.filter((prior) => !isValidationOnlyAttribution(prior))
    const priorByIdentity = new Map<string, ProofException>()
    for (const prior of priorExceptions) {
      const identity = exceptionIdentity(prior)
      const known = priorByIdentity.get(identity)
      if (known === undefined || (known.approver === undefined && prior.approver !== undefined)) {
        priorByIdentity.set(identity, prior)
      }
    }
    exceptions = []
    for (const prior of priorExceptions) {
      if (!replacedTiers.has(prior.tier)) {
        exceptions.push(prior)
      } else if (!proposalIdentities.has(exceptionIdentity(prior))) {
        skipped.push({
          label: exceptionLabel(prior),
          reason: 'replaced-exception',
          detail: prior.reason,
        })
      }
    }
    for (const exception of proposalExceptions) {
      const prior = priorByIdentity.get(exceptionIdentity(exception))
      // Keep an existing approval only for the identical exception (identity
      // rule above: same tier, sourceBehaviour, targetDifference and reason).
      exceptions.push(prior?.approver !== undefined ? prior : exception)
    }
  }
  const tickets = validationOnly
    ? [...item.tickets]
    : item.tickets.filter((ticket) => !isValidationOnlyAttribution(ticket))
  const trackedByRefs: TicketRef[] = []
  for (const hint of content.trackedBy ?? []) {
    const ref: TicketRef = {
      number: hint.number,
      kind: hint.kind,
      ...(validationOnly ? { validationOnly: true } : {}),
      ...(validationOnly && input.gateRecord !== undefined ? { gateRecord: input.gateRecord } : {}),
    }
    if (tickets.some((ticket) => ticket.number === ref.number && ticket.kind === ref.kind)) {
      continue
    }
    tickets.push(ref)
    trackedByRefs.push(ref)
  }
  // A later mapping acceptance mutates the proof tiers and exceptions, so
  // any prior owner confirmation no longer confirms this proof record:
  // strip it (ticket #158) instead of carrying Done confirmation forward
  // onto conformance the owner never confirmed.
  const proofWithoutConfirmation = { ...proof }
  if (!validationOnly) delete proofWithoutConfirmation.ownerConfirmation
  const existingRecords = (item.mappingEvidence ?? []).filter(
    (entry): entry is MappingEvidenceRecord =>
      typeof entry !== 'string' && verifyMappingEvidenceRecord(entry),
  )
  const allowedPointers = new Set([
    ...content.conformance.flatMap((entry) => [
      ...entry.evidence,
      ...(entry.inapplicability?.evidence ?? []),
    ]),
    ...input.proposal.sourceEvidence,
    ...(input.proposal.targetEvidence ?? []),
  ])
  const newRecords = (content.evidenceGrounding ?? []).filter(
    (record) => verifyMappingEvidenceRecord(record) && allowedPointers.has(record.pointer),
  )
  const recordKey = (record: MappingEvidenceRecord): string =>
    `${record.pointer}\u0000${record.digest}`
  const mappingEvidence: MappingEvidenceEntry[] | undefined = validationOnly
    ? item.mappingEvidence
    : [
        ...new Map(
          [...existingRecords, ...newRecords].map((record) => [recordKey(record), record]),
        ).values(),
      ]
  const proofValidationOnly =
    validationOnly && (item.validationOnly === true || proof.validationOnly === true)
  savePortItem(input.registryDir, {
    ...item,
    tickets,
    ...(mappingEvidence === undefined ? {} : { mappingEvidence }),
    proof: {
      ...proofWithoutConfirmation,
      tiers,
      exceptions,
      ...(proofValidationOnly ? { validationOnly: true } : {}),
    },
  })
  const acceptedFlowIds: string[] = []
  for (const flow of content.flows ?? []) {
    try {
      const confirmed = confirmedFlow(content, flow, provenance)
      if (validationOnly) {
        const existing = loadFlows(input.registryDir, { includeValidationOnly: true }).find(
          (candidate) => candidate.id === confirmed.id,
        )
        if (existing !== undefined && existing.validationOnly !== true) {
          skipped.push({
            label: flow.id,
            reason: 'production-conflict',
            detail: `production flow ${existing.id} already exists`,
          })
          continue
        }
      }
      const saved = saveFlow(input.registryDir, confirmed)
      if (validationOnly && saved.validationOnly !== true) {
        skipped.push({
          label: flow.id,
          reason: 'production-conflict',
          detail: `production flow ${saved.id} already exists`,
        })
        continue
      }
      acceptedFlowIds.push(saved.id)
    } catch (error) {
      skipped.push({
        label: flow.id,
        reason: 'invalid-flow',
        detail: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return {
    mapped: true,
    conformanceItemIds: [content.itemId],
    trackedByRefs,
    acceptedFlowIds,
    skipped,
  }
}

export interface RejectedMappingOptions {
  cacheDir: string
  eventLog: EventLog
}

/**
 * The signatures of mapping entries a rejected ports_to proposal carries. The
 * rejected proposal file (with its decision, and the owner's note as its
 * reason) and the event log are the record: a later mapping run excludes
 * these signatures, so it does not propose a rejected entry again.
 */
export function rejectedMappingSignatures(options: RejectedMappingOptions): Set<string> {
  const decisions = recordedDecisions(options.eventLog)
  const signatures = new Set<string>()
  for (const stored of loadProposals(options.cacheDir)) {
    const proposal = stored.proposal
    if (proposal.kind !== 'ports_to') continue
    if (effectiveDecision(proposal, decisions) !== 'rejected') continue
    const content = mappingContentOf(proposal)
    if (content === null) continue
    for (const entry of content.conformance) {
      signatures.add(mappingConformanceSignature(content.itemId, entry))
    }
    for (const hint of content.trackedBy ?? []) {
      signatures.add(mappingTrackedBySignature(content.itemId, hint))
    }
    for (const flow of content.flows ?? []) {
      signatures.add(mappingFlowSignature(content.itemId, flow))
    }
  }
  return signatures
}

/**
 * The latest rejection time per item a rejected ports_to proposal carries
 * (ticket #183): the cache generation a mapping rerun compares its cached
 * slice against, so a slice whose cached answer was written before its
 * proposal was rejected is re-attempted fresh instead of serving the
 * rejected outcome as cached-empty. The event log is the record, exactly as
 * in rejectedMappingSignatures above.
 */
export function rejectedMappingItems(options: RejectedMappingOptions): Map<string, string> {
  const decisions = recordedDecisions(options.eventLog)
  const latest = new Map<string, string>()
  for (const stored of loadProposals(options.cacheDir)) {
    const proposal = stored.proposal
    if (proposal.kind !== 'ports_to') continue
    if (effectiveDecision(proposal, decisions) !== 'rejected') continue
    const itemId = proposal.item ?? mappingContentOf(proposal)?.itemId
    if (itemId === undefined) continue
    const recorded = decisions.get(proposalKey(proposal.runId, proposal.id))
    const decidedAt = recorded?.decidedAt ?? proposal.decidedAt
    if (decidedAt === undefined) continue
    const known = latest.get(itemId)
    if (known === undefined || decidedAt > known) latest.set(itemId, decidedAt)
  }
  return latest
}
