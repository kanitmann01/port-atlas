import { z } from 'zod'
import { isConcreteEvidencePointer } from './evidence.ts'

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

const CANONICAL_INAPPLICABILITY_RATIONALES = {
  'no-capability-layer': 'No tier 0 capability layer applies to the source.',
  'no-component-layer': 'No tier 1 component layer applies to the source.',
  'no-connection-layer': 'No tier 2 connection layer applies to the source.',
  'no-data-point-layer': 'No tier 3 data point layer applies to the source.',
} as const satisfies Record<InapplicabilityBasis, string>

/** The deterministic product string for one structured basis code. */
export function canonicalInapplicabilityRationale(basis: InapplicabilityBasis): string {
  return CANONICAL_INAPPLICABILITY_RATIONALES[basis]
}

/** Whether a supplied free-text rationale is exactly the canonical string for its basis. */
export function isCanonicalInapplicabilityRationale(
  rationale: string | undefined,
  basis: InapplicabilityBasis,
): boolean {
  return rationale === undefined || rationale === canonicalInapplicabilityRationale(basis)
}

/** The displayed rationale: historical free text when present, otherwise derived from the basis. */
export function displayedInapplicabilityRationale(
  rationale: string | undefined,
  basis: string | undefined,
): string | undefined {
  const trimmed = rationale?.trim()
  if (trimmed !== undefined && trimmed !== '') return trimmed
  if (basis !== undefined && (INAPPLICABILITY_BASES as readonly string[]).includes(basis)) {
    return canonicalInapplicabilityRationale(basis as InapplicabilityBasis)
  }
  return undefined
}

/**
 * The strict write-shape rationale check: new genuinely-not-applicable claims
 * are structured (basis plus grounded evidence); free text is either absent
 * or exactly the canonical product string for the basis, never arbitrary prose.
 */
export function inapplicabilityRationaleIssue(
  entry: InapplicabilitySupportEntry,
): string | undefined {
  const support = entry.inapplicability
  if (support === undefined) return undefined
  if (!(INAPPLICABILITY_BASES as readonly string[]).includes(support.basis)) return undefined
  if (
    !isCanonicalInapplicabilityRationale(entry.rationale, support.basis as InapplicabilityBasis)
  ) {
    return 'its rationale must be omitted or exactly equal the canonical product string for its basis'
  }
  return undefined
}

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
  'no support for',
  'support is unavailable',
  'support is missing',
  'support is not available',
  'not installed',
  'incompatible with',
  'not compatible with',
  'struggles with',
  'cannot handle',
  'cannot read',
  'failed to read',
  'cannot parse',
  'cannot be parsed',
  'could not parse',
  'could not be parsed',
  'failed to parse',
  'unable to parse',
  'cannot process',
  'failed to process',
  'unable to process',
  'cannot scan',
  'failed to scan',
  'cannot be read',
  'could not be read',
  'no extractor',
  'no parser',
  'no scanner',
  'no extraction tool',
  'were extracted',
  'are extracted',
  'was extracted',
  'is extracted',
  'extracted no',
  'found no',
  'were found',
  'was found',
  'are found',
  'is found',
]

const LANGUAGE_NAMES =
  'python|typescript|javascript|ruby|rust|java|kotlin|swift|golang|php|scala|elixir|haskell|dart|perl|lua|zig|solidity|nim|groovy|fsharp|clojure|erlang|ocaml|julia|fortran|clojure|c\\+\\+|c#'
