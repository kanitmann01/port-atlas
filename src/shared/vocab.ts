import { z } from 'zod'

/**
 * Where a fact came from. `parsed` facts come from deterministic extractors
 * and need no review; anything an AI `proposed` stays a proposal until it is
 * `confirmed`; an `override` is a human decision that replaces a derived value.
 */
export const PROVENANCES = ['parsed', 'proposed', 'confirmed', 'override'] as const
export const provenanceSchema = z.enum(PROVENANCES)
export type Provenance = z.infer<typeof provenanceSchema>

/** Kinds are an open vocabulary: any PascalCase-style identifier is valid. */
const KIND_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/
export const nodeKindSchema = z
  .string()
  .regex(KIND_PATTERN, 'Node kinds are identifiers such as IpcChannel or Screen')
export type NodeKind = z.infer<typeof nodeKindSchema>

/** The kinds extractors and the console intend to use; new ones are allowed. */
export const KNOWN_NODE_KINDS = [
  // structural
  'System',
  'Module',
  'File',
  'Symbol',
  'Route',
  'IpcChannel',
  'Setting',
  'DbTable',
  'LoopStep',
  'Cli',
  // feature
  'Screen',
  'Panel',
  'Tile',
  'Overlay',
  'Action',
  'Flow',
  'FlowStep',
  'Capability',
  'Integration',
  'DataAsset',
  'DataPoint',
  'Preference',
  // evidence
  'Doc',
  'Decision',
  'Spec',
  'Ticket',
  'Test',
  'Statement',
] as const satisfies readonly NodeKind[]

/** Relations are an open vocabulary too: lowercase snake_case identifiers. */
const RELATION_PATTERN = /^[a-z][a-z0-9_]*$/
export const relationSchema = z
  .string()
  .regex(RELATION_PATTERN, 'Relations are snake_case identifiers such as ports_to')
export type Relation = z.infer<typeof relationSchema>

export const KNOWN_RELATIONS = [
  'contains',
  'method',
  'imports',
  'imports_from',
  'calls',
  'inherits',
  'references',
  'renders',
  'navigates_to',
  'triggers',
  'handles',
  'invokes',
  'step_of',
  'depends_on',
  'documented_in',
  'decided_by',
  'verified_by',
  'tracked_by',
  'ports_to',
] as const satisfies readonly Relation[]

/** Status categories shown as columns in the console. */
export type StatusCategory = 'Backlog' | 'In progress' | 'Done' | 'Skipped'

/** The lifecycle of a port item, in order from least to most advanced. */
export const STATUSES = [
  'unassessed',
  'missing',
  'planned',
  'inport',
  'inreview',
  'ported',
  'verified',
  'skipped',
] as const
export const statusSchema = z.enum(STATUSES)
export type Status = z.infer<typeof statusSchema>

/**
 * `ported` sits in progress, not done: code landing through links and closed
 * tickets is progress, while only a verified proof record (see contracts)
 * counts as done.
 */
export const STATUS_CATEGORIES = {
  unassessed: 'Backlog',
  missing: 'Backlog',
  planned: 'Backlog',
  inport: 'In progress',
  inreview: 'In progress',
  ported: 'In progress',
  verified: 'Done',
  skipped: 'Skipped',
} as const satisfies Record<Status, StatusCategory>

/** The four graph tiers a proof record reports conformance for, in order. */
export const PROOF_TIERS = ['tier0', 'tier1', 'tier2', 'tier3'] as const
export const proofTierSchema = z.enum(PROOF_TIERS)
export type ProofTier = z.infer<typeof proofTierSchema>

export const PROOF_TIER_LABELS = {
  tier0: 'Tier 0 capability',
  tier1: 'Tier 1 component',
  tier2: 'Tier 2 code connections',
  tier3: 'Tier 3 data points',
} as const satisfies Record<ProofTier, string>

/** How a behaviour check was run against the new code. */
export const BEHAVIOUR_CHECK_KINDS = ['unit', 'integration', 'manual-scenario'] as const
export const behaviourCheckKindSchema = z.enum(BEHAVIOUR_CHECK_KINDS)
export type BehaviourCheckKind = z.infer<typeof behaviourCheckKindSchema>

export const BEHAVIOUR_CHECK_RESULTS = ['passed', 'failed'] as const
export const behaviourCheckResultSchema = z.enum(BEHAVIOUR_CHECK_RESULTS)
export type BehaviourCheckResult = z.infer<typeof behaviourCheckResultSchema>

