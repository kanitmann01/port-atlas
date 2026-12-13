/**
 * The shapes the console server answers with. They mirror the JSON, and the
 * console imports nothing from the server or core modules: only these types
 * and the vocabulary in src/shared.
 */

export interface GraphNode {
  id: string
  repo: string
  kind: string
  label: string
  file?: string
  line?: number
  props: Record<string, unknown>
  provenance: string
  extractor: string
}

export interface CountOption {
  value: string
  count: number
}

export interface MapPage {
  nodes: GraphNode[]
  total: number
  offset: number
  limit: number
  kinds: CountOption[]
  repositories: CountOption[]
}

export interface NodeEdge {
  id: string
  relation: string
  direction: 'in' | 'out'
  other: { id: string; label: string; kind: string; repo: string }
}

export interface NodeDetail {
  node: GraphNode
  commit: string | null
  edges: NodeEdge[]
}

export type JobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'partial' | 'cancelled'

export interface JobError {
  code: string
  message: string
  why?: string
  fix?: string
  preserved?: string
}

export interface Job {
  id: string
  name: string
  type: string
  state: JobState
  startedBy: string
  done: number
  total: number | null
  phase: string | null
  createdAt: string
  startedAt: string | null
  endedAt: string | null
  error: JobError | null
  preserved: string | null
}

export interface Health {
  status: 'ok'
  version: string
  build: { id: string; builtAt: string; pins: Record<string, string> } | null
}

export interface RepositoryStatus {
  name: string
  role: string
  path: string
  pinnedCommit: string | null
  head: string | null
  stale: boolean
  nodes: number
  edges: number
}

export interface SharedStatus {
  nodes: number
  edges: number
  byExtractor: Record<string, { nodes: number; edges: number }>
}

export interface StatusReport {
  workspace: string
  build: { id: string; builtAt: string; substrate: string; substrateVersion?: string } | null
  stale: boolean
  /** Every node in the current build, whatever repository value it carries. */
  nodes: number
  repositories: RepositoryStatus[]
  shared: SharedStatus
  totals: { nodes: number; edges: number }
  job: Job | null
}

export interface Counts {
  counts: Record<string, number | null>
}

export type BoardColumnId = 'waiting' | 'in-progress' | 'being-checked' | 'blocked' | 'done'

export interface BoardException {
  sourceBehaviour: string
  targetDifference: string
  reason: string
  approver?: string
}

export interface BoardLeanness {
  singleUseHelpers: string[]
  productionLoc: number
  testLoc: number
  breachApprover?: string
}

/** One board card (and items row): the shared work view row from /api/board. */
export interface BoardCard {
  itemId: string
  title: string
  area: string
  parity: string
  status: string
  statusReason: string
  column: BoardColumnId | null
  columnReason: string
  blockers: string[]
  proofBlockers: string[]
  gateBlockers: string[]
  queueBlockers: Array<{ kind: string; message: string; dependencyId?: string }>
  queueState: 'waiting' | 'assigned' | 'not-queued'
  position: number
  assignee: string | null
  assignedAt: string | null
  hasProof: boolean
  exceptions: BoardException[]
  exceptionCount: number
  unapprovedExceptionCount: number
  leanness: BoardLeanness | null
  ownerConfirmation: { by: string; at: string } | null
  tickets: Array<{ number: number; kind: string }>
}

export interface BoardColumnView {
  id: BoardColumnId
  label: string
  cards: BoardCard[]
}

export interface BoardView {
  rows: BoardCard[]
  cards: BoardCard[]
  columns: BoardColumnView[]
  areas: string[]
}

export type ChecklistEntryStatus = 'open' | 'done'

export interface ChecklistTicketRef {
  number: number
  kind: 'issue' | 'pr'
}

/** One checklist entry as GET /api/checklist returns it (ticket #74). */
export interface ChecklistEntry {
  id: string
  title: string
  parentId?: string
  itemId?: string
  ticket?: ChecklistTicketRef
  criteriaRevision: number
  doneWhen: string
  proofRef?: string
  status: ChecklistEntryStatus
  rev: number
  depth: number
  assignee: string | null
  currentCriteriaRevision: number | null
  proofRefs: string[]
}

export interface ChecklistView {
  entries: ChecklistEntry[]
  progress: { done: number; total: number }
}

export interface AddChecklistEntryInput {
  by?: string
  title: string
  parentId?: string
  itemId?: string
  ticket?: ChecklistTicketRef
}

export interface TickChecklistEntryInput {
  by: string
  proofRef: string
  expectedRevision: number
  expectedCriteriaRevision: number
}

/** A terminal job state: no further change will come. */
export function isTerminal(state: JobState): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'partial' || state === 'cancelled'
}