const LANGUAGE_TOKEN_PATTERN = new RegExp(`\\b(?:${LANGUAGE_NAMES})\\b`, 'i')
const LANGUAGE_SUPPORT_FAILURE_PATTERNS = [
  new RegExp(
    `\\b(?:${LANGUAGE_NAMES})\\b[^.]{0,40}\\b(?:not supported|unsupported|support\\s+(?:is\\s+)?(?:unavailable|missing|absent|not available|not installed)|lacks?\\s+support|missing|omitted|ignored|skipped|failed|cannot|unable|incompatible|struggles?|cannot handle|not installed|not available|unavailable)\\b`,
    'i',
  ),
  new RegExp(
    `\\b(?:lacks?|without|missing|unsupported|not supported|no|has no|have no|cannot handle|incompatible with|struggles? with)\\s+(?:support\\s+for\\s+)?(?:${LANGUAGE_NAMES})\\b`,
    'i',
  ),
  new RegExp(`\\b(?:no|has no|have no|without|lacks?)\\s+(?:${LANGUAGE_NAMES})\\s+support\\b`, 'i'),
  new RegExp(
    `\\b(?:${LANGUAGE_NAMES})\\s+support\\s+(?:is\\s+)?(?:unavailable|missing|absent|not available|not installed)\\b`,
    'i',
  ),
  /\b(?:unsupported|not supported)\s+language\b/i,
  /\blanguage\s+(?:is\s+)?not\s+supported\b/i,
  /\bno\s+support\s+for\s+(?:the\s+)?(?:target\s+)?language\b/i,
  /\bsupport\s+(?:is\s+)?(?:unavailable|missing|not available)\b/i,
]
const TOOLING_PATTERN =
  /\b(?:extractor|extraction|extractors|extracting|scanners?|parsers?|parsing|grammar|tooling|tools?|pipeline|substrate|tree[- ]sitter|graph builder|node builder|analy[sz]ers?|importers?|loaders?|indexers?|readers?|walkers?)\b/
const TOOLING_FAILURE_PATTERN =
  /\b(?:cannot|can t|could not|couldn t|unable|lacks?|lacking|fail(?:s|ed|ure|ing)?|crash(?:es|ed|ing)?|omitted|omits?|ignored|ignores?|unsupported|not supported|not installed|not available|incompatible|struggles?|broken|not working|missing|absent|unavailable|skipped|not (?:read|parsed|scanned|built|retrieved|captured|extracted|generated|yielded|produced|emitted|returned|found|included|present|run|used|installed|available)|did not|was not|were not|does not|no support|has no support|have no support|only (?:supports?|handles?|parses?|scans?|reads?)|cannot handle)\b|\b[a-z]+n t\b|\b[a-z]+n't\b/
const TOOLING_ABSENCE_PATTERN =
  /\b(?:has|have|had|contains?|contained|includes?|included|finds?|found|sees?|saw|reports?|reported|detects?|detected|observes?|observed|produces?|produced|generates?|generated|emits?|emitted|yields?|yielded|returns?|returned|outputs?|output|extracts?|extracted|parses?|parsed|reads?|read|scans?|scanned|supports?|supported|handles?|handled)\s+(?:no|nothing)\b|\bno\s+(?:extractor|extraction tool|scanner|parser|tool)\b/i
const OUTPUT_ACTION_PATTERN =
  /\b(?:generat(?:e|es|ed|ing)|yield(?:s|ed|ing)?|produc(?:e|es|ed|ing)|captur(?:e|es|ed|ing)|emit(?:s|ted|ting)?|return(?:s|ed|ing)?|retriev(?:e|es|ed|ing)|buil(?:d|ds|t|ding)|pars(?:e|es|ed|ing)|scan(?:s|ned|ning)?|found|finds?)\b/
const OUTPUT_OBJECT_PATTERN = /\b(?:nodes?|graph|extraction)\b/
const OUTPUT_FAILURE_PATTERN =
  /\b(?:not|never|no|zero|cannot|can t|could not|couldn t|unable|fail(?:s|ed|ure)?|missing|absent|omitted|ignored|lacks?|did not|was not|were not|is not|are not|without|unsupported)\b|\b[a-z]+n t\b|\b[a-z]+n't\b/
const NO_NODES_PATTERN =
  /\b(?:no|zero)\s+(?:tier\s*(?:[0-3]|zero|one|two|three)\s+)?(?:source\s+|target\s+)?nodes?\b/

