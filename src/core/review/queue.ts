import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { type GateRecord, gateRecordSchema, type Parity } from '../../shared/contracts.ts'
import { gateRecordIsValidationOnly } from '../../shared/gate-authority.ts'
import type { Json } from '../../shared/json.ts'
import {
  DECISION_EVENT_KINDS,
  PROPOSAL_KINDS,
  type ProposalDecision,
  type ProposalKind,
  type ProposalRecord,
  parseProposalKey,
  proposalKey,
  proposalRecordSchema,
  type RecordedDecisionKind,
} from '../../shared/proposal.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import type { EventLog } from '../events/log.ts'
import { isValidationWorkspace } from '../identity/store.ts'

/** The options every review read takes. */
export interface ReviewQueueOptions {
  cacheDir: string
  eventLog: EventLog
  /** When supplied, reads are filtered to the workspace's classification. */
  registryDir?: string | undefined
}

/** A proposal file as the queue reads it. */
export interface StoredProposal {
  proposal: ProposalRecord
  path: string
}

/** The decision the event log records for one proposal key. */
export interface RecordedDecision {
  decision: Exclude<ProposalDecision, 'pending'>
  decidedAt: string
  decidedBy: string
  duplicateOf?: string | undefined
  /** The owner note on the decided proposal (a rejection reason, ticket #14). */
  note?: string | undefined
  /** Truthful attribution recorded beside the decision (D38); absent on legacy events. */
  gateRecord?: GateRecord | undefined
  /** True for a validation-workspace simulation decision that never qualifies production. */
  validationOnly?: boolean | undefined
}

/** Everything the Review screen shows for one proposal. */
export interface ReviewItem {
  /** `<run id>/<P-nnn>`: unique across runs. */
  key: string
  id: string
  runId: string
  kind: ProposalKind
  title: string
  item: string | null
  sourceEvidence: string[]
  targetEvidence: string[]
  sourceExcerpts: string[]
  targetExcerpts: string[]
  content: Json
  rationale: string
  note: string | null
  confidence: number | null
  parity: Parity | null
  decision: ProposalDecision
  decidedAt: string | null
  decidedBy: string | null
  duplicateOf: string | null
  createdAt: string
  /** True when this proposal or its recorded decision belongs to validation simulation. */
  validationOnly?: boolean | undefined
  /** Attribution of the recorded decision when the event encodes it (D38). */
  gateRecord?: GateRecord | undefined
}

/** What a recorded decision still has to write, in repair order. */
export type MissingPart = 'ontology' | 'proposal'

/**
 * A decision that is in the event log but not yet in its files. The queue read
 * reports them so the owner sees the gap; Review repairs them with
 * `completeProposal` (reads never write).
 */
export interface IncompleteDecision {
  key: string
  id: string
  decision: RecordedDecisionKind
  missing: MissingPart[]
}

/** The next proposal to review plus what remains, by kind and by decision. */
export interface ReviewQueue {
  items: ReviewItem[]
  next: ReviewItem | null
  total: number
  remaining: Record<ProposalKind, number>
  /** Decisions recorded but not written: counted here, named by id above. */
  incomplete: IncompleteDecision[]
}

/** Zod issues as one line, for an error's `why`. */
export function issuesText(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ')
}

function proposalFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...proposalFiles(full))
    else if (entry.isFile() && entry.name.endsWith('.json')) files.push(full)
  }
  return files.sort()
}

function invalidProposal(path: string, why: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.proposalInvalid,
    message: 'A proposal in the cache is not valid',
    why: `${path}: ${why}`,
    fix: 'Delete the proposal file, or run the swarm again to rewrite it',
    preserved: 'nothing was changed: the review queue and the event log are untouched',
  })
}

/** Every proposal file under `proposals/`, in path order. A bad one is an error. */
export function loadProposals(cacheDir: string): StoredProposal[] {
  return proposalFiles(join(cacheDir, 'proposals')).map((path) => {
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      throw invalidProposal(path, error instanceof Error ? error.message : String(error))
    }
    const parsed = proposalRecordSchema.safeParse(raw)
    if (!parsed.success) throw invalidProposal(path, issuesText(parsed.error))
    return { proposal: parsed.data, path }
  })
}

const decisionAfterSchema = z.object({
  decision: z.enum(['accepted', 'rejected', 'duplicate', 'snoozed']),
  decidedAt: z.iso.datetime({ offset: true }),
  decidedBy: z.string().min(1),
  duplicateOf: z.string().min(1).optional(),
  note: z.string().optional(),
  gateRecord: gateRecordSchema.optional(),
})

const DECISION_KINDS: ReadonlySet<string> = new Set(Object.values(DECISION_EVENT_KINDS))

/**
 * The decisions the event log holds, by proposal key. The log is the durable
 * truth: a proposal file rewritten to pending still stays decided.
 */
export function recordedDecisions(
  eventLog: EventLog,
  options: { includeValidationOnly?: boolean } = {},
): Map<string, RecordedDecision> {
  const decisions = new Map<string, RecordedDecision>()
  for (const event of eventLog.read()) {
    if (!DECISION_KINDS.has(event.kind)) continue
    const parsed = decisionAfterSchema.safeParse(event.after)
    if (!parsed.success) {
      throw new AtlasError({
        code: ATLAS_CODES.proposalInvalid,
        message: `The decision event for ${event.subjectId} is not readable`,
        why: `${event.kind} at ${event.time}: ${issuesText(parsed.error)}`,
        fix: 'Check the registry event log; it is append-only and never edited',
        preserved: 'the event log is unchanged',
      })
    }
    const validationOnly =
      event.validationOnly === true ||
      event.identityKind === 'validation' ||
      gateRecordIsValidationOnly(parsed.data.gateRecord)
    if (validationOnly && options.includeValidationOnly !== true) continue
    decisions.set(event.subjectId, {
      ...parsed.data,
      ...(validationOnly ? { validationOnly: true } : {}),
    })
  }
  return decisions
}

