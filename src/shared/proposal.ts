import { z } from 'zod'
import {
  criterionEntrySchema,
  gateRecordSchema,
  mappingEvidenceRecordSchema,
  paritySchema,
} from './contracts.ts'
import { itemIdSchema, nodeIdSchema } from './ids.ts'
import {
  inapplicabilitySupportIssue,
  outcomeNeedsTargetPointer,
  PROOF_TIERS,
  proofTierSchema,
  tierConformanceOutcomeSchema,
  tierInapplicabilitySchema,
} from './vocab.ts'

/**
 * The kinds of proposal a run can produce, in the order Review counts them.
 * The ontology is approved once; every other kind is decided per proposal.
 */
export const PROPOSAL_KINDS = [
  'ontology',
  'feature',
  'ports_to',
  'tracked_by',
  'flow',
  'advisor',
  'criteria',
] as const
export const proposalKindSchema = z.enum(PROPOSAL_KINDS)
export type ProposalKind = z.infer<typeof proposalKindSchema>

/** What the owner decided. A proposal stays pending until Review records one. */
export const PROPOSAL_DECISIONS = [
  'pending',
  'accepted',
  'rejected',
  'duplicate',
  'snoozed',
] as const
export const proposalDecisionSchema = z.enum(PROPOSAL_DECISIONS)
export type ProposalDecision = z.infer<typeof proposalDecisionSchema>

/** A decision that ends a proposal; it never returns to the queue. */
export type RecordedDecisionKind = Exclude<ProposalDecision, 'pending'>

export const DECISION_EVENT_KINDS: Record<RecordedDecisionKind, string> = {
  accepted: 'review.accepted',
  rejected: 'review.rejected',
  duplicate: 'review.duplicate',
  snoozed: 'review.snoozed',
}

/** An edit of a proposal before it is decided. */
export const EDIT_EVENT_KIND = 'review.edited'

/** A decided proposal never returns to the queue. */
export function isDecided(decision: ProposalDecision): boolean {
  return decision !== 'pending'
}

/** A proposal's stable key across runs: `<run id>/<P-nnn>`. */
export function proposalKey(runId: string, id: string): string {
  return `${runId}/${id}`
}

/** Split a key back into its run and proposal id, or null when it is malformed. */
export function parseProposalKey(key: string): { runId: string; id: string } | null {
  const slash = key.lastIndexOf('/')
  if (slash <= 0 || slash === key.length - 1) return null
  return { runId: key.slice(0, slash), id: key.slice(slash + 1) }
}

/** A type the swarm proposes for the ontology: a kind with its definition. */
export const ontologyTermSchema = z.strictObject({
  name: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_]*$/, 'Type names are identifiers such as Screen or IpcChannel'),
  definition: z.string().min(1),
  /** Where in the slice the proposal saw it (relative paths or node ids). */
  evidence: z.array(z.string().min(1)).optional(),
})
export type OntologyTerm = z.infer<typeof ontologyTermSchema>

/** A relation the swarm proposes: a snake_case name with its definition and ends. */
export const ontologyRelationSchema = z.strictObject({
  name: z
    .string()
    .regex(/^[a-z][a-z0-9_]*$/, 'Relation names are snake_case such as renders or ports_to'),
  definition: z.string().min(1),
  from: z.array(z.string().min(1)).optional(),
  to: z.array(z.string().min(1)).optional(),
  evidence: z.array(z.string().min(1)).optional(),
})
export type OntologyRelation = z.infer<typeof ontologyRelationSchema>

/** One name dropped by the merge, and the first spelling that was kept. */
export const mergeNoteSchema = z.strictObject({
  kind: z.enum(['type', 'relation']),
  kept: z.string().min(1),
  dropped: z.string().min(1),
})
export type MergeNote = z.infer<typeof mergeNoteSchema>

