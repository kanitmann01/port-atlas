import type {
  CapabilitySelection,
  Contradiction,
  DiscoveryCapability,
  DiscoveryEvidence,
  DiscoveryRecord,
  DiscoveryTierStatus,
  DiscoveryUnit,
  UnresolvedDependency,
} from '../../../src/shared/discovery.ts'
import type {
  ExistingTargetFunctionality,
  ScopePlanApproval,
  ScopePlanConflict,
  ScopePlanContent,
  ScopePlanCreation,
  ScopePlanCreationItem,
  ScopePlanEffort,
  ScopePlanExclusion,
  ScopePlanPreview,
  ScopePlanRequest,
  ScopePlanRevision,
  ScopePlanUnit,
} from '../../../src/shared/scope-plan.ts'
import type { ProofTier, Status, TierConformanceOutcome } from '../../../src/shared/vocab.ts'

export type {
  CapabilitySelection,
  Contradiction,
  DiscoveryCapability,
  DiscoveryEvidence,
  DiscoveryRecord,
  DiscoveryTierStatus,
  DiscoveryUnit,
  ExistingTargetFunctionality,
  ScopePlanApproval,
  ScopePlanConflict,
  ScopePlanContent,
  ScopePlanCreation,
  ScopePlanCreationItem,
  ScopePlanEffort,
  ScopePlanExclusion,
  ScopePlanPreview,
  ScopePlanRequest,
  ScopePlanRevision,
  ScopePlanUnit,
  UnresolvedDependency,
}

/**
 * The shapes the console server answers with. They mirror the JSON, and the
 * console imports nothing from the server or core modules: only these types
 * and the vocabulary in src/shared. No response validation sits behind these
 * shapes: the client casts JSON the same way for every resource, criteria
 * and queue included, until a named decision ticket adds validation. This
 * ticket (93) takes no new decision row: D25 governs the status vocabulary
 * named below.
 */

/** The four map tiers a list row can carry, in tier order. */
export type MapTier = 'tier0' | 'tier1' | 'tier2' | 'tier3'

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
  /**
   * The tiers this node sits in, as the map routes compute them server-side.
   * A node can sit in several tiers at once (for example a Tier 2 function
   * that is also an endpoint of a Tier 1 edge), so this is an array, never a
   * guessed single tier. Empty when the node belongs to no tier.
   */
  tiers: MapTier[]
  /**
   * This row's connection counts grouped by direction, relation and the kind
   * at the other end, from one grouped query per page (ticket 122). Absent
   * on older answers; a missing list reads as no recorded connections.
   */
  connectionCounts?: ConnectionCount[]
  /** Port items tracing to this node, with lifecycle status (ticket 122). */
  linkedItems?: LinkedItemRef[]
  /** Discovered features touching this node or its file (ticket 147). */
  features?: FeatureRefView[]
  /** Exact touching-feature total when `features` is capped (ticket 147). */
  featuresTotal?: number
  /** The nearest capability ancestor over contains and triggers hops. */
  ancestorCapability?: { id: string; label: string } | null
  /** Screen, action and file counts plus the ports-to counterpart, on capability rows only. */
  capability?: CapabilityFacts
}

/** One grouped connection count of a list row (ticket 122). */
export interface ConnectionCount {
  direction: 'in' | 'out'
  relation: string
  otherKind: string
  otherTier2Kind?: string | null
  count: number
}

/** A port item linked to a node, with its lifecycle status word. */
export interface LinkedItemRef {
  id: string
  status: string
}

/** One discovered feature touching a node, with its coverage word (ticket 147). */
export interface FeatureRefView {
  id: string
  title: string
  tier: string
  coverage: 'covered' | 'partially-covered' | 'uncovered'
  coveredNodeCount: number
  sourceNodeCount: number
}

/** The coverage words a discovered feature can carry, in words (ticket 147). */
export const FEATURE_COVERAGE_LABELS = {
  covered: 'Covered',
  'partially-covered': 'Partially covered',
  uncovered: 'Uncovered',
} as const satisfies Record<FeatureRefView['coverage'], string>

/** The entry facts of one capability row (ticket 122). */
export interface CapabilityFacts {
  screens: number
  actions: number
  files: number
  counterpart: { id: string; label: string } | null
}

export interface CountOption {
  value: string
  count: number
}

/** One relation edge between two graph nodes, as the canvas map answer carries it. */
export interface MapEdgeRef {
  id: string
  source: string
  target: string
  relation: string
  /** The tier a proposed mapping edge claims (ticket #18); graph edges omit it. */
  tier?: string
  /** The conformance outcome a proposed mapping edge claims (ticket #18). */
  outcome?: string
}

export interface MapPage {
  nodes: GraphNode[]
  /** Edges with both ends in `nodes`, present only when the query asked for them (ticket 5). */
  edges?: MapEdgeRef[]
  /** Pending mapping proposal edges, only when the query asked for them (ticket #18). */
  proposedEdges?: MapEdgeRef[]
  total: number
  offset: number
  limit: number
  kinds: CountOption[]
  repositories: CountOption[]
  /**
   * Whole-build tier counts: the parent tiers tier0 to tier3 beside the
   * tier2:<tier2Kind> breakdown, each counting the distinct nodes in that tier.
   */
  tiers: CountOption[]
  /** Every node in the current build, whatever the filters (ticket 122). */
  graphTotal?: number
  /** File counts by first path segment, for the All files root (ticket 122). */
  folders?: CountOption[]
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
  /**
   * Port items whose sourceNodeIds carry this node (ticket 120), in item
   * id order from the registry read. Empty when no item traces to the node.
   */
  linkedItemIds?: string[]
  /** The linked items with lifecycle status (ticket 122). */
  linkedItems?: LinkedItemRef[]
  /** Discovered features touching this node or its file (ticket 147). */
  features?: FeatureRefView[]
  /** Exact touching-feature total when `features` is capped (ticket 147). */
  featuresTotal?: number
  /** The nearest capability ancestor, or null when this node sits under none. */
  ancestorCapability?: { id: string; label: string } | null
  /** This node's linked item, else its capability ancestor's (ticket 122). */
  contextItem?: LinkedItemRef | null
  /** Every edge touching the node, counted exactly even when groups sample few. */
  edgeCount?: number
  /** Edges grouped by direction, relation, other kind and tier (ticket 122). */
  edgeGroups?: NodeEdgeGroup[]
  edges: NodeEdge[]
}

