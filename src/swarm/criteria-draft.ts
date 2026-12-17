import { z } from 'zod'
import {
  acceptanceCriteriaSchema,
  criterionEntrySchema,
  type JobSheet,
  type TierPointer,
} from '../shared/contracts.ts'
import { parseNodeId } from '../shared/ids.ts'
import { type CriteriaProposal, criteriaProposalSchema } from '../shared/proposal.ts'
import { proofTierSchema } from '../shared/vocab.ts'
import { MAX_QUOTE_CHARS, type OntologyPair } from './ontology.ts'
import type { PlannedSlice } from './planning.ts'

export { type CriteriaProposal, criteriaProposalSchema }

/**
 * What the criteria-draft pass is scoped to: one port item, its job sheet and
 * its tier pointers. The slice carries the job sheet and tier map context, and
 * the instruction names the item so the agent drafts criteria for that item
 * only.
 */
export interface CriteriaDraftScope {
  itemId: string
  title?: string | undefined
  /** The configured source repository token that owns the slice provenance. */
  sourceRepository?: string | undefined
  modules?: readonly string[] | undefined
  jobSheet?: JobSheet | undefined
  tierPointers?: readonly TierPointer[] | undefined
}

/** One entry a criteria-draft answer proposes, before ids are assigned. */
export const criteriaDraftEntrySchema = z.strictObject({
  id: z.string().min(1).optional(),
  tier: proofTierSchema,
  currentBehaviour: z.string().min(1),
  expectedBehaviour: z.string().min(1),
  evidence: z.array(z.string().min(1)).min(1),
})
export type CriteriaDraftEntry = z.infer<typeof criteriaDraftEntrySchema>

/**
 * What one criteria-draft slice must answer: source-derived acceptance
 * criteria entries (current behaviour beside expected behaviour per tier,
 * with grounded evidence pointers) plus an optional rationale.
 */