/** Fields every proposal carries, whatever its kind. */
const proposalBaseFields = {
  schemaVersion: z.literal(1),
  id: z.string().regex(/^P-\d{3}$/),
  runId: z.string().min(1),
  /** The item this proposal is about, when it has one. */
  item: z.string().min(1).optional(),
  /** A display title; an ontology proposal falls back to its slice key. */
  title: z.string().min(1).optional(),
  /** Slice key, node ids and export-relative paths: never a repository path. */
  sourceEvidence: z.array(z.string().min(1)),
  targetEvidence: z.array(z.string().min(1)).optional(),
  parity: paritySchema.optional(),
  confidence: z.number().min(0).max(1).optional(),
  rationale: z.string(),
  /** The source side: quoted excerpts from the slice. */
  quotedExcerpts: z.array(z.string()),
  /** The target side, when a kind has one. */
  targetQuotedExcerpts: z.array(z.string()).optional(),
  /** The owner's free-text note, edited in Review. */
  note: z.string().optional(),
  /** Set once the owner accepts: the proposal's fact is confirmed. */
  provenance: z.enum(['proposed', 'confirmed']).optional(),
  decision: proposalDecisionSchema,
  decidedAt: z.iso.datetime({ offset: true }).optional(),
  decidedBy: z.string().min(1).optional(),
  /** Truthful attribution of the recorded decision (D38); absent on legacy records. */
  gateRecord: gateRecordSchema.optional(),
  /** True when a validation-classified workspace simulation generated this proposal. */
  validationOnly: z.boolean().optional(),
  /** For a duplicate decision: the key of the proposal this one duplicates. */
  duplicateOf: z.string().min(1).optional(),
  createdAt: z.iso.datetime({ offset: true }),
}

/**
 * The ontology proposal written by the swarm: the spec's Proposal with kind
 * `ontology`, the proposed terms and the slice they came from.
 */
export const ontologyProposalSchema = z.strictObject({
  ...proposalBaseFields,
  kind: z.literal('ontology'),
  /** The slice key this answer came from. */
  slice: z.string().min(1),
  types: z.array(ontologyTermSchema),
  relations: z.array(ontologyRelationSchema),
  /** What the merge dropped, when names collided case-insensitively. */
  merged: z.array(mergeNoteSchema),
})
export type OntologyProposal = z.infer<typeof ontologyProposalSchema>

/** One risk note in an advisor proposal, before the owner disposes of it. */
export const advisorProposalNoteSchema = z.strictObject({
  id: z.string().min(1),
  text: z.string().min(1),
  evidence: z.array(z.string().min(1)).optional(),
})
export type AdvisorProposalNote = z.infer<typeof advisorProposalNoteSchema>

/**
 * The advisor proposal written by the advisor pass: risk notes only, for the
 * one item and module named in the job. It edits nothing; each note later
 * becomes a named check in the item criteria or is waived by the owner.
 */
export const advisorProposalSchema = z.strictObject({
  ...proposalBaseFields,
  kind: z.literal('advisor'),
  /** The item this advice is about (a port item id such as F-012). */
  item: z.string().min(1),
  /** The one module the advisor was allowed to read. */
  module: z.string().min(1),
  /** The slice key this answer came from. */
  slice: z.string().min(1),
  /** Which pass produced these notes: pre-port source risks (the default
   * when absent on older proposals) or post-port gaps against criteria. */
  mode: z.enum(['pre-port', 'post-port']).optional(),
  notes: z.array(advisorProposalNoteSchema),
})
export type AdvisorProposal = z.infer<typeof advisorProposalSchema>

/**
 * The criteria-draft proposal written by the criteria-draft pass (ticket
 * #203): source-derived acceptance criteria entries for one item. Each entry
 * validates through the shared criteria contract (`criterionEntrySchema`), and
 * accepting the proposal in Review saves them as an unapproved draft revision
 * only: it approves no criteria, converts no advisor notes and starts no
 * porting, so criteria approval remains the owner gate.
 */
export const criteriaProposalSchema = z.strictObject({
  ...proposalBaseFields,
  kind: z.literal('criteria'),
  /** The item these criteria are drafted for (a port item id such as F-012). */
  item: itemIdSchema,
  /** The slice key this answer came from. */
  slice: z.string().min(1),
  entries: z.array(criterionEntrySchema).min(1),
})
export type CriteriaProposal = z.infer<typeof criteriaProposalSchema>

/**
 * One mined entry (ticket #14): a Tier 0 capability, Tier 1 component,
 * Tier 2 code-connection, or Tier 3 data-point read from one pinned source
 * slice. `evidence` pointers are a file and line or a document section.
 * `confidence` is triage colour only: it confers no acceptance and no Done.
 * `sourceNodeIds` name the source graph nodes the entry was read from; on
 * acceptance they are recorded on a discovered feature (ticket #146), and
 * several accepted features may name the same node.
 */
export const minedEntrySchema = z.strictObject({
  tier: proofTierSchema,
  title: z.string().min(1),
  /** The business area or module area the entry belongs to. */
  area: z.string().min(1),
  sourceNodeIds: z.array(nodeIdSchema).min(1),
  evidence: z.array(z.string().min(1)).min(1),
  confidence: z.number().min(0).max(1),
  rationale: z.string().optional(),
})
export type MinedEntry = z.infer<typeof minedEntrySchema>

