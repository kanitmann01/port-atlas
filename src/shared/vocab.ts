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

export const STATUS_CATEGORIES = {
  unassessed: 'Backlog',
  missing: 'Backlog',
  planned: 'Backlog',
  inport: 'In progress',
  inreview: 'In progress',
  ported: 'Done',
  verified: 'Done',
  skipped: 'Skipped',
} as const satisfies Record<Status, StatusCategory>

export function statusCategory(status: Status): StatusCategory {
  return STATUS_CATEGORIES[status]
}