/** One detail edge group: exact count, sampled edges (ticket 122). */
export interface NodeEdgeGroup {
  direction: 'in' | 'out'
  relation: string
  otherKind: string
  tier: string
  count: number
  edges: NodeEdge[]
}

/** One per-file candidate when a selection spans several files (ticket 146). */
export interface MigrationUnitCandidateView {
  unitKey: string
  file: string
  nodeCount: number
}

/** The select answer (ticket 146): POST /api/items/select. */
export type SelectUnitResult =
  | { kind: 'unit'; itemId: string; unitKey: string; sourceNodeIds: string[] }
  | { kind: 'candidates'; units: MigrationUnitCandidateView[] }

/** The discovered-feature coverage summary on GET /api/items (ticket 147). */
export interface ItemsFeaturesSummary {
  total: number
  covered: number
  partiallyCovered: number
  uncovered: number
}

/** The seed answer (ticket 120): POST /api/items/seed-tier0. */
export interface SeedTier0Result {
  createdIds: string[]
  skipped: Array<{ nodeId: string; reason: 'already-covered' | 'unknown-bucket' }>
  sourceRepo: string
}

export type JobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'partial' | 'cancelled'

export interface JobError {
  code: string
  message: string
  why?: string
  fix?: string
  preserved?: string
}

export type JobSliceState = 'pending' | 'running' | 'succeeded' | 'failed' | 'cached' | 'skipped'

/**
 * One slice of a live swarm run as the jobs routes return it (ticket 204):
 * canonical plan position, scope metadata, state, attempts, timing, error
 * code and reason, and the proposal pointer. No bundle, answer text,
 * environment or credential is carried.
 */
export interface JobSlice {
  key: string
  index: number
  title: string | null
  phase: string
  state: JobSliceState
  itemId: string | null
  module: string | null
  targetFiles: string[]
  attempts: number
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  errorCode: string | null
  reason: string | null
  proposalId: string | null
  originRunId: string | null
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
  /** The runner a swarm job ran under; null for jobs that have none. */
  runner: string | null
  /** The model the run was configured with; null when none was named. */
  model: string | null
  /** The swarm task name, or null for other job kinds and historical rows. */
  task: string | null
  /** The original job a retry resumed, or null when this job is not a retry. */
  parentJobId: string | null
  /** The run id a swarm job wrote its proposals under, or null when none. */
  runId: string | null
  createdAt: string
  startedAt: string | null
  endedAt: string | null
  error: JobError | null
  preserved: string | null
  /** Canonical ordered per-slice state of a swarm run; empty for other kinds. */
  slices: JobSlice[]
  /** Failed slice keys in canonical slice order. */
  failedSlices: string[]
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
  /** The workspace preferred runner from settings; absent on older answers. */
  runner?: string
}

export interface Counts {
  counts: Record<string, number | null>
  itemCounts?: { total: number; done: number; excepted: number; notDone: number }
  /**
   * The overview payload (ticket 103): every dashboard count from the
   * extended counts route, each group labelled with its vocabulary.
   * Lifecycle counts and board column counts are separate groups and
   * never share a slot (D29). `flows` stays null (no count source) and
   * ticket counts stay null before the first sync.
   */
  overview?: OverviewCounts | null
}

export type NeedsYouKind = 'blocked' | 'awaiting-confirmation' | 'advisor-note' | 'criteria-gate'

export interface NeedsYouEntry {
  kind: NeedsYouKind
  itemId: string
  title: string
  detail: string
  noteId?: string
}

export interface OverviewCounts {
  asOf: string
  mapNodes: number | null
  lifecycle: {
    vocabulary: string
    label: string
    total: number
    byStatus: Record<string, number>
    done: number
    exceptedDone: number
  }
  board: {
    vocabulary: string
    label: string
    total: number
    byColumn: Record<string, number>
  }
  queue: {
    vocabulary: string
    label: string
    total: number
    waiting: number
    assigned: number
    ready: number
    notReady: number
  }
  checklist: {
    vocabulary: string
    label: string
    done: number
    total: number
    open: number
  }
  jobs: {
    vocabulary: string
    label: string
    total: number
    active: number
    byState: Record<string, number>
  }
  tickets: {
    vocabulary: string
    label: string
    all: number | null
    open: number | null
    closed: number | null
    merged: number | null
    linked: number | null
    notLinked: number | null
    neverSynced: boolean
    lastSyncAt: string | null
  }
  review: {
    vocabulary: string
    label: string
    pending: number
    incomplete: number
    decided: number
  }
  flows: null
  needsYou: NeedsYouEntry[]
}

/**
 * The scope and burn chart series (ticket #31): replayed server-side from
 * the recorded event log over leaf items. `asOf` is the latest recorded
 * event time. Points are capped server-side; `total` counts points before
 * capping and `truncated` says the cap cut the series.
 */
export interface ScopePointView {
  at: string
  waiting: number
  'in-progress': number
  'being-checked': number
  blocked: number
  done: number
  total: number
}

export interface BurnPointView {
  at: string
  runId: string
  tokens: number
}

export interface OverviewCharts {
  asOf: string | null
  scope: { points: ScopePointView[]; total: number; truncated: boolean }
  burn: { points: BurnPointView[]; total: number; truncated: boolean }
  leafTotal: number
}