/** The `content` of a mined feature proposal: its entries plus a rationale. */
export const minedContentSchema = z.strictObject({
  entries: z.array(minedEntrySchema).min(1),
  rationale: z.string().optional(),
})
export type MinedContent = z.infer<typeof minedContentSchema>

/**
 * A mined entry's stable signature across runs: its tier, its title and its
 * sorted source nodes. A later mining run never re-proposes an entry whose
 * signature a rejected proposal already carries.
 */
export function minedEntrySignature(entry: MinedEntry): string {
  const nodes = [...new Set(entry.sourceNodeIds)].sort().join(',')
  return `${entry.tier}|${entry.title.trim().toLowerCase()}|${nodes}`
}

/**
 * One discovered feature (ticket #146): a mined entry the owner accepted in
 * Review, kept losslessly in `registry/features.json`. Acceptance records
 * the feature and creates no port item: executable migration units are
 * derived later, deterministically, from an owner selection. `signature` is
 * the mined entry signature at acceptance, the only dedupe key: overlapping
 * features are always preserved. `sourceNodeIds` are unique-ified in entry
 * order. `proposalKey` names the proposal whose acceptance recorded it.
 */
export const discoveredFeatureSchema = z.strictObject({
  id: z.string().regex(/^DF-\d{3,}$/, 'Discovered feature ids look like DF-001'),
  signature: z.string().min(1),
  tier: proofTierSchema,
  title: z.string().min(1),
  area: z.string().min(1),
  sourceNodeIds: z.array(nodeIdSchema).min(1),
  evidence: z.array(z.string().min(1)).min(1),
  confidence: z.number().min(0).max(1),
  rationale: z.string().optional(),
  proposalKey: z.string().min(1),
  acceptedAt: z.iso.datetime({ offset: true }),
  acceptedBy: z.string().min(1),
  /** True when a validation identity accepted this feature in simulation. */
  validationOnly: z.boolean().optional(),
  gateRecord: gateRecordSchema.optional(),
})
export type DiscoveredFeature = z.infer<typeof discoveredFeatureSchema>

/**
 * The tracked discovered-features record (`registry/features.json`, ticket
 * #146): every accepted mined entry, with ids and signatures unique, so a
 * corrupt file is refused by name instead of silently dropping features.
 */
export const featuresRecordSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    entries: z.array(discoveredFeatureSchema),
  })
  .superRefine((record, ctx) => {
    const ids = new Set<string>()
    const signatures = new Set<string>()
    record.entries.forEach((entry, index) => {
      if (ids.has(entry.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate discovered feature id ${entry.id}`,
          path: ['entries', index, 'id'],
        })
      }
      ids.add(entry.id)
      if (signatures.has(entry.signature)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate discovered feature signature ${entry.signature}`,
          path: ['entries', index, 'signature'],
        })
      }
      signatures.add(entry.signature)
    })
  })
export type FeaturesRecord = z.infer<typeof featuresRecordSchema>

const mappingConformanceEntryFields = {
  tier: proofTierSchema,
  outcome: tierConformanceOutcomeSchema,
  sourcePointer: z.string().min(1),
  targetPointer: z.string().min(1).optional(),
  rationale: z.string().min(1).optional(),
  /** Structured structural support required for new genuinely-not-applicable claims (ticket #211). */
  inapplicability: tierInapplicabilitySchema.optional(),
  evidence: z.array(z.string().min(1)).min(1),
}

function checkMappingEntryPointers(
  entry: { outcome: string; targetPointer?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  if (
    outcomeNeedsTargetPointer(entry.outcome as Parameters<typeof outcomeNeedsTargetPointer>[0]) &&
    entry.targetPointer === undefined
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'A matched, mismatched or excepted entry needs a target pointer',
      path: ['targetPointer'],
    })
  }
}

/**
 * One stored per-tier conformance entry (ticket #18, decision D35). The read
 * schema stays tolerant of historical genuinely-not-applicable records,
 * including free-form rationales and missing structured support: they remain
 * readable and unchanged, while status blocks unsupported claims and new
 * answers use `mappingAnswerConformanceEntrySchema` (ticket #211).
 */
export const mappingConformanceEntrySchema = z
  .strictObject(mappingConformanceEntryFields)
  .superRefine((entry, ctx) => {
    checkMappingEntryPointers(entry, ctx)
  })
export type MappingConformanceEntry = z.infer<typeof mappingConformanceEntrySchema>