/**
 * The six distinct tier conformance outcomes (decision D35): each tier claim
 * says which one it is, so an extraction failure is never silently read as an
 * approved match, a missing capability or a genuine inapplicability.
 * - `matched`: conformance demonstrated against the source.
 * - `mismatched`: conformance contradicts the source; blocks Done.
 * - `genuinely-not-applicable`: the tier structurally does not apply; needs a
 *   non-empty rationale that is not an extraction failure.
 * - `extraction-unavailable`: the tier could not be extracted (a product
 *   limitation); never passes as a match or exception and blocks Done.
 * - `missing`: expected functionality is absent; blocks Done.
 * - `excepted`: an explicitly approved exception for that tier; passes only
 *   with an owner-approved exception record.
 * The string values below are the exact stored schema enum values.
 */
export const TIER_CONFORMANCE_OUTCOMES = [
  'matched',
  'mismatched',
  'genuinely-not-applicable',
  'extraction-unavailable',
  'missing',
  'excepted',
] as const
export const tierConformanceOutcomeSchema = z.enum(TIER_CONFORMANCE_OUTCOMES)
export type TierConformanceOutcome = z.infer<typeof tierConformanceOutcomeSchema>

export const TIER_CONFORMANCE_OUTCOME_LABELS = {
  matched: 'Matched',
  mismatched: 'Mismatched',
  'genuinely-not-applicable': 'Genuinely not applicable',
  'extraction-unavailable': 'Extraction unavailable',
  missing: 'Missing expected functionality',
  excepted: 'Excepted',
} as const satisfies Record<TierConformanceOutcome, string>

/** Outcomes that claim a target position and therefore need a target pointer. */
export const TARGET_POINTER_REQUIRED_OUTCOMES = [
  'matched',
  'mismatched',
  'excepted',
] as const satisfies readonly TierConformanceOutcome[]

export function outcomeNeedsTargetPointer(outcome: TierConformanceOutcome): boolean {
  return (TARGET_POINTER_REQUIRED_OUTCOMES as readonly TierConformanceOutcome[]).includes(outcome)
}

/**
 * The reason Migration 1 and Migration 2 stored on synthesized exceptions for
 * extraction gaps (as `excepted`). Kept for tolerant reads and honest legacy
 * labels; new reads never reclassify the stored evidence.
 */
export const LEGACY_EXTRACTION_GAP_REASON = 'tier not present in source/target extraction'

/** The extraction-gap phrase new proposals record as the rationale for `extraction-unavailable`. */
export const EXTRACTION_GAP_REASON = 'tier not present in source/target extraction'

/**
 * Whether a rationale describes an extraction failure rather than structural
 * inapplicability. Used to refuse `genuinely-not-applicable` claims that are
 * only re-labelled extraction gaps.
 */
export function isExtractionFailureRationale(rationale: string | undefined): boolean {
  if (rationale === undefined) return false
  const text = rationale.trim().toLowerCase()
  if (text === '') return false
  if (text === LEGACY_EXTRACTION_GAP_REASON) return true
  return [
    'not present in source/target extraction',
    'not extracted',
    'extraction unavailable',
    'extraction failed',
    'could not be extracted',
    "couldn't be extracted",
    'no target nodes',
  ].some((phrase) => text.includes(phrase))
}

/** A non-empty rationale that supports structural inapplicability, not an extraction failure. */
export function isGenuineInapplicabilityRationale(rationale: string | undefined): boolean {
  return (
    rationale !== undefined && rationale.trim() !== '' && !isExtractionFailureRationale(rationale)
  )
}

/** Whether a stored exception is the legacy Migration 1/2 extraction-gap record. */
export function isLegacyExtractionGapException(exception: { reason: string }): boolean {
  return exception.reason.trim().toLowerCase() === LEGACY_EXTRACTION_GAP_REASON
}

/** Whether a stored tier outcome is the legacy `excepted` extraction-gap shape. */
export function isLegacyExtractionGapOutcome(
  outcome: TierConformanceOutcome,
  tier: ProofTier,
  exceptions: readonly { tier: ProofTier; reason: string }[],
): boolean {
  return (
    outcome === 'excepted' &&
    exceptions.some(
      (exception) => exception.tier === tier && isLegacyExtractionGapException(exception),
    )
  )
}

export function statusCategory(status: Status): StatusCategory {
  return STATUS_CATEGORIES[status]
}
