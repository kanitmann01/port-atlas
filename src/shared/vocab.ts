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

export const TIER_CONFORMANCE_OUTCOMES = ['matched', 'missing', 'excepted'] as const
export const tierConformanceOutcomeSchema = z.enum(TIER_CONFORMANCE_OUTCOMES)
export type TierConformanceOutcome = z.infer<typeof tierConformanceOutcomeSchema>

export function statusCategory(status: Status): StatusCategory {
  return STATUS_CATEGORIES[status]
}