export const criteriaDraftAnswerSchema = z
  .strictObject({
    entries: z.array(criteriaDraftEntrySchema).min(1),
    rationale: z.string().optional(),
  })
  .superRefine((answer, ctx) => {
    const seen = new Set<string>()
    answer.entries.forEach((entry, index) => {
      if (entry.id === undefined) return
      if (seen.has(entry.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate criterion id ${entry.id}`,
          path: ['entries', index, 'id'],
        })
      }
      seen.add(entry.id)
    })
  })
export type CriteriaDraftAnswer = z.infer<typeof criteriaDraftAnswerSchema>

/** The JSON schema of the expected criteria-draft answer, sent inside its bundle. */
export function criteriaDraftAnswerJsonSchema(): unknown {
  return z.toJSONSchema(criteriaDraftAnswerSchema)
}

/** The instruction one criteria-draft slice receives, naming the item and pair. */
export function criteriaDraftInstruction(
  scope: CriteriaDraftScope = { itemId: '' },
  pair: OntologyPair = {},
): string {
  const source = pair.sourceName ?? 'the source repository'
  const target = pair.targetName ?? 'the target repository'
  const sourceToken = pair.sourceName ?? '<repository>'
  const item = scope.itemId === '' ? 'the port item named in this bundle' : scope.itemId
  return [
    `You are drafting source-derived acceptance criteria for Port Atlas item ${item},`,
    `a tool that tracks the port of ${source} to ${target}.`,
    'Read only the pinned source slice of the source repository in this bundle: its',
    'source files and excerpts, nodeIndex, jobSheet and tierPointers.',
    'Edit nothing, run no code, and propose no porting work.',
    'Propose at least one acceptance criterion for this item. Each entry has a tier',
    '(tier0, tier1, tier2 or tier3), currentBehaviour (what the old source does',
    'today, read from this slice), expectedBehaviour (the same observable behaviour',
    'the new target must have), and at least one evidence pointer copied from this',
    'bundle. Evidence pointers are a file path from the content section (optionally',
    'with :line or :start-line-end-line) or an exact node id copied verbatim from',
    'the nodeIndex section, for example',
    `${sourceToken}:File/<path in this bundle> or ${sourceToken}:Symbol/<symbol name>.`,
    'Never invent a node id, never use a target future-goals document as a source or',
    'as evidence, and never cite a file or node that is not in this bundle: criteria',
    'describe source behaviour only, and ungrounded evidence is refused. Do not',
    'claim a tier the bundle tierAvailability source list does not contain.',
    'These are draft criteria only: accepting the proposal in Review saves an',
    'unapproved draft revision for the owner, who still approves the criteria gate.',
    'Answer with one JSON object that matches the output schema, and nothing else:',
    'no prose, no code fences.',
  ].join(' ')
}

export interface CriteriaDraftTaskDefinition {
  instruction: string
  outputSchema: unknown
  vocabulary: { kinds: string[]; relations: string[] }
}

/**
 * Everything that defines the criteria-draft task apart from the slice: the
 * instruction naming the item and configured pair, and the answer schema. No
 * floor vocabulary is used (the task proposes criteria, not ontology terms).
 */
export function criteriaDraftTaskDefinition(
  scope: CriteriaDraftScope = { itemId: '' },
  pair: OntologyPair = {},
): CriteriaDraftTaskDefinition {
  return {
    instruction: criteriaDraftInstruction(scope, pair),
    outputSchema: criteriaDraftAnswerJsonSchema(),
    vocabulary: { kinds: [], relations: [] },
  }
}

/** The scope one planned slice carries: its item, job sheet and tier pointers. */
export function criteriaDraftScopeOfSlice(slice: PlannedSlice): CriteriaDraftScope {
  if (slice.criteriaDraft !== undefined) return slice.criteriaDraft
  return { itemId: '', title: slice.title, modules: [] }
}

export interface BuildCriteriaDraftProposalInput {
  id: string
  runId: string
  slice: PlannedSlice
  answer: CriteriaDraftAnswer
  /** Item id when the slice carries no criteriaDraft context (tests). */
  itemId?: string | undefined
  createdAt: string
}

export interface BuiltCriteriaDraftProposal {
  proposal: CriteriaProposal | null
  /** Refusal detail when the answer is invalid or cites ungrounded evidence. */
  answerRefusal?: { issues: string[] }
}

/** The file path a pointer refers to, or null when its shape or repo is wrong. */
function filePathCandidate(pointer: string, sourceRepository: string): string | null {
  let value = pointer.trim()
  if (value === '') return null
  value = value.replace(/:\d+(?:-\d+)?$/, '')
  const hash = value.indexOf('#')
  if (hash > 0) value = value.slice(0, hash)
  const colon = value.indexOf(':')
  if (colon !== -1) {
    const prefix = value.slice(0, colon)
    if (!/^[A-Za-z][A-Za-z0-9_.-]*$/.test(prefix)) return null
    if (sourceRepository === '' || prefix !== sourceRepository) return null
    value = value.slice(colon + 1)
  }
  value = value.replace(/^\.\//, '').replace(/\\/g, '/')
  if (value === '' || value.startsWith('/') || value.split('/').includes('..')) return null
  return value
}

interface EvidenceGrounding {
  nodeIds: Set<string>
  files: Set<string>
  sourceRepository: string
}

function sourceRepositoryOf(slice: PlannedSlice): string {
  const scoped = slice.criteriaDraft?.sourceRepository
  if (scoped !== undefined && scoped !== '') return scoped
  for (const id of slice.nodeIds) {
    const parsed = parseNodeId(id)
    if (parsed !== null && parsed.repo !== 'item') return parsed.repo
  }
  const parts = slice.key.split(':')
  if (parts[0] === 'criteria-draft' && parts.length > 2) return parts[1] ?? ''
  return ''
}

function groundingOf(slice: PlannedSlice): EvidenceGrounding {
  const nodeIds = new Set<string>(slice.nodeIds)
  for (const id of slice.nodeIndex?.ids ?? []) nodeIds.add(id)
  const files = new Set(slice.files.map((file) => file.path.replace(/\\/g, '/')))
  return { nodeIds, files, sourceRepository: sourceRepositoryOf(slice) }
}

/**
 * Whether one evidence pointer is grounded in the slice provenance. Node ids
 * must be present in the slice's node cover or the index ids actually sent
 * (a truncated index is not a licence to cite unseen ids), and must carry the
 * slice's own source repository token. File pointers must name a file the
 * slice actually carries, optionally prefixed only by that same source
 * repository token. Anything else is ungrounded and refused.
 */
function evidencePointerGrounded(pointer: string, grounding: EvidenceGrounding): boolean {
  const trimmed = pointer.trim()
  if (trimmed === '') return false
  const lower = trimmed.toLowerCase()
  if (lower.includes('north-star') || lower.includes('north_star')) return false
  const parsed = parseNodeId(trimmed)
  if (parsed !== null && parsed.repo !== 'item') {
    if (parsed.repo !== grounding.sourceRepository) return false
    if (grounding.nodeIds.has(trimmed)) return true
    const withoutLine = trimmed.replace(/:\d+(?:-\d+)?$/, '')
    if (withoutLine !== trimmed) {
      const base = parseNodeId(withoutLine)
      if (
        base !== null &&
        base.repo === grounding.sourceRepository &&
        grounding.nodeIds.has(withoutLine)
      ) {
        return true
      }
    }
  }
  const candidate = filePathCandidate(trimmed, grounding.sourceRepository)
  return candidate !== null && grounding.files.has(candidate)
}

/** Assign deterministic ids to entries that arrive without one, keeping explicit ids. */
function withEntryIds(entries: readonly CriteriaDraftEntry[]): Array<{
  id: string
  tier: CriteriaDraftEntry['tier']
  currentBehaviour: string
  expectedBehaviour: string
  evidence: string[]
}> {
  const used = new Set<string>()
  for (const entry of entries) if (entry.id !== undefined) used.add(entry.id)
  let next = 1
  return entries.map((entry) => {
    let id = entry.id
    if (id === undefined) {
      while (used.has(`criterion-${next}`)) next += 1
      id = `criterion-${next}`
      used.add(id)
      next += 1
    }
    return {
      id,
      tier: entry.tier,
      currentBehaviour: entry.currentBehaviour,
      expectedBehaviour: entry.expectedBehaviour,
      evidence: [...entry.evidence],
    }
  })
}

/**
 * Assemble the pending criteria proposal for one validated criteria-draft
 * answer. Entries are validated through the shared criteria contracts
 * (`criterionEntrySchema` and `acceptanceCriteriaSchema`), and every evidence
 * pointer must be grounded in the slice's files or node provenance: an
 * ungrounded pointer refuses the answer instead of writing fabricated evidence.
 */
export function buildCriteriaDraftProposal(
  input: BuildCriteriaDraftProposalInput,
): BuiltCriteriaDraftProposal {
  const answerCheck = criteriaDraftAnswerSchema.safeParse(input.answer)
  if (!answerCheck.success) {
    return {
      proposal: null,
      answerRefusal: {
        issues: answerCheck.error.issues.map(
          (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
        ),
      },
    }
  }
  const itemId = input.slice.criteriaDraft?.itemId ?? input.itemId ?? ''
  if (itemId === '') {
    return {
      proposal: null,
      answerRefusal: { issues: ['the slice names no port item for its criteria'] },
    }
  }
  const entries = withEntryIds(answerCheck.data.entries)
  const grounding = groundingOf(input.slice)
  const issues: string[] = []
  const sourceTiers = input.slice.tierAvailability?.source
  entries.forEach((entry, index) => {
    if (sourceTiers !== undefined && !sourceTiers.includes(entry.tier)) {
      issues.push(
        `entry ${index + 1} (${entry.id}) claims tier ${entry.tier}, which is not present in the source extraction (${sourceTiers.join(', ') || 'none'})`,
      )
    }
    const ungrounded = entry.evidence.filter(
      (pointer) => !evidencePointerGrounded(pointer, grounding),
    )
    if (ungrounded.length > 0) {
      issues.push(
        `entry ${index + 1} (${entry.id}) cites evidence not grounded in this slice: ${ungrounded.join(', ')}`,
      )
    }
  })
  if (issues.length > 0) return { proposal: null, answerRefusal: { issues } }
  const parsedEntries = z.array(criterionEntrySchema).min(1).parse(entries)
  // Validate the whole draft through the existing criteria contract, so a
  // proposal can never carry criteria the criteria store would refuse.
  acceptanceCriteriaSchema.parse({ revision: 1, entries: parsedEntries, advisorNotes: [] })
  const sourceEvidence = [
    input.slice.key,
    ...input.slice.nodeIds,
    ...input.slice.files.map((file) => file.path),
    ...parsedEntries.flatMap((entry) => entry.evidence),
  ]
  const proposal = criteriaProposalSchema.parse({
    schemaVersion: 1,
    id: input.id,
    kind: 'criteria',
    runId: input.runId,
    item: itemId,
    title: `Criteria draft for ${itemId}`,
    slice: input.slice.key,
    entries: parsedEntries,
    sourceEvidence: [...new Set(sourceEvidence)],
    rationale: answerCheck.data.rationale ?? '',
    quotedExcerpts: input.slice.files.map((file) => file.text.slice(0, MAX_QUOTE_CHARS)),
    decision: 'pending',
    createdAt: input.createdAt,
  })
  return { proposal }
}
