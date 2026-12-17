import type { GateRecord } from '../../shared/contracts.ts'
import {
  type GenericProposal,
  type MinedContent,
  type MinedEntry,
  minedContentSchema,
  minedEntrySignature,
  proposalKey,
} from '../../shared/proposal.ts'
import type { EventLog } from '../events/log.ts'
import { effectiveDecision, loadProposals, recordedDecisions } from '../review/queue.ts'
import { loadFeatures, nextFeatureNumber, saveFeatures } from './features.ts'

/**
 * Mining acceptance (tickets #14 and #146): accepting a mined feature
 * proposal in Review records one discovered feature per entry in
 * `registry/features.json` (see features.ts). It creates no port items, no
 * queue entries and no board cards: mining is discovery, and executable
 * migration units are derived later, deterministically, from an owner
 * selection (see derive-units.ts).
 *
 * The two-layer model replaces the earlier one-to-one claim. Several
 * discovered features may name the same source nodes (a broad pipeline and
 * a module entry about it both survive), at any tier, in any order: the
 * only dedupe is an exact mined entry signature already in the store or
 * earlier in the same proposal, reported as `already-covered`. Partial,
 * subset, superset and cross-tier overlaps are always preserved, so
 * acceptance is lossless and order-independent. The one other skip is
 * `unknown-bucket`: the no-section unknown fallback bucket, excluded the
 * way seeding excludes it (the `unknown` capability, an `unknown` area, or
 * an `Unknown section` title); a skipped bucket entry consumes nothing, so
 * a later valid entry sharing its non-unknown nodes is still recorded.
 *
 * Feature ids come from the maximum existing suffix plus one, padded to at
 * least three digits, so an id is never reused. Repeating an acceptance
 * (a crash-completed decision, say) creates no new features and reports
 * the same skips. Confidence stays on the feature as triage colour:
 * acceptance confers no acceptance of behaviour and no Done, and starts no
 * porting.
 *
 * A `feature` proposal whose content is not mined entries (the generic
 * fixtures other callers write) is not mined content: it records nothing
 * and reports `mined: false`, so its Review behaviour is unchanged.
 */
export type MinedSkipReason = 'already-covered' | 'unknown-bucket'

export interface MinedSkip {
  title: string
  sourceNodeIds: string[]
  reason: MinedSkipReason
}

export interface MinedAcceptanceResult {
  mined: boolean
  /** Ids of the discovered features this call recorded, in allocation order. */
  createdFeatureIds: string[]
  /** Entries this call did not record, each with its reason. */
  skipped: MinedSkip[]
}

/** The mined entries of a feature proposal, or null when it carries none. */
export function minedEntriesOf(proposal: GenericProposal): MinedContent | null {
  if (proposal.kind !== 'feature') return null
  const parsed = minedContentSchema.safeParse(proposal.content)
  return parsed.success ? parsed.data : null
}

function isUnknownBucketEntry(entry: MinedEntry): boolean {
  if (entry.title.trim().toLowerCase() === 'unknown section') return true
  if (entry.area.trim().toLowerCase() === 'unknown') return true
  return entry.sourceNodeIds.some((nodeId) => {
    const local = nodeId.slice(nodeId.indexOf(':') + 1)
    return local === 'Capability/unknown'
  })
}

export interface AcceptMinedInput {
  registryDir: string
  proposal: GenericProposal
  /** Who accepted, recorded on every feature created; defaults to `owner`. */
  acceptedBy?: string | undefined
  /** True when a validation identity accepted this proposal in simulation. */
  validationOnly?: boolean | undefined
  gateRecord?: GateRecord | undefined
  /** When acceptance happened, recorded on every feature created. */
  now?: (() => Date) | undefined
}

/** Unique-ify node ids keeping first-seen order (an entry may repeat one). */
function uniqueNodeIds(nodeIds: readonly string[]): string[] {
  return [...new Set(nodeIds)]
}

/**
 * Record one discovered feature per mined entry, skipping only exact
 * signature duplicates and unknown-bucket entries. Writes the features
 * file once, and only when at least one feature was recorded.
 */
export function acceptMinedProposal(input: AcceptMinedInput): MinedAcceptanceResult {
  const content = minedEntriesOf(input.proposal)
  if (content === null) return { mined: false, createdFeatureIds: [], skipped: [] }
  const validationOnly = input.validationOnly === true
  const existing = loadFeatures(input.registryDir, { includeValidationOnly: validationOnly })
  const signatures = new Set(existing.map((feature) => feature.signature))
  let next = nextFeatureNumber(existing)
  const acceptedAt = (input.now ?? (() => new Date()))().toISOString()
  const acceptedBy = input.acceptedBy ?? 'owner'
  const key = proposalKey(input.proposal.runId, input.proposal.id)
  const created: typeof existing = []
  const createdFeatureIds: string[] = []
  const skipped: MinedSkip[] = []
  for (const entry of content.entries) {
    const sourceNodeIds = uniqueNodeIds(entry.sourceNodeIds)
    if (isUnknownBucketEntry({ ...entry, sourceNodeIds })) {
      skipped.push({ title: entry.title, sourceNodeIds, reason: 'unknown-bucket' })
      continue
    }
    const signature = minedEntrySignature({ ...entry, sourceNodeIds })
    if (signatures.has(signature)) {
      skipped.push({ title: entry.title, sourceNodeIds, reason: 'already-covered' })
      continue
    }
    const id = `DF-${String(next).padStart(3, '0')}`
    next += 1
    created.push({
      id,
      signature,
      tier: entry.tier,
      title: entry.title,
      area: entry.area,
      sourceNodeIds,
      evidence: [...entry.evidence],
      confidence: entry.confidence,
      ...(entry.rationale === undefined ? {} : { rationale: entry.rationale }),
      proposalKey: key,
      acceptedAt,
      acceptedBy,
      ...(validationOnly ? { validationOnly: true } : {}),
      ...(input.gateRecord === undefined ? {} : { gateRecord: input.gateRecord }),
    })
    signatures.add(signature)
    createdFeatureIds.push(id)
  }
  if (created.length > 0) saveFeatures(input.registryDir, [...existing, ...created])
  return { mined: true, createdFeatureIds, skipped }
}

export interface RejectedMiningOptions {
  cacheDir: string
  eventLog: EventLog
}

/**
 * The signatures of mined entries a rejected feature proposal carries. The
 * rejected proposal file (with its decision, and the owner's note as its
 * reason) and the event log are the record: a later mining run excludes
 * these signatures, so it does not propose a rejected entry again.
 */
export function rejectedMiningSignatures(options: RejectedMiningOptions): Set<string> {
  const decisions = recordedDecisions(options.eventLog)
  const signatures = new Set<string>()
  for (const stored of loadProposals(options.cacheDir)) {
    const proposal = stored.proposal
    if (proposal.kind !== 'feature') continue
    if (effectiveDecision(proposal, decisions) !== 'rejected') continue
    const content = minedEntriesOf(proposal)
    if (content === null) continue
    for (const entry of content.entries) signatures.add(minedEntrySignature(entry))
  }
  return signatures
}