const SPECIFIC_EXTRACTION_EXTENSION_PATTERN =
  /\b[a-z0-9_-]+\.(?:py|pyi|ts|tsx|mts|cts|js|jsx|mjs|cjs|go|rb|rs|java|kt|kts|swift|php|scala|sc|ex|exs|hs|dart|pl|lua|zig|sol|nim|groovy|fs|vb|clj|erl|ml|jl|r|f90|c|h|cc|cpp|cxx|hpp|cs)\b|(?:^|[^a-z0-9])\.(?:py|pyi|ts|tsx|js|jsx|go|rb|rs|java|kt|swift|php|scala|ex|hs|dart|pl|lua|zig|sol|nim|groovy|fs|vb|clj|erl|ml|jl|r)\b/i

const STRUCTURAL_ABSENCE_MARKER =
  /\b(?:no|without|zero|never|lacks?|lacking|does not have|do not have|doesn't have|don't have|does not contain|do not contain|does not include|do not include|does not produce|do not produce|does not generate|do not generate|does not emit|do not emit|does not build|do not build|does not expose|do not expose|does not offer|do not offer|does not define|do not define|has no|have no)\b/gi

/**
 * Tier-appropriate structural objects a genuine inapplicability rationale
 * must state the source lacks (tied to the structured basis/tier): capability
 * or user-facing surfaces for Tier 0, components/modules for Tier 1,
 * connections/links for Tier 2, and data points/models for Tier 3.
 */
const TIER_STRUCTURAL_OBJECT_PATTERNS: Record<ProofTier, RegExp> = {
  tier0:
    /\b(?:capabilit(?:y|ies)|capability layer|capability grouping|user[- ]facing|user interface|ui|screens?|routes?|navigation|features?|surfaces?|flows?|command handlers?|use cases?)\b/i,
  tier1:
    /\b(?:components?|component layers?|component architecture|modules?|module layers?|services?|handlers?|entry points?|application code|architectur(?:e|al) layers?|data[- ]stores?)\b/i,
  tier2:
    /\b(?:connections?|links?|calls?|dependenc(?:y|ies)|symbols?|functions?|classes?|imports?)\b/i,
  tier3:
    /\b(?:data points?|data point layers?|data models?|persistent data|stored data|values?|state|data storage)\b/i,
}

function mentionedTiers(rationale: string): ProofTier[] {
  const found = new Set<ProofTier>()
  const lower = rationale.toLowerCase()
  for (const match of lower.matchAll(/\btier\s*([0-3])\b/g)) {
    found.add(`tier${match[1]}` as ProofTier)
  }
  return [...found]
}

/**
 * Whether a rationale positively states absence of tier-appropriate structural
 * objects with an absence verb/negation (for example "contains no components",
 * "produces no UI", "without data points"). This is required for new genuine
 * inapplicability claims so acceptance is grounded in a structural claim, not
 * merely in avoiding a blocklist.
 */
export function hasStructuralAbsenceClaim(
  rationale: string | undefined,
  tier?: ProofTier,
): boolean {
  if (rationale === undefined || rationale.trim() === '') return false
  const lower = rationale.trim().toLowerCase()
  const tiers =
    tier !== undefined
      ? [tier]
      : (() => {
          const mentioned = mentionedTiers(rationale)
          return mentioned.length > 0 ? mentioned : [...PROOF_TIERS]
        })()
  for (const candidate of tiers) {
    const objectPattern = TIER_STRUCTURAL_OBJECT_PATTERNS[candidate]
    for (const match of lower.matchAll(STRUCTURAL_ABSENCE_MARKER)) {
      const window = lower.slice(match.index, match.index + 120)
      if (objectPattern.test(window)) return true
    }
  }
  return false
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
 * Whether a rationale describes an extraction/tooling or language-support
 * failure rather than structural inapplicability. Refusal is driven by
 * extraction-tool or language-support failure indicators, never by broad
 * absence words around structural statements such as "contains no data points
 * at tier3" or "produces no Tier 1 components".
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
  if (
    LANGUAGE_SUPPORT_FAILURE_PATTERNS.some(
      (pattern) => pattern.test(lower) || pattern.test(compact),
    )
  ) {
    return true
  }
  const tooling = TOOLING_PATTERN.test(compact) || TOOLING_PATTERN.test(lower)
  if (
    tooling &&
    (TOOLING_FAILURE_PATTERN.test(compact) ||
      TOOLING_FAILURE_PATTERN.test(lower) ||
      TOOLING_ABSENCE_PATTERN.test(compact) ||
      TOOLING_ABSENCE_PATTERN.test(lower))
  ) {
    return true
  }
  const outputAction = OUTPUT_ACTION_PATTERN.test(compact) || OUTPUT_ACTION_PATTERN.test(lower)
  const outputObject = OUTPUT_OBJECT_PATTERN.test(compact) || OUTPUT_OBJECT_PATTERN.test(lower)
  const outputFailure = OUTPUT_FAILURE_PATTERN.test(compact) || OUTPUT_FAILURE_PATTERN.test(lower)
  if (outputAction && outputObject && outputFailure) {
    const structuralObject = Object.values(TIER_STRUCTURAL_OBJECT_PATTERNS).some(
      (pattern) => pattern.test(compact) || pattern.test(lower),
    )
    if (!structuralObject || tooling) return true
  }
  return NO_NODES_PATTERN.test(compact) || NO_NODES_PATTERN.test(lower)
}