/**
 * The lifecycle vocabulary: the eight engine-derived lifecycle statuses,
 * the source vocabulary for every status fact. Only a hand-set status
 * override is ever stored; every other lifecycle status is derived by the
 * status engine. A surface that shows a lifecycle status labels it as such
 * (for example the StatusTag kit component); the Board surface never shows
 * it, and the Items surface may show it only as a labelled secondary.
 */
export const LIFECYCLE_STATUSES = [
  'unassessed',
  'missing',
  'planned',
  'inport',
  'inreview',
  'ported',
  'verified',
  'skipped',
] as const satisfies readonly Status[]

export type LifecycleStatus = (typeof LIFECYCLE_STATUSES)[number]

/**
 * The board column vocabulary: the five derived board columns, a labelled
 * projection of lifecycle status, proof, criteria gate and queue facts.
 * A board column is never stored and never written back, and its naming is
 * kept distinct from the lifecycle vocabulary above: no surface renames a
 * lifecycle status to a column name or the reverse, and no count mixes the
 * two. The Board shows this vocabulary only.
 */
export const BOARD_COLUMN_IDS = [
  'waiting',
  'in-progress',
  'being-checked',
  'blocked',
  'done',
] as const

export type BoardColumnId = (typeof BOARD_COLUMN_IDS)[number]

export const BOARD_COLUMN_LABELS = {
  waiting: 'Waiting',
  'in-progress': 'In progress',
  'being-checked': 'Being checked',
  blocked: 'Blocked',
  done: 'Done',
} as const satisfies Record<BoardColumnId, string>

export interface BoardException {
  tier: ProofTier
  sourceBehaviour: string
  targetDifference: string
  reason: string
  approver?: string
  gateRecord?: GateRecordView
}

export interface LeannessFileMeasure {
  files: number
  lines: number
}

export interface LeannessDiffMeasure {
  added: number
  deleted: number
}

export interface LeannessDuplicateImplementation {
  path: string
  duplicateOf: string
  reason: 'runtime-twin' | 'identical-content'
  lines: number
}

export interface LeannessDuplicateName {
  name: string
  paths: string[]
}

export interface LeannessCompatibilityEntry {
  kind: 'alias' | 'wrapper' | 'duplicated-constructor' | 'unused-placeholder'
  name: string
  file: string
  target?: string
  required: boolean
  declaration?: string
}

export interface LeannessCompatibilitySurface {
  requiredPublicApi: LeannessCompatibilityEntry[]
  unnecessary: LeannessCompatibilityEntry[]
  aliases: LeannessCompatibilityEntry[]
  wrappers: LeannessCompatibilityEntry[]
  duplicatedConstructors: LeannessCompatibilityEntry[]
  unusedPlaceholders: LeannessCompatibilityEntry[]
}

export interface LeannessNormalized {
  version: 1
  snapshot: { baseCommit: string; headCommit: string; treeHash: string }
  finalTree: {
    authoredImplementation: LeannessFileMeasure
    generatedArtifacts: LeannessFileMeasure
    tests: LeannessFileMeasure
    documentation: LeannessFileMeasure
    configuration: LeannessFileMeasure
    duplicateImplementations: LeannessFileMeasure
    other: LeannessFileMeasure
  }
  diffChurn: {
    authoredImplementation: LeannessDiffMeasure
    generatedArtifacts: LeannessDiffMeasure
    tests: LeannessDiffMeasure
    documentation: LeannessDiffMeasure
    configuration: LeannessDiffMeasure
    duplicateImplementations: LeannessDiffMeasure
    other: LeannessDiffMeasure
    total: LeannessDiffMeasure
  }
  productionOverhead: {
    duplicateImplementations: LeannessDuplicateImplementation[]
    duplicateImplementationLines: number
  }
  helpers: {
    singleUse: string[]
    unused: string[]
    duplicateDeclarations: LeannessDuplicateName[]
    duplicateExports: LeannessDuplicateName[]
  }
  compatibilitySurface: LeannessCompatibilitySurface
}

export interface BoardLeanness {
  singleUseHelpers: string[]
  productionLoc: number
  testLoc: number
  normalized?: LeannessNormalized
  breachApprover?: string
  gateRecord?: GateRecordView
}

/** One executed independent acceptance case result (D46). */
export interface IndependentAcceptanceCaseResultView {
  caseId: string
  title?: string
  kind: string
  criterionRefs: Array<{ itemId: string; criterionId: string }>
  command: string[]
  expandedCommand: string[]
  expectedExitCode: number
  exitCode: number
  outcome: 'passed' | 'failed'
  failReasons: string[]
  outputDigest: string
  outputMatchedReference: boolean | null
  reference?: {
    output: string
    provenance: 'inferred-from-specification' | 'observed-from-source'
    deterministic?: boolean
    equivalenceClaim?: 'inferred-from-specification' | 'independently-observed-from-source'
    sourceEvidence?: string
  }
  startedAt: string
  endedAt: string
  durationMs: number
  logPath: string
  logDigest: string
}

/** One criterion coverage record bound into independent acceptance evidence. */
export interface AcceptanceCriterionCoverageView {
  itemId: string
  criterionId: string
  criteriaRevision: number
  caseIds: string[]
  covered: boolean
}

