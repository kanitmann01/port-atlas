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
 * Structured support for `genuinely-not-applicable` (ticket #211): a
 * structural inapplicability claim is not satisfied by a free-text rationale
 * alone. New mapping answers and proof returns must carry a basis matching the
 * tier plus at least one concrete evidence pointer alongside a substantive
 * rationale; the status engine checks the same structure so historical or
 * hand-written claims without it block instead of silently passing. The
 * basis names the structural absence the tier has, never an extraction gap.
 */
export const INAPPLICABILITY_BASES = [
  'no-capability-layer',
  'no-component-layer',
  'no-connection-layer',
  'no-data-point-layer',
] as const
export const inapplicabilityBasisSchema = z.enum(INAPPLICABILITY_BASES)
export type InapplicabilityBasis = z.infer<typeof inapplicabilityBasisSchema>

export const TIER_INAPPLICABILITY_BASES = {
  tier0: 'no-capability-layer',
  tier1: 'no-component-layer',
  tier2: 'no-connection-layer',
  tier3: 'no-data-point-layer',
} as const satisfies Record<ProofTier, InapplicabilityBasis>

export const tierInapplicabilitySchema = z.strictObject({
  basis: inapplicabilityBasisSchema,
  evidence: z.array(z.string().min(1)).min(1),
})
export type TierInapplicability = z.infer<typeof tierInapplicabilitySchema>

/**
 * Normalize rationale text for vague/placeholder checks: lowercase, keep
 * slashes (so `n/a` stays visible) and collapse whitespace and punctuation.
 */
function normalizeRationaleText(rationale: string): string {
  return rationale
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const VAGUE_RATIONALE_FILLERS = new Set([
  'a',
  'all',
  'any',
  'applicable',
  'apply',
  'as',
  'at',
  'be',
  'because',
  'been',
  'being',
  'does',
  'doesnot',
  'do',
  'for',
  'has',
  'have',
  'here',
  'in',
  'is',
  'it',
  'its',
  'n',
  'na',
  'nil',
  'no',
  'none',
  'not',
  'of',
  'on',
  'relevant',
  'same',
  'tbd',
  'that',
  'the',
  'these',
  'they',
  'this',
  'those',
  'tier',
  'to',
  'unknown',
  'was',
  'were',
  'with',
])

const VAGUE_RATIONALE_PHRASES = new Set([
  'n/a',
  'n/a.',
  'na',
  'n a',
  'n.a.',
  'none',
  'nil',
  'tbd',
  'unknown',
  'not applicable',
  'not-applicable',
  'does not apply',
  'not relevant',
  'same',
  'no',
])

const EXTRACTION_FAILURE_PHRASES = [
  'not present in source/target extraction',
  'not present in extraction',
  'not in the extraction',
  'not extracted',
  'extraction unavailable',
  'extraction failed',
  'extraction failure',
  'extraction gap',
  'could not be extracted',
  "couldn't be extracted",
  'could not extract',
  "couldn't extract",
  'unable to extract',
  'failed to extract',
  'missing from extraction',
  'missing in extraction',
  'absent from extraction',
  'no target nodes',
  'no source nodes',
  'not captured by extraction',
  'no nodes extracted',
  'extractor did not',
  'extraction did not',
  'not available from extraction',
  'unsupported language',
  'language not supported',
  'not supported language',
  'unsupported file type',
  'unsupported extension',
]

const NEGATION_OR_FAILURE_PATTERN =
  /\b(?:not|no|never|none|nothing|missing|absent|absence|unavailable|failed|failure|empty|zero|without|unsupported|skipped|only (?:supports?|handles?|parses?|scans?|reads?))\b|\b[a-z]+n t\b|\b[a-z]+n't\b/
const EXTRACTION_MECHANISM_PATTERN =
  /\b(?:extract[a-z]*|scanner[a-z]*|substrate|tree sitter|pipeline)\b/
const PARSER_MECHANISM_PATTERN = /\b(?:parsers?|scanners?|extractors?|substrate)\b/
const OUTPUT_ACTION_PATTERN =
  /\b(?:generat(?:e|es|ed|ing)|yield(?:s|ed|ing)?|produc(?:e|es|ed|ing)|captur(?:e|es|ed|ing)|emit(?:s|ted|ting)?|return(?:s|ed|ing)?|pars(?:e|es|ed|ing)|scan(?:s|ned|ning)?|found|finds?|includ(?:e|es|ed|ing)|contain(?:s|ed|ing)|report(?:s|ed)?)\b/
const OUTPUT_OBJECT_PATTERN = /\b(?:nodes?|graph|tier ?[0-3]|extraction)\b/
const STRONG_ABSENCE_PATTERN =
  /\b(?:no|missing|absent|unavailable|not present|does not|do not|has no|have no|contains no)\b/
const EXTRACTION_CONTEXT_PATTERN =
  /\b(?:for this tier|in the graph|from the source|in source|in target|source|target|tier ?[0-3])\b/

const SPECIFIC_EXTRACTION_DETAIL_PATTERN =
  /\b(?:python|typescript|javascript|ruby|rust|java|kotlin|swift|c\+\+|c#|golang|go|php|scala|elixir|haskell|dart|perl|lua)\b|\.[a-z0-9]{1,5}\b|\b(?:unsupported|not supported)\s+language\b|\blanguage\s+(?:is\s+)?not\s+supported\b/

/** Generic extraction restatements, tolerant of prefixes, articles and casing. */
function isGenericExtractionRestatement(compact: string): boolean {
  const stripped = compact
    .replace(/^(?:the|this|that)\s+/, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (
    stripped === '' ||
    stripped === 'not extracted' ||
    stripped === 'tier not extracted' ||
    stripped === 'extraction unavailable' ||
    stripped === 'extraction failed' ||
    stripped === 'extraction failure' ||
    stripped === 'extraction gap' ||
    stripped === 'no target nodes' ||
    stripped === 'no source nodes' ||
    stripped === 'not present in extraction' ||
    stripped === 'not present in source/target extraction'
  ) {
    return true
  }
  return (
    /^(?:tier\s*[0-3]\s+)?(?:is\s+|was\s+|were\s+)?(?:not|never)\s+(?:extracted|present|available|found|captured)\b/.test(
      stripped,
    ) ||
    /^(?:no|zero)\s+(?:target\s+|source\s+)?nodes?\b/.test(stripped) ||
    /\b(?:not|never)\s+(?:extracted|present|available|found|captured)\b/.test(stripped)
  )
}

/** Whether a rationale is empty or only a placeholder such as "n/a" or "not applicable". */
export function isVagueInapplicabilityRationale(rationale: string | undefined): boolean {
  if (rationale === undefined) return true
  const text = normalizeRationaleText(rationale)
  if (text === '') return true
  if (VAGUE_RATIONALE_PHRASES.has(text)) return true
  const words = text.split(' ').filter(Boolean)
  if (words.length < 4) return true
  return words.every((word) => VAGUE_RATIONALE_FILLERS.has(word))
}

/**
 * Whether a rationale describes an extraction failure rather than structural
 * inapplicability. Used to refuse `genuinely-not-applicable` claims that are
 * only re-labelled extraction gaps.
 */
export function isExtractionFailureRationale(rationale: string | undefined): boolean {
  if (rationale === undefined) return false
  const lower = rationale.trim().toLowerCase()
  if (lower === '') return false
  const compact = normalizeRationaleText(rationale)
  if (lower === LEGACY_EXTRACTION_GAP_REASON || compact === LEGACY_EXTRACTION_GAP_REASON)
    return true
  if (
    EXTRACTION_FAILURE_PHRASES.some((phrase) => lower.includes(phrase) || compact.includes(phrase))
  ) {
    return true
  }
  if (!NEGATION_OR_FAILURE_PATTERN.test(compact) && !NEGATION_OR_FAILURE_PATTERN.test(lower)) {
    return false
  }
  if (EXTRACTION_MECHANISM_PATTERN.test(compact)) return true
  if (PARSER_MECHANISM_PATTERN.test(compact) && OUTPUT_ACTION_PATTERN.test(compact)) return true
  if (OUTPUT_ACTION_PATTERN.test(compact) && OUTPUT_OBJECT_PATTERN.test(compact)) return true
  return (
    /\b(?:nodes?|graph)\b/.test(compact) &&
    STRONG_ABSENCE_PATTERN.test(compact) &&
    EXTRACTION_CONTEXT_PATTERN.test(compact)
  )
}

/**
 * A specific extraction reason is more precise than the generic recorded
 * extraction-gap phrases (for example a scanner language limitation). Unrelated
 * rationales and generic "not extracted" restatements are not specific.
 */
export function isSpecificExtractionReason(rationale: string | undefined): boolean {
  if (rationale === undefined) return false
  const trimmed = rationale.trim()
  if (trimmed === '') return false
  if (VAGUE_RATIONALE_PHRASES.has(normalizeRationaleText(trimmed))) return false
  if (!isExtractionFailureRationale(rationale)) return false
  const compact = normalizeRationaleText(rationale)
  if (isGenericExtractionRestatement(compact)) return false
  return SPECIFIC_EXTRACTION_DETAIL_PATTERN.test(rationale.toLowerCase())
}

/** Whether a rationale is specific enough to support structural inapplicability. */
export function isSubstantiveInapplicabilityRationale(rationale: string | undefined): boolean {
  return (
    rationale !== undefined &&
    !isVagueInapplicabilityRationale(rationale) &&
    !isExtractionFailureRationale(rationale)
  )
}

/**
 * Read tolerance for historical genuinely-not-applicable records: a stored
 * claim written before ticket #211 may carry a vague rationale such as
 * "n/a". It stays readable (never rewritten), while the status engine blocks
 * it until structured support is supplied and new writes use the strict shape.
 */
export function isReadableInapplicabilityRationale(rationale: string | undefined): boolean {
  return (
    rationale !== undefined && rationale.trim() !== '' && !isExtractionFailureRationale(rationale)
  )
}

/** Backward-compatible name for the substantive (new-write) structural rationale check. */
export function isGenuineInapplicabilityRationale(rationale: string | undefined): boolean {
  return isSubstantiveInapplicabilityRationale(rationale)
}

function isConcreteInapplicabilityEvidence(pointer: string): boolean {
  const trimmed = pointer.trim()
  if (trimmed === '') return false
  const text = normalizeRationaleText(trimmed)
  if (VAGUE_RATIONALE_PHRASES.has(text) || VAGUE_RATIONALE_FILLERS.has(text)) return false
  if (['n a', 'na', 'none', 'nil', 'tbd', 'unknown'].includes(text)) return false
  if (/[./:\\]/.test(trimmed)) return true
  return trimmed.length >= 4 && /^[A-Za-z0-9_-]+$/.test(trimmed)
}

interface InapplicabilitySupportEntry {
  tier: ProofTier
  rationale?: string | undefined
  inapplicability?: { basis: string; evidence: readonly string[] } | undefined
}

/**
 * Why a `genuinely-not-applicable` entry lacks structured support, or
 * undefined when its rationale is substantive, its structured basis matches
 * the tier, and it carries at least one concrete evidence pointer.
 */
export function inapplicabilitySupportIssue(
  entry: InapplicabilitySupportEntry,
): string | undefined {
  if (!isSubstantiveInapplicabilityRationale(entry.rationale)) {
    return 'its rationale is missing, vague or all-NA, or describes an extraction failure rather than structural inapplicability'
  }
  const support = entry.inapplicability
  if (support === undefined) {
    return 'it needs structured inapplicability support: a tier-matching basis and at least one evidence pointer'
  }
  const expected = TIER_INAPPLICABILITY_BASES[entry.tier]
  if (support.basis !== expected) {
    return `its inapplicability basis must be ${expected} for ${entry.tier}`
  }
  if (
    support.evidence.length === 0 ||
    support.evidence.some((pointer) => !isConcreteInapplicabilityEvidence(pointer))
  ) {
    return 'its inapplicability evidence needs at least one concrete pointer, not a placeholder'
  }
  return undefined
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