/**
 * A specific extraction reason names concrete extraction evidence (a language
 * or source file extension) backed by extraction-failure language. Unrelated
 * rationales mentioning ordinary words or version numbers are not specific.
 */
export function isSpecificExtractionReason(rationale: string | undefined): boolean {
  if (rationale === undefined) return false
  const trimmed = rationale.trim()
  if (trimmed === '') return false
  if (VAGUE_RATIONALE_PHRASES.has(normalizeRationaleText(trimmed))) return false
  if (!isExtractionFailureRationale(rationale)) return false
  const lower = rationale.toLowerCase()
  if (LANGUAGE_TOKEN_PATTERN.test(lower)) return true
  if (SPECIFIC_EXTRACTION_EXTENSION_PATTERN.test(lower)) return true
  return /\bgo\s+(?:files?|sources?|code|module|package)\b/.test(lower)
}

/**
 * Whether a rationale is specific enough to support structural inapplicability:
 * not vague, not an extraction/tooling or language-support failure, and
 * positively stating a tier-appropriate structural absence.
 */
export function isSubstantiveInapplicabilityRationale(
  rationale: string | undefined,
  tier?: ProofTier,
): boolean {
  return (
    rationale !== undefined &&
    !isVagueInapplicabilityRationale(rationale) &&
    !isExtractionFailureRationale(rationale) &&
    hasStructuralAbsenceClaim(rationale, tier)
  )
}

/**
 * Read tolerance for historical genuinely-not-applicable records: any stored
 * free-text rationale stays readable and unchanged. Prose text is never an
 * acceptance criterion; status blocks records without structured support.
 */
export function isReadableInapplicabilityRationale(rationale: string | undefined): boolean {
  return rationale !== undefined && rationale.trim() !== ''
}

/**
 * Legacy name retained for discovery's generated structural outcome schema;
 * proof and mapping acceptance use structured support instead.
 */
export function isGenuineInapplicabilityRationale(rationale: string | undefined): boolean {
  return isSubstantiveInapplicabilityRationale(rationale)
}

function isConcreteInapplicabilityEvidence(pointer: string): boolean {
  return isConcreteEvidencePointer(pointer)
}

interface InapplicabilitySupportEntry {
  tier: ProofTier
  rationale?: string | undefined
  inapplicability?: { basis: string; evidence: readonly string[] } | undefined
}

/**
 * Why a `genuinely-not-applicable` entry lacks structured support, or
 * undefined when its tier-matching basis code and concrete evidence pointer
 * are present. Free-text rationale is never evaluated here.
 */
export function inapplicabilitySupportIssue(
  entry: InapplicabilitySupportEntry,
): string | undefined {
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
  const rationaleIssue = inapplicabilityRationaleIssue(entry)
  if (rationaleIssue !== undefined) return rationaleIssue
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