/** Verifier-owned independent acceptance evidence, distinct from implementation tests. */
export interface IndependentAcceptanceView {
  contractVersion: number
  evidenceId: string
  validationOnly?: boolean
  verifier: {
    identityId: string
    identityKind: 'verifier'
    gateRecord?: GateRecordView
  }
  provenance: {
    tool: string
    task: string
    verifyRunId: string
    recordedAt: string
  }
  scope: { items: Array<{ itemId: string; criteriaRevision: number }> }
  criteriaRevision: number
  specification: {
    revision: number
    criteriaRevision: number
    specDigest: string
    sourceEvidenceDigest: string
    referenceProvenance: { inferredFromSpecification: number; observedFromSource: number }
    frozenAt: string
    frozenBy?: GateRecordView
    approvedBy: string
    approvedAt: string
    approvalGateRecord?: GateRecordView
  }
  sourceEvidence: Array<{ pointer: string; path: string; sha256: string; commit?: string }>
  sourceEvidenceDigest: string
  suite: {
    suiteId: string
    version: number
    manifestDigest: string
    manifest: {
      schemaVersion: number
      suiteId: string
      version: number
      title: string
      scope: { items: Array<{ itemId: string; criteriaRevision: number }> }
      cases: Array<{
        id: string
        title?: string
        kind: string
        criterionRefs: Array<{ itemId: string; criterionId: string }>
        command: string[]
        reference?: IndependentAcceptanceCaseResultView['reference']
      }>
      files: Array<{ path: string; sha256: string }>
      authoredBy?: GateRecordView
      createdAt: string
    }
  }
  target: {
    portingRunId: string
    branch: string
    baseCommit: string
    headCommit: string
    treeHash: string
  }
  validationConfig: { digest: string; config: unknown }
  results: {
    outcome: 'passed' | 'failed'
    cases: IndependentAcceptanceCaseResultView[]
    failureReasons: string[]
    startedAt: string
    endedAt: string
  }
  criterionCoverage: AcceptanceCriterionCoverageView[]
  referenceProvenance: Array<{
    origin: 'specification' | 'case'
    id: string
    provenance: 'inferred-from-specification' | 'observed-from-source'
    equivalenceClaim?: 'inferred-from-specification' | 'independently-observed-from-source'
    sourceEvidence?: string
  }>
  sourceEquivalence: 'not-claimed' | 'inferred-from-specification' | 'observed-from-source'
}

/**
 * One board card (and items row): the shared work view row from /api/board.
 * The row carries both vocabularies under distinct names: `status` is the
 * engine-derived lifecycle status (`statusReason` its reason), shown only
 * on surfaces that label the lifecycle vocabulary, while `column` is the
 * derived board column (`columnReason` its reason, null for a skipped
 * item), the only status vocabulary the Board surface shows.
 */
export interface BoardCard {
  itemId: string
  title: string
  area: string
  parity: string
  status: LifecycleStatus
  statusReason: string
  column: BoardColumnId | null
  columnReason: string
  blockers: string[]
  proofBlockers: string[]
  gateBlockers: string[]
  absorptionBlockers?: string[]
  /** Revalidated absorbedBy provenance and criterion traceability, or null when none. */
  absorption?: AbsorptionView | null
  queueBlockers: Array<{ kind: string; message: string; dependencyId?: string }>
  queueState: 'waiting' | 'assigned' | 'not-queued'
  /** True when this queue state came from a validation-only simulation. */
  validationOnly?: boolean
  position: number
  assignee: string | null
  assignedAt: string | null
  hasProof: boolean
  /** Source nodes this item traces to (ticket #14). */
  sourceNodeIds: string[]
  /** Tier positions from mining; empty when the item carries none. */
  tierPointers: Array<{ tier: ProofTier; pointer: string; sourceNodeId?: string }>
  /** Evidence pointers from mining; empty when the item carries none. */
  evidence: string[]
  /** Per-tier conformance from the proof record; empty without proof. */
  tiers: TierConformance[]
  /** Behaviour checks from the proof record; empty without proof. */
  behaviourChecks: BehaviourCheck[]
  /** Verifier-owned independent acceptance, kept distinct from implementation checks. */
  independentAcceptance?: IndependentAcceptanceView | null
  exceptions: BoardException[]
  exceptionCount: number
  unapprovedExceptionCount: number
  leanness: BoardLeanness | null
  ownerConfirmation: {
    by: string
    at: string
    gateRecord?: GateRecordView
  } | null
  tickets: Array<{ number: number; kind: string }>
  /** Who works this item (ticket #16), or null until set. */
  who: 'owner' | 'agent' | null
  parentId: string | null
  decisionRefs: string[]
  /** A stored legacy status override, display only (ticket #16). */
  legacyOverride: { status: string; reason: string; by: string; at: string } | null
  linkProvenances: string[]
  criteriaRevision: number | null
  advisorPendingCount: number
  advisorConvertedCount: number
  advisorWaivedCount: number
  /** The derived migration unit key; null on legacy items (ticket 147). */
  unitKey?: string | null
}