/**
 * The strict entry shape required of every new mapping answer: a
 * genuinely-not-applicable entry needs a tier-matching basis code, grounded
 * concrete evidence, and either no rationale or exactly the canonical product
 * string for that basis. Free text never satisfies support. The mapping
 * builder grounds all evidence pointers in the slice and the owner approves
 * the tier later on the proof record (no approver rides here).
 */
export const mappingAnswerConformanceEntrySchema = z
  .strictObject(mappingConformanceEntryFields)
  .superRefine((entry, ctx) => {
    checkMappingEntryPointers(entry, ctx)
    if (entry.outcome !== 'genuinely-not-applicable') return
    const issue = inapplicabilitySupportIssue(entry)
    if (issue !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: `A genuinely-not-applicable entry needs structured support: ${issue}`,
        path: ['inapplicability'],
      })
    }
  })
export type MappingAnswerConformanceEntry = z.infer<typeof mappingAnswerConformanceEntrySchema>

/**
 * One deliberate difference the swarm proposes (ticket #18): the source
 * behaviour, the target difference, and the reason. It carries no approver:
 * accepting the proposal records an unapproved exception, and the owner
 * approves (or not) on the item proof detail.
 */
export const mappingExceptionSchema = z.strictObject({
  tier: proofTierSchema,
  sourceBehaviour: z.string().min(1),
  targetDifference: z.string().min(1),
  reason: z.string().min(1),
})
export type MappingException = z.infer<typeof mappingExceptionSchema>

/** A tracked_by hint (ticket #18): an existing issue this item may track to. */
export const mappingTrackedBySchema = z.strictObject({
  number: z.number().int().positive(),
  kind: z.enum(['issue', 'pr']),
  rationale: z.string().optional(),
})
export type MappingTrackedBy = z.infer<typeof mappingTrackedBySchema>

/** Where one proposed flow step was read in the source behaviour documents. */
export const mappingFlowEvidenceSchema = z
  .strictObject({
    repository: z.string().min(1),
    path: z.string().min(1),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
  })
  .superRefine((evidence, ctx) => {
    if (evidence.endLine < evidence.startLine) {
      ctx.addIssue({
        code: 'custom',
        message: 'An evidence range ends at or after its start',
        path: ['endLine'],
      })
    }
    const haystack = `${evidence.repository} ${evidence.path}`.toLowerCase().replace(/[\s_]+/g, '-')
    if (haystack.includes('north-star')) {
      ctx.addIssue({
        code: 'custom',
        message:
          'Usage flows document source behaviour only: target future-goals documents are neither sources nor evidence',
        path: ['path'],
      })
    }
  })
export type MappingFlowEvidence = z.infer<typeof mappingFlowEvidenceSchema>

/** One step of a proposed usage flow, in step order. */
export const mappingFlowStepSchema = z.strictObject({
  index: z.number().int().positive(),
  text: z.string().min(1),
  evidence: mappingFlowEvidenceSchema,
})
export type MappingFlowStep = z.infer<typeof mappingFlowStepSchema>

/**
 * One proposed usage flow as a step tree (ticket #18). `key` is the flow's
 * slug under its source repository (`<repository>:Flow/<key>` once accepted);
 * the steps document source behaviour only.
 */
export const mappingFlowSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Flow keys are slugs such as sign-in'),
  name: z.string().min(1),
  steps: z.array(mappingFlowStepSchema).min(1),
})
export type MappingFlow = z.infer<typeof mappingFlowSchema>

interface MappingContentFields {
  itemId: string
  conformance: readonly MappingConformanceEntry[]
  exceptions?: readonly MappingException[] | undefined
}

/**
 * Shared checks for stored and new mapping content: duplicate-tier refusal
 * and the exception each excepted tier claims. Completeness across all four
 * tiers is enforced only by the new-answer schema below: stored records
 * written before completeness was enforced (F-004 shape) stay readable.
 */
function checkMappingContent(content: MappingContentFields, ctx: z.RefinementCtx): void {
  const seen = new Set<string>()
  content.conformance.forEach((entry, index) => {
    if (seen.has(entry.tier)) {
      ctx.addIssue({
        code: 'custom',
        message: `Duplicate ${entry.tier} conformance entry`,
        path: ['conformance', index, 'tier'],
      })
    }
    seen.add(entry.tier)
  })
  const exceptedTiers = new Set(
    content.conformance.filter((entry) => entry.outcome === 'excepted').map((entry) => entry.tier),
  )
  for (const tier of exceptedTiers) {
    const named = (content.exceptions ?? []).some((exception) => exception.tier === tier)
    if (!named) {
      ctx.addIssue({
        code: 'custom',
        message: `The excepted ${tier} entry needs an exception naming its source behaviour, target difference and reason`,
        path: ['exceptions'],
      })
    }
  }
}

