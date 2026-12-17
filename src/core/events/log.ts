import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { identityKindSchema } from '../../shared/contracts.ts'
import { canonicalJson, type Json } from '../../shared/json.ts'

/**
 * Token usage as a run records it: the model's counters plus the optional cost.
 * A Runner reports what the CLI said; a missing counter is 0.
 */
export const tokenUsageSchema = z.object({
  input: z.number().int().nonnegative().default(0),
  output: z.number().int().nonnegative().default(0),
  reasoning: z.number().int().nonnegative().default(0),
  cacheRead: z.number().int().nonnegative().default(0),
  cacheWrite: z.number().int().nonnegative().default(0),
  total: z.number().int().nonnegative().default(0),
  cost: z.number().nonnegative().optional(),
})
export type TokenUsage = z.infer<typeof tokenUsageSchema>

/** Sum two usages; cost is kept only when either side has one. */
export function addTokenUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  const sum = (x: number | undefined, y: number | undefined): number => (x ?? 0) + (y ?? 0)
  const cost = a.cost === undefined && b.cost === undefined ? undefined : sum(a.cost, b.cost)
  return {
    input: sum(a.input, b.input),
    output: sum(a.output, b.output),
    reasoning: sum(a.reasoning, b.reasoning),
    cacheRead: sum(a.cacheRead, b.cacheRead),
    cacheWrite: sum(a.cacheWrite, b.cacheWrite),
    total: sum(a.total, b.total),
    ...(cost === undefined ? {} : { cost }),
  }
}

/**
 * One line of the event log. `kind` is an open set (documented below), and the
 * record is written with sorted keys.
 */
export const eventRecordSchema = z.object({
  kind: z.string().min(1),
  subjectId: z.string().min(1),
  actor: z.string().min(1),
  before: z.json().optional(),
  after: z.json().optional(),
  time: z.iso.datetime({ offset: true }),
  tokens: tokenUsageSchema.optional(),
  // Identity attribution (D38, issue #198): optional so historical lines
  // parse unchanged. New gate writes record the actual initiating identity,
  // delegated authority reference, evidence revision, decision and the
  // validation-only marker for simulated validation-workspace actions.
  identityId: z.string().min(1).optional(),
  identityKind: identityKindSchema.optional(),
  delegatedAuthority: z.string().min(1).optional(),
  evidenceRevision: z.string().min(1).optional(),
  validationOnly: z.boolean().optional(),
  criteriaRevision: z.number().int().nonnegative().optional(),
  decision: z.string().min(1).optional(),
  workspaceClassification: z.enum(['production', 'validation']).optional(),
  classificationAt: z.iso.datetime({ offset: true }).optional(),
  classificationEvidence: z.string().min(1).optional(),
})
export type EventRecord = z.infer<typeof eventRecordSchema>

export type EventInput = Omit<EventRecord, 'tokens'> & { tokens?: Partial<TokenUsage> | undefined }

/**
 * The kinds written today; the set stays open, so a reader must not reject an
 * unknown kind. Later areas append their own (a status input) and the
 * scope-and-burn chart reads them all. The review kinds are `review.accepted`,
 * `review.rejected`, `review.duplicate`, `review.snoozed` and `review.edited`.
 */
export const KNOWN_EVENT_KINDS = [
  'run.started',
  'run.finished',
  'swarm.call',
  'review.accepted',
  'review.rejected',
  'review.duplicate',
  'review.snoozed',
  'review.edited',
  'criteria.drafted',
  'criteria.advisorNotesAttached',
  'criteria.converted',
  'criteria.waived',
  'criteria.approved',
  'queue.enqueued',
  'queue.assigned',
  'queue.released',
  'queue.removed',
  'porting.started',
  'porting.finished',
  'porting.proofGenerated',
  'porting.promoted',
  'board.returned',
  'board.exceptionApproved',
  'board.leannessApproved',
  'board.doneConfirmed',
  'proof.qualificationMigrated',
  'item.skipped',
  'item.whoSet',
  'item.edited',
  'absorption.recorded',
  'absorption.disposed',
  'checklist.added',
  'checklist.renamed',
  'checklist.moved',
  'checklist.removed',
  'checklist.linked',
  'checklist.ticked',
  'checklist.published',
  'checklist.pulled',
] as const

/**
 * The append-only event log: one JSON record per line in
 * `registry/events.jsonl`. Append adds one line and never rewrites the file;
 * read returns the records in the order they were written.
 */
export class EventLog {
  readonly path: string

  constructor(path: string) {
    this.path = path
  }

  /** Validate, sort keys and append one line. Returns the written record. */
  append(event: EventInput): EventRecord {
    const record = eventRecordSchema.parse({
      ...event,
      ...(event.tokens === undefined ? {} : { tokens: tokenUsageSchema.parse(event.tokens) }),
    })
    mkdirSync(dirname(this.path), { recursive: true })
    appendFileSync(this.path, `${canonicalJson(record as Json)}\n`, 'utf8')
    return record
  }

  /** Every record, in order. A malformed line is an error, never skipped. */
  read(): EventRecord[] {
    let text: string
    try {
      text = readFileSync(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const records: EventRecord[] = []
    const lines = text.split('\n')
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]?.trim()
      if (line === undefined || line === '') continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch (error) {
        throw new Error(
          `${this.path}:${index + 1} is not JSON: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      const result = eventRecordSchema.safeParse(parsed)
      if (!result.success) {
        throw new Error(`${this.path}:${index + 1} is not an event record: ${result.error.message}`)
      }
      records.push(result.data)
    }
    return records
  }
}