/** The who write answer (ticket #16): the row plus the honest label offer. */
export interface WhoResult {
  card: BoardCard | null
  labelOffer: { label: string; applied: boolean; note: string }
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

/** One previewed pasted entry (ticket #22): title plus its stable id. */
export interface ChecklistPastePreviewEntry {
  id: string
  title: string
}

/** The paste preview (ticket #22): entries plus the checklist revision guard. */
export interface ChecklistPastePreview {
  entries: ChecklistPastePreviewEntry[]
  checklistRevision: string
}

/** One acceptance criterion, as GET and PUT /api/items/:id/criteria carry it. */
export interface CriterionEntry {
  id: string
  tier: ProofTier
  currentBehaviour: string
  expectedBehaviour: string
  evidence: string[]
}

/** What the owner did with one advisor note: converted to a named check, or waived. */
export type AdvisorNoteDisposition =
  | { kind: 'converted'; criterionId: string; by: string; at: string }
  | { kind: 'waived'; by: string; at: string; reason?: string }

/** One advisor note with its disposition when the owner has decided it. */
export interface AdvisorNote {
  id: string
  text: string
  evidence?: string[]
  disposition?: AdvisorNoteDisposition
}

/** Stored attribution metadata for one gate decision (issue 198). */
export interface GateRecordView {
  identityId: string
  identityKind: 'owner' | 'delegated-operator' | 'agent' | 'validation' | 'verifier'
  delegatedAuthority?: string | null
  validationOnly?: boolean
  at: string
  evidenceRevision?: string
  criteriaRevision?: number
  decision: string
  workspaceClassification?: 'production' | 'validation'
  classificationAt?: string
  classificationEvidence?: string
}

/** One absorbing criterion/check/evidence trace on an absorbed criterion (ticket 201). */
export interface AbsorptionCoveredByView {
  criterionId: string
  checkNames: string[]
  evidence: string[]
}

/** One criterion in revalidated absorption provenance. */
export interface AbsorptionCriterionStateView {
  criterionId: string
  status: 'covered' | 'unresolved'
  coveredBy: AbsorptionCoveredByView[]
  blockers: string[]
}

export interface AbsorptionTargetRevisionView {
  portingRunId: string
  branch: string
  baseCommit: string
  headCommit: string
  treeHash: string
}

export interface AbsorptionDispositionView {
  decisionRef: string
  by: string
  at: string
  gateRecord?: GateRecordView
}

/** Revalidated absorbedBy provenance, traceability, disposition and blockers. */
export interface AbsorptionView {
  present: boolean
  absorbingItemId: string | null
  absorbedCriteriaRevision: number | null
  absorbingCriteriaRevision: number | null
  targetRevision: AbsorptionTargetRevisionView | null
  proofDigest: string | null
  recordedBy: string | null
  recordedAt: string | null
  gateRecord?: GateRecordView
  decisionRef: string | null
  criteria: AbsorptionCriterionStateView[]
  coveredCount: number
  unresolvedCount: number
  complete: boolean
  disposed: boolean
  dispositionValid: boolean
  disposition: AbsorptionDispositionView | null
  blockers: string[]
  recordBlockers: string[]
}

/** The absorb request body: explicit absorbedBy mapping and owner decision reference. */
export interface AbsorbItemInput {
  by: string
  absorbingItemId: string
  targetRevision: AbsorptionTargetRevisionView
  proofDigest: string
  criteria: Array<{ criterionId: string; coveredBy: AbsorptionCoveredByView[] }>
  decisionRef: string
  replace?: boolean
}

export interface AbsorptionMutationResult {
  itemId: string
  absorption: AbsorptionView | null
  card: BoardCard | null
}

/** The owner approval of one criteria revision: which revision, by whom, when. */
export interface CriteriaApproval {
  revision: number
  by: string
  at: string
  gateRecord?: GateRecordView
}

/** The acceptance criteria for one item, stored under a revision. */
export interface AcceptanceCriteria {
  revision: number
  entries: CriterionEntry[]
  advisorNotes: AdvisorNote[]
  approval?: CriteriaApproval
}

/** The criteria gate state for one item: the queryable predicate the queue reads. */
export interface CriteriaGateState {
  present: boolean
  revision: number | null
  approved: boolean
  passes: boolean
  blockers: string[]
  /** Ids of advisor notes with no disposition yet. */
  pendingNotes: string[]
}

/**
 * The criteria resource body: every criteria read and write (GET, PUT draft,
 * waive, convert, approve) answers this shape for the stored item.
 * `criteria` is null until a first draft is saved.
 */
export interface CriteriaView {
  itemId: string
  criteria: AcceptanceCriteria | null
  gate: CriteriaGateState
}

/**
 * One behaviour check on a proof record, as the item read route carries it:
 * its outcome word plus the evidence pointer backing the result.
 */
export interface BehaviourCheck {
  kind: string
  name: string
  result: 'passed' | 'failed'
  evidence: string
}

/** One tier's conformance entry on a proof record (Tier 0 to Tier 3). */
export interface TierConformance {
  tier: ProofTier
  /** One of the six D35 outcomes, or a legacy stored `excepted` record. */
  outcome: TierConformanceOutcome
  sourcePointer: string
  targetPointer?: string
  /** Required for genuinely-not-applicable; may explain an extraction gap. */
  rationale?: string
  /** Structured support required for new genuinely-not-applicable claims. */
  inapplicability?: { basis: string; evidence: string[] }
  /** Owner gate approval of a structured genuinely-not-applicable claim. */
  approver?: string
  validationOnly?: boolean
  gateRecord?: GateRecordView
}

/** The full proof record for one item, as GET /api/items/:id carries it. */
export interface ProofRecordView {
  behaviourChecks: BehaviourCheck[]
  tiers: TierConformance[]
  exceptions: BoardException[]
  leanness?: BoardLeanness
  authoritativeValidation?: unknown
  independentAcceptance?: IndependentAcceptanceView
  validationOnly?: boolean
  ownerConfirmation?: { by: string; at: string; gateRecord?: GateRecordView }
}

/**
 * The item read answer (ticket #95, consumed by ticket #96): proof (or its
 * explicit absence), the proof digest the read route solely issues,
 * criteria with revision, the criteria gate, queue state, and both status
 * vocabularies each under their own label. `lifecycle` is derived without
 * synced ticket facts, exactly as the response labels it.
 */
export interface ItemReadView {
  approvalAnnotations?: EventAnnotationView[]
  itemId: string
  item: {
    id: string
    title: string
    area: string
    parity: string
    who?: 'owner' | 'agent'
    unitKey?: string
    parentId?: string
    decisionRefs?: string[]
    statusOverride?: { status: string; reason: string; by: string; at: string }
    sourceNodeIds?: string[]
    tierPointers?: Array<{ tier: ProofTier; pointer: string; sourceNodeId?: string }>
    evidence?: string[]
  }
  proof: ProofRecordView | null
  proofPresent: boolean
  proofDigest: string | null
  absorption?: AbsorptionView | null
  authoritativeValidation?: unknown | null
  independentAcceptance?: IndependentAcceptanceView | null
  criteria: AcceptanceCriteria | null
  criteriaRevision: number | null
  gate: CriteriaGateState
  queue: {
    state: string
    position: number | null
    assignment: QueueAssignment | null
    entry: QueueEntryView | null
    ready: boolean
    blockers: QueueBlocker[]
  }
  board: {
    vocabulary: string
    label: string
    column: BoardColumnId | null
    columnLabel: string | null
    reason: string
    blockers: string[]
    proofBlockers: string[]
    gateBlockers: string[]
    absorptionBlockers?: string[]
    queueBlockers: Array<{ kind: string; message: string; dependencyId?: string }>
  }
  lifecycle: {
    vocabulary: string
    label: string
    derivedWithoutTicketFacts: boolean
    status: LifecycleStatus
    reason: string
  }
}

/**
 * The owner gate bodies (ticket #96): each carries the expected
 * proof digest read from the item route. The digest excludes the owner
 * approval fields, so one read digest stays valid across the approvals.
 */
export interface ApproveExceptionInput {
  by: string
  targetDifference: string
  expectedProofDigest: string
}

export interface ApproveInapplicabilityInput {
  by: string
  tier: ProofTier
  expectedProofDigest: string
}

export interface ApproveLeannessInput {
  by: string
  expectedProofDigest: string
}

export interface ConfirmDoneInput {
  by: string
  expectedProofDigest: string
}

/** The attach body: advisor proposal notes to attach at the expected revision. */
export interface AttachAdvisorNotesInput {
  expectedRevision: number
  notes: Array<{ id: string; text: string; evidence?: string[] }>
}

/** The PUT draft body: a new draft under the expected current revision. */
export interface SaveCriteriaDraftInput {
  expectedRevision: number
  entries: CriterionEntry[]
  advisorNotes?: AdvisorNote[]
}

/** The waive body: the owner waives one advisor note, optionally with a reason. */
export interface WaiveAdvisorNoteInput {
  expectedRevision: number
  by: string
  reason?: string
}

/**
 * The convert body: the note becomes a named check, either an existing
 * criterion by id or a new criterion entry, exactly one of the two.
 */
export interface ConvertAdvisorNoteInput {
  expectedRevision: number
  by: string
  criterionId?: string
  newCriterion?: CriterionEntry
}

/** The approve body: the owner approves the expected current revision. */
export interface ApproveCriteriaInput {
  expectedRevision: number
  by: string
}

/** One behaviour to preserve on a job sheet, copied from one approved criterion. */
export interface JobSheetBehaviour {
  criterionId: string
  tier: ProofTier
  currentBehaviour: string
  expectedBehaviour: string
  evidence: string[]
}

/** One advisor note with its disposition, as the job sheet hands it over. */
export interface JobSheetAdvisorDisposition {
  noteId: string
  text: string
  disposition?: AdvisorNoteDisposition
}

/** The job sheet for one item: the immutable snapshot assignment hands out. */
export interface JobSheet {
  itemId: string
  title: string
  area: string
  revision: number
  generatedAt: string
  criteriaRevision: number
  sourcePointers: string[]
  behaviourToPreserve: JobSheetBehaviour[]
  targetConventions: string[]
  doneMeaning: string[]
  approvedExceptions: BoardException[]
  advisorDispositions: JobSheetAdvisorDisposition[]
}

/** One assignment of a queued job sheet: the agent, when, and where it may work. */
export interface QueueAssignment {
  agentId: string
  assignedAt: string
  targetPath: string
  sourcePath: string
  validationOnly?: boolean
}

/** One reason a queued item is not ready, named by kind so gate and dependency stay distinct. */
export interface QueueBlocker {
  kind: 'criteria-gate' | 'dependency'
  message: string
  /** The blocking dependency item id, for dependency blockers only. */
  dependencyId?: string
}

/** One queue entry as the queue surface shows it: readiness included. */
export interface QueueEntryView {
  itemId: string
  queuedAt: string
  state: 'waiting' | 'assigned'
  jobSheet: JobSheet
  assignment?: QueueAssignment
  validationOnly?: boolean
  ready: boolean
  blockers: QueueBlocker[]
  /** Zero-based position in queue order. */
  position: number
}

/** The whole queue: entries in queue order, the limit, and the live holder count. */
export interface QueueView {
  entries: QueueEntryView[]
  concurrencyLimit: number
  activeAssignments: number
}

/** What assignment (and its preview) hands to an agent: the job sheet, the agent, the target. */
export interface QueueHandOff {
  itemId: string
  jobSheet: JobSheet
  agentId: string
  targetPath: string
  sourcePath: string
  sourceAccess: 'pinned-read-only'
  validationOnly?: boolean
}

/**
 * The preview and assign body: the agent identity is required; the target
 * path (defaulting server-side to the configured target) and the
 * concurrency limit (defaulting server-side) are optional.
 */
export interface AssignQueueInput {
  agentId: string
  targetPath?: string
  concurrencyLimit?: number
}

/** The assign answer: the updated entry view beside the hand-off it recorded. */
export interface QueueAssignResult {
  entry: QueueEntryView
  handOff: QueueHandOff
}

/** The release body: who releases, recorded when given. */
export interface ReleaseQueueInput {
  by?: string
}

/** The dequeue answer. */
export interface QueueRemoval {
  removed: true
  itemId: string
}

/** The job-sheet answer for one queued item. */
export interface QueueJobSheetView {
  itemId: string
  jobSheet: JobSheet
}

/**
 * Proposal review (ticket #97, decision D33): the shapes /api/review
 * answers with. The review resource is thin over core review logic, so
 * these mirror the core queue, decision and completion results. Review
 * takes no criteria action: advisor notes are disposed of only on the
 * proof detail surface through the criteria resource (D32).
 */
export type ProposalKindView =
  | 'ontology'
  | 'feature'
  | 'ports_to'
  | 'tracked_by'
  | 'flow'
  | 'advisor'
  | 'criteria'

/** One proposal as the queue and the single read carry it, content and evidence included. */
export interface ReviewProposalView {
  key: string
  id: string
  runId: string
  kind: ProposalKindView
  title: string
  item: string | null
  sourceEvidence: string[]
  targetEvidence: string[]
  sourceExcerpts: string[]
  targetExcerpts: string[]
  content: unknown
  rationale: string
  note: string | null
  confidence: number | null
  parity: string | null
  decision: string
  decidedAt: string | null
  decidedBy: string | null
  duplicateOf: string | null
  createdAt: string
}

/** A recorded decision whose files were not all written yet, named with what is missing. */
export interface IncompleteDecisionView {
  key: string
  id: string
  decision: string
  missing: string[]
}

/** The queue read: pending proposals in order, remaining by kind, incomplete repairs, and how many are already decided. */
export interface ReviewQueueView {
  items: ReviewProposalView[]
  next: ReviewProposalView | null
  total: number
  remaining: Record<ProposalKindView, number>
  incomplete: IncompleteDecisionView[]
  decidedCount: number
}

/** The decide body: one of the four core decision actions, with a duplicate naming its target. */
export interface DecideProposalInput {
  action: 'accept' | 'reject' | 'duplicate' | 'snooze'
  duplicateOf?: string
  /** Why a proposal is rejected; kept with the rejected proposal (ticket #14). */
  reason?: string
}

/** The decision result the core answers with, event and ontology effects included. */
export interface ReviewDecisionResult {
  key: string
  decision: string
  decidedAt: string
  decidedBy: string
  duplicateOf: string | null
  event: unknown
  ontology: unknown
  /**
   * Discovered features recorded by accepting a mined proposal, never port
   * items; empty otherwise.
   */
  createdFeatureIds?: string[]
  /** Items an accepted mapping recorded conformance on (ticket #18); empty otherwise. */
  conformanceItemIds?: string[]
  /** Flow ids an accepted mapping wrote as confirmed flows (ticket #18). */
  acceptedFlowIds?: string[]
  /**
   * Advisor note ids an accepted advisor proposal attached to the item
   * criteria (ticket 162); empty otherwise and when all were attached.
   */
  advisorNotesAttached?: string[]
  /** Why advisor notes were not attached: 'no-criteria' or 'unknown-item'. */
  advisorNotesSkipped?: string
  /**
   * The item and revision an accepted criteria-draft proposal saved as an
   * unapproved draft (ticket 203); null otherwise. No criteria approval is
   * recorded, no advisor note converted and no porting started.
   */
  criteriaDrafted?: { itemId: string; revision: number } | null
  /** Why a criteria draft was not saved: 'unknown-item' or 'production-criteria'. */
  criteriaSkipped?: string
}

/** The edit body: only the fields the proposal kind allows core to edit. */
export interface EditProposalInput {
  note?: string
  title?: string
  types?: Array<{ name: string; definition: string; evidence?: string[] }>
  relations?: Array<{
    name: string
    definition: string
    from?: string[]
    to?: string[]
    evidence?: string[]
  }>
}

/** The complete result: what the repair wrote, in repair order, with no second event. */
export interface ReviewCompletionResult {
  key: string
  decision: string
  completed: string[]
  ontology: unknown
  /** Discovered features a mined completion recorded; empty otherwise. */
  createdFeatureIds?: string[]
  /** Advisor note ids this completion attached to criteria (ticket 162). */
  advisorNotesAttached?: string[]
  /** Why advisor notes were not attached on completion; see the decision result. */
  advisorNotesSkipped?: string
  /** The item and revision a criteria draft saved on completion (ticket 203). */
  criteriaDrafted?: { itemId: string; revision: number } | null
  /** Why a criteria draft was not saved on completion; see the decision result. */
  criteriaSkipped?: string
}

/**
 * Job history (ticket #99): the shapes GET /api/jobs answers with. The list
 * is newest first and paged exactly like the map list route (limit defaults
 * to 100 and refuses past 500, offset defaults to 0), optionally narrowed to
 * one job state before paging. `total` counts the filtered history, `hasMore`
 * says another page exists, and `states` counts every stored job by state
 * over the whole history, so the screen never hides older jobs silently.
 */
export interface JobsQuery {
  limit?: number
  offset?: number
  state?: JobState
}

/** One paged answer from the jobs list route. */
export interface JobListPage {
  jobs: Job[]
  total: number
  offset: number
  limit: number
  hasMore: boolean
  states: CountOption[]
}

/**
 * The discovered-features destination (ticket 155): one accepted mined
 * entry in full, with its coverage against the port items. Mirrors the
 * tracked record shape plus the coverage split GET /api/features adds.
 */
export interface DiscoveredFeatureView {
  id: string
  signature: string
  tier: string
  title: string
  area: string
  sourceNodeIds: string[]
  evidence: string[]
  confidence: number
  rationale?: string
  proposalKey: string
  acceptedAt: string
  acceptedBy: string
  coverage: 'covered' | 'partially-covered' | 'uncovered'
  coveredNodeIds: string[]
  uncoveredNodeIds: string[]
}

/** One non-destructive annotation on an event record (D38, issue 198). */
export interface EventAnnotationView {
  kind: 'proxy-action' | 'recorded'
  message: string
  derived: boolean
  proxyActors?: string[]
  recordedActor?: string
}

/** One event-log record as the Runs surface reads it (ticket 155). */
export interface EventView {
  kind: string
  subjectId: string
  actor: string
  time: string
  tokensTotal?: number
  identityId?: string
  identityKind?: string
  delegatedAuthority?: string
  evidenceRevision?: string
  validationOnly?: boolean
  criteriaRevision?: number
  decision?: string
  annotations?: EventAnnotationView[]
}

/** The console's active server-bound identity (D38). */
export interface ActingIdentityView {
  id: string
  kind: 'owner' | 'delegated-operator' | 'agent' | 'validation' | 'verifier'
  displayName?: string
  validationOnly: boolean
  canRatify: boolean
}

/** GET/POST /api/session/identity and the session handshake answer. */
export interface SessionView {
  session: {
    authenticated: true
    identity: ActingIdentityView
    workspaceClassification: 'production' | 'validation'
    identities: Array<{
      id: string
      kind: ActingIdentityView['kind']
      displayName?: string
      credentialConfigured?: boolean
    }>
  }
}

/** The newest-first event window GET /api/events answers with. */
export interface EventsPage {
  events: EventView[]
  total: number
}

/**
 * The tickets ledger (ticket 102, decision D24): the shapes /api/tickets
 * answers with, over the workspace sync store. The ledger is read-only:
 * creation stays deferred, so the client offers reads only. `closed`
 * counts closed and merged rows together (a merged pull request is a
 * closed pull request whose state word still says Merged), and counts
 * always describe the whole store, never the filtered rows. Linked
 * items are already-stored linkage: marker items from the synced body
 * and port items whose tickets claim the number.
 */
export type TicketTab = 'all' | 'open' | 'closed' | 'not-linked'

export interface TicketLedgerRow {
  number: number
  kind: 'issue' | 'pr'
  title: string
  state: 'open' | 'closed' | 'merged'
  stateReason?: string
  labels: string[]
  url: string
  createdAt: string
  updatedAt: string
  closedAt?: string
  mergedAt?: string
  fetchedAt: string
  linkedItems: string[]
  markerItemIds: string[]
  portItemIds: string[]
}

export interface TicketSyncView {
  repository: string
  lastSyncAt: string
  ageMs: number
  watermark: string | null
}

export type TicketKindFilter = 'all' | 'issue' | 'pr'

export interface TicketsFacets {
  labels: Array<{ label: string; count: number }>
  kinds: Array<{ kind: 'issue' | 'pr'; count: number }>
}

export interface TicketsLedgerView {
  tickets: TicketLedgerRow[]
  counts: {
    all: number
    open: number
    closed: number
    merged: number
    linked: number
    notLinked: number
  }
  /** Whole-store label and kind counts (ticket #15), beside every filter choice. */
  facets?: TicketsFacets
  sync: TicketSyncView | null
  neverSynced: boolean
  order: string
}

export interface TicketDetailView {
  ticket: TicketLedgerRow & { body: string }
  sync: TicketSyncView | null
}

/**
 * The link dry run (ticket #27): what writing the port-atlas marker into
 * this ticket would do, preview only. Applying stays deferred, so nothing
 * here is ever executed from the console.
 */
export interface TicketLinkPreviewView {
  mode: 'preview'
  action: 'link'
  itemId: string
  ticketNumber: number
  ticketTitle: string
  repository: string
  marker: string
  alreadyMarked: boolean
  ready: boolean
  gateBlockers: string[]
  criteriaRevision: number | null
  bodyAfter: string
  wouldRunGhArgv: string[]
  linked: number
}

/** A terminal job state: no further change will come. */
export function isTerminal(state: JobState): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'partial' || state === 'cancelled'
}

