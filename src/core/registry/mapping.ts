import type { DocumentedFlow } from '../../extract/flows/shapes.ts'
import type { ProofException, TicketRef } from '../../shared/contracts.ts'
import {
  type GenericProposal,
  type MappingContent,
  type MappingFlow,
  mappingConformanceSignature,
  mappingContentSchema,
  mappingFlowSignature,
  mappingTrackedBySignature,
} from '../../shared/proposal.ts'
import type { EventLog } from '../events/log.ts'
import { effectiveDecision, loadProposals, recordedDecisions } from '../review/queue.ts'
import { saveFlow } from './flows.ts'
import { findPortItem, savePortItem } from './items.ts'

/**
 * Cross-mapping acceptance (ticket #18): accepting a `ports_to` mapping
 * proposal records its per-tier conformance on the named item's proof tiers,
 * its tracked_by hints on the item's tickets, and its usage flows as
 * confirmed registry flow records. It never sets a parity value, never
 * approves an exception (an excepted tier's exception lands unapproved for
 * the owner approval gate on the proof detail), and never confers Done:
 * acceptance alone proves no behaviour checks and confirms nothing. When
 * it upserts tiers or exceptions onto an existing proof it strips any
 * ownerConfirmation (ticket #158): confirmation of the old conformance
 * must not ride forward onto the newly accepted tiers.
 *
 * A `ports_to` proposal whose content is not mapping content (the generic
 * fixtures other callers write) applies nothing and reports `mapped: false`,
 * so its Review behaviour is unchanged.
 */
export interface MappingSkip {
  label: string
  reason: 'unknown-item' | 'invalid-flow'
  detail?: string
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
}

/** The source repository token of a pointer, when it is a node id. */
function repositoryOfPointer(pointer: string): string | null {
  const colon = pointer.indexOf(':')
  if (colon <= 0) return null
  const repo = pointer.slice(0, colon)
  return /^[A-Za-z][A-Za-z0-9_-]*$/.test(repo) ? repo : null
}

/**
 * Build the confirmed flow record one proposed flow accepts to. The flow id
 * keys by the source repository of its first conformance source pointer (the
 * old side), falling back to the first step's evidence repository. Steps keep
 * their evidence verbatim and name the mapped item.
 */
function confirmedFlow(content: MappingContent, flow: MappingFlow): DocumentedFlow {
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
  }
}

/**
 * Apply one accepted mapping proposal. Idempotent: tiers upsert by tier,
 * ticket hints dedupe, and flow records overwrite their own id, so completing
 * a recorded acceptance writes the same state again and no more.
 */
export function acceptMappingProposal(input: AcceptMappingInput): MappingAcceptanceResult {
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
  const tiers = [...proof.tiers]
  for (const entry of content.conformance) {
    const tier = {
      tier: entry.tier,
      outcome: entry.outcome,
      sourcePointer: entry.sourcePointer,
      ...(entry.targetPointer === undefined ? {} : { targetPointer: entry.targetPointer }),
    }
    const at = tiers.findIndex((candidate) => candidate.tier === entry.tier)
    if (at >= 0) tiers[at] = tier
    else tiers.push(tier)
  }
  const exceptions: ProofException[] = [...proof.exceptions]
  for (const exception of content.exceptions ?? []) {
    const record: ProofException = {
      tier: exception.tier,
      sourceBehaviour: exception.sourceBehaviour,
      targetDifference: exception.targetDifference,
      reason: exception.reason,
    }
    const at = exceptions.findIndex(
      (candidate) =>
        candidate.tier === exception.tier &&
        candidate.targetDifference === exception.targetDifference &&
        candidate.sourceBehaviour === exception.sourceBehaviour,
    )
    if (at >= 0) {
      // Keep an existing approval only for the identical recorded difference.
      const existing = exceptions[at] as ProofException
      exceptions[at] =
        existing.approver !== undefined && existing.reason === exception.reason ? existing : record
    } else {
      const staleAt = exceptions.findIndex((candidate) => candidate.tier === exception.tier)
      if (staleAt >= 0) exceptions.splice(staleAt, 1)
      exceptions.push(record)
    }
  }
  const tickets = [...item.tickets]
  const trackedByRefs: TicketRef[] = []
  for (const hint of content.trackedBy ?? []) {
    const ref: TicketRef = { number: hint.number, kind: hint.kind }
    if (!tickets.some((ticket) => ticket.number === ref.number && ticket.kind === ref.kind)) {
      tickets.push(ref)
      trackedByRefs.push(ref)
    }
  }
  // A later mapping acceptance mutates the proof tiers and exceptions, so
  // any prior owner confirmation no longer confirms this proof record:
  // strip it (ticket #158) instead of carrying Done confirmation forward
  // onto conformance the owner never confirmed.
  const proofWithoutConfirmation = { ...proof }
  delete proofWithoutConfirmation.ownerConfirmation
  savePortItem(input.registryDir, {
    ...item,
    tickets,
    proof: { ...proofWithoutConfirmation, tiers, exceptions },
  })
  const acceptedFlowIds: string[] = []
  for (const flow of content.flows ?? []) {
    try {
      const saved = saveFlow(input.registryDir, confirmedFlow(content, flow))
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