/**
 * The one effective decision, for every reader: the event log is the record
 * of decisions and the proposal file is only their content, so a hand-edited
 * file never decides anything.
 */
export function effectiveDecision(
  proposal: ProposalRecord,
  decisions: Map<string, RecordedDecision>,
): ProposalDecision {
  const recorded = decisions.get(proposalKey(proposal.runId, proposal.id))
  if (recorded === undefined) return 'pending'
  return recorded.decision
}

/**
 * The queue order: oldest run first (a run's clock is its earliest proposal),
 * then the kind's order, then the proposal id.
 */
export function orderProposals(proposals: readonly ProposalRecord[]): ProposalRecord[] {
  const runTimes = new Map<string, number>()
  for (const proposal of proposals) {
    const time = Date.parse(proposal.createdAt)
    const known = runTimes.get(proposal.runId)
    if (known === undefined || time < known) runTimes.set(proposal.runId, time)
  }
  const kindOrder = new Map(PROPOSAL_KINDS.map((kind, index) => [kind, index]))
  return [...proposals].sort((a, b) => {
    const byRunTime = (runTimes.get(a.runId) ?? 0) - (runTimes.get(b.runId) ?? 0)
    if (byRunTime !== 0) return byRunTime
    if (a.runId !== b.runId) return a.runId.localeCompare(b.runId)
    const byKind = (kindOrder.get(a.kind) ?? 0) - (kindOrder.get(b.kind) ?? 0)
    if (byKind !== 0) return byKind
    return a.id.localeCompare(b.id)
  })
}

/** Normalise a proposal file into what the screen shows, decided by the log. */
export function reviewItem(
  proposal: ProposalRecord,
  decisions: Map<string, RecordedDecision>,
): ReviewItem {
  const recorded = decisions.get(proposalKey(proposal.runId, proposal.id))
  const content =
    proposal.kind === 'ontology'
      ? { types: proposal.types, relations: proposal.relations }
      : proposal.kind === 'advisor'
        ? { module: proposal.module, notes: proposal.notes }
        : proposal.kind === 'criteria'
          ? { itemId: proposal.item, entries: proposal.entries, rationale: proposal.rationale }
          : proposal.content
  return {
    key: proposalKey(proposal.runId, proposal.id),
    id: proposal.id,
    runId: proposal.runId,
    kind: proposal.kind,
    title:
      proposal.kind === 'ontology'
        ? (proposal.title ?? proposal.slice)
        : proposal.kind === 'advisor'
          ? (proposal.title ?? proposal.module)
          : proposal.kind === 'criteria'
            ? (proposal.title ?? `Criteria draft for ${proposal.item}`)
            : proposal.title,
    item: proposal.item ?? null,
    sourceEvidence: [...proposal.sourceEvidence],
    targetEvidence: [...(proposal.targetEvidence ?? [])],
    sourceExcerpts: [...proposal.quotedExcerpts],
    targetExcerpts: [...(proposal.targetQuotedExcerpts ?? [])],
    content: content as Json,
    rationale: proposal.rationale,
    note: proposal.note ?? null,
    confidence: proposal.confidence ?? null,
    parity: proposal.parity ?? null,
    decision: effectiveDecision(proposal, decisions),
    decidedAt: recorded?.decidedAt ?? null,
    decidedBy: recorded?.decidedBy ?? null,
    duplicateOf: recorded?.duplicateOf ?? null,
    createdAt: proposal.createdAt,
    ...(proposal.validationOnly === true || recorded?.validationOnly === true
      ? { validationOnly: true }
      : {}),
    ...(recorded?.gateRecord === undefined ? {} : { gateRecord: recorded.gateRecord }),
  }
}

/** One stored proposal by key, or an error that says what a key looks like. */
export function findProposal(cacheDir: string, key: string): StoredProposal {
  const parsed = parseProposalKey(key)
  const found =
    parsed === null
      ? undefined
      : loadProposals(cacheDir).find(
          (stored) => stored.proposal.runId === parsed.runId && stored.proposal.id === parsed.id,
        )
  if (found === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.proposalUnknown,
      message: `Unknown proposal: ${key}`,
      why:
        parsed === null
          ? 'A proposal key is <run id>/<proposal id>, such as run-2026.../P-001'
          : `No proposal ${parsed.id} exists in run ${parsed.runId} under ${join(cacheDir, 'proposals')}`,
      fix: 'Check the proposal in the Review queue, or run the swarm again to write it',
      preserved: 'nothing was changed: the review queue and the event log are unchanged',
    })
  }
  return found
}

/** One proposal with everything the screen shows, decided or not. */
export function getProposal(options: ReviewQueueOptions, key: string): ReviewItem {
  const stored = findProposal(options.cacheDir, key)
  if (options.registryDir !== undefined) {
    const validationWorkspace = isValidationWorkspace(options.registryDir)
    if ((stored.proposal.validationOnly === true) !== validationWorkspace) {
      throw new AtlasError({
        code: ATLAS_CODES.proposalUnknown,
        message: `Unknown proposal: ${key}`,
        why: 'the proposal belongs to the other workspace classification, so it is hidden here',
        fix: 'Check the Review queue for this workspace, or reclassify to read its simulation',
        preserved: 'nothing was changed: the review queue and the event log are unchanged',
      })
    }
  }
  return reviewItem(
    stored.proposal,
    recordedDecisions(options.eventLog, {
      includeValidationOnly:
        options.registryDir !== undefined && isValidationWorkspace(options.registryDir),
    }),
  )
}