/** One stored discovery record summary listed beside the latest (ticket 212). */
export interface DiscoveryRecordSummary {
  runId: string
  method: 'structural' | 'hybrid'
  sourceRepo: string
  sourceCommit: string
  inputDigest: string
  generatedAt: string
  tierOutcomes: DiscoveryTierStatus[]
  capabilityCount: number
  validationOnly?: boolean
}

/** GET /api/discovery: the latest record plus every stored summary (ticket 212). */
export interface DiscoveryView {
  latest: DiscoveryRecord | null
  records: DiscoveryRecordSummary[]
}

/** Amendment body for preview and amend (ticket 213). */
export interface ScopePlanDraftInput {
  planId?: string
  capabilityId?: string | null
  unitIds?: string[]
  files?: string[]
  includeUnitIds?: string[]
  exclusions?: Array<{ unitId: string; reason: string }>
  order?: string[] | null
  estimatePoints?: number | null
  estimateNote?: string | null
  title?: string | null
  notes?: string | null
  nonMaterial?: boolean
  summary?: string
  by?: string
}

/** Approval / creation body for one stored revision. */
export interface ScopePlanActionInput {
  revision?: number
  by?: string
}

/** The stored-status blockers for one scope plan (ticket 213). */
export interface ScopePlanStatusView {
  approvalState: 'none' | 'stale' | 'valid'
  approvedRevision: number | null
  created: boolean
  createdItemIds: string[]
  blockers: string[]
}