const mappingContentFields = {
  itemId: itemIdSchema,
  exceptions: z.array(mappingExceptionSchema).optional(),
  trackedBy: z.array(mappingTrackedBySchema).optional(),
  flows: z.array(mappingFlowSchema).optional(),
  rationale: z.string().optional(),
  /**
   * Grounded evidence records attached by the mapping builder after it
   * validates every conformance and inapplicability evidence pointer against
   * the slice; acceptance persists these and approval re-checks them.
   */
  evidenceGrounding: z.array(mappingEvidenceRecordSchema).optional(),
}

/**
 * The stored `content` of a cross-mapping proposal (ticket #18): per-tier
 * conformance for exactly one port item, the exceptions its excepted tiers
 * claim, tracked_by hints, and proposed usage flows. This read shape stays
 * tolerant of historical incomplete conformance (records accepted before
 * issue #189, such as F-004 with tier2 absent) and of legacy `excepted`
 * outcomes from Migration 1/2; those stored records stay readable and are
 * never reclassified. New answers and proposals are validated by
 * `mappingCompleteContentSchema` instead.
 */
export const mappingContentSchema = z
  .strictObject({
    ...mappingContentFields,
    conformance: z.array(mappingConformanceEntrySchema).min(1),
  })
  .superRefine(checkMappingContent)
export type MappingContent = z.infer<typeof mappingContentSchema>

/**
 * The complete content shape required of every new mapping answer and
 * proposal: all four tiers tier0, tier1, tier2 and tier3, each exactly once,
 * with valid outcomes and evidence. Missing tiers are refused, never padded
 * or fabricated, so the answer parser's one-retry path handles them as
 * schema failures. Stored historical content uses `mappingContentSchema`.
 */
export const mappingCompleteContentSchema = z
  .strictObject({
    ...mappingContentFields,
    conformance: z.array(mappingAnswerConformanceEntrySchema).length(PROOF_TIERS.length),
  })
  .superRefine(checkMappingContent)
  .superRefine((content, ctx) => {
    for (const tier of PROOF_TIERS) {
      if (!content.conformance.some((entry) => entry.tier === tier)) {
        ctx.addIssue({
          code: 'custom',
          message: `Missing ${tier} conformance entry: every tier (tier0, tier1, tier2, tier3) appears exactly once`,
          path: ['conformance'],
        })
      }
    }
  })
export type MappingCompleteContent = z.infer<typeof mappingCompleteContentSchema>

/** One conformance entry's stable signature across runs. */
export function mappingConformanceSignature(
  itemId: string,
  entry: MappingConformanceEntry,
): string {
  return `conformance|${itemId}|${entry.tier}|${entry.outcome}|${entry.sourcePointer}|${entry.targetPointer ?? ''}`
}

/** One tracked_by hint's stable signature across runs. */
export function mappingTrackedBySignature(itemId: string, hint: MappingTrackedBy): string {
  return `tracked_by|${itemId}|${hint.kind}|${hint.number}`
}

/** One proposed flow's stable signature across runs: its key and step texts. */
export function mappingFlowSignature(itemId: string, flow: MappingFlow): string {
  const steps = [...flow.steps]
    .sort((a, b) => a.index - b.index)
    .map((step) => `${step.index}:${step.text.trim().toLowerCase()}`)
    .join(',')
  return `flow|${itemId}|${flow.id}|${steps}`
}

/** The other proposal kinds: their content is opaque to the review queue. */
export const OTHER_PROPOSAL_KINDS = ['feature', 'ports_to', 'tracked_by', 'flow'] as const

export const genericProposalSchema = z.strictObject({
  ...proposalBaseFields,
  kind: z.enum(OTHER_PROPOSAL_KINDS),
  title: z.string().min(1),
  targetEvidence: z.array(z.string().min(1)),
  /** The proposed content, in the kind's own shape. */
  content: z.json(),
})
export type GenericProposal = z.infer<typeof genericProposalSchema>

/** Any proposal in the cache, whatever produced it. */
export const proposalRecordSchema = z.discriminatedUnion('kind', [
  ontologyProposalSchema,
  advisorProposalSchema,
  criteriaProposalSchema,
  genericProposalSchema,
])
export type ProposalRecord = z.infer<typeof proposalRecordSchema>