/** One plan's immutable revision history with approvals and creations. */
export interface ScopePlanDetailView {
  planId: string
  revisions: ScopePlanRevision[]
  approvals: ScopePlanApproval[]
  creations: ScopePlanCreation[]
  latest: ScopePlanRevision | null
  status: ScopePlanStatusView
}

/** Current-state re-derivation result for material-change blockers. */
export interface ScopePlanDriftView {
  blocker: string | null
  code: string | null
  materialFingerprint: string | null
}

export interface ScopePlanPreviewResult {
  preview: ScopePlanPreview
  blockers: string[]
}

export interface ScopePlanMutationResult {
  revision?: ScopePlanRevision
  approval?: ScopePlanApproval
  creation?: ScopePlanCreation
  plan: ScopePlanDetailView
  drift: ScopePlanDriftView
}

export interface ScopePlanSummaryView {
  planId: string
  latestRevision: number | null
  title: string | null
  approvalState: 'none' | 'stale' | 'valid'
  approvedRevision: number | null
  created: boolean
  createdItemIds: string[]
  blockers: string[]
  latest: ScopePlanRevision | null
  drift: ScopePlanDriftView
  /** True when this plan's stored records failed integrity verification. */
  tampered?: boolean
  error?: { code: string; message: string; why?: string; fix?: string; preserved?: string }
}
