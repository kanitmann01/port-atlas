import { join } from 'node:path'
import type {
  AcceptanceCriteria,
  AdvisorNote,
  CriterionEntry,
  PortItem,
} from '../../shared/contracts.ts'
import { asJson } from '../../shared/json.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { EventLog } from '../events/log.ts'
import { requirePortItem, savePortItem } from '../registry/items.ts'
import { criteriaGate } from './gate.ts'

/**
 * Criteria writes. Every write names the revision it expects: a mismatch is
 * a stale attempt, refused with the newer text kept untouched. Every write
 * that changes the criteria text (draft, attach, disposition) moves to a
 * new revision and clears any approval, so approval always speaks for the
 * exact text approved. The item file is the record the gate reads; the
 * event log records who drafted, disposed and approved, after the write.
 */

export interface CriteriaWriteOptions {
  registryDir: string
  itemId: string
  /** The revision the caller read; 0 means no criteria recorded yet. */
  expectedRevision: number
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
}

const ACTOR = 'owner'

function clock(options: CriteriaWriteOptions): string {
  return (options.now ?? (() => new Date()))().toISOString()
}

function eventLogFor(options: CriteriaWriteOptions): EventLog {
  return options.eventLog ?? new EventLog(join(options.registryDir, 'events.jsonl'))
}

function currentRevision(item: PortItem): number {
  return item.criteria?.revision ?? 0
}

/** Refuse a write whose expected revision is not the stored revision. */
function assertRevision(item: PortItem, expectedRevision: number): AcceptanceCriteria | undefined {
  const current = currentRevision(item)
  if (expectedRevision !== current) {
    throw new AtlasError({
      code: ATLAS_CODES.criteriaStaleRevision,
      message: `Criteria for ${item.id} are at revision ${current}, not revision ${expectedRevision}`,
      why: `the stored criteria are at revision ${current}, so the text this write was based on is stale`,
      fix: `Read the current revision ${current} criteria, then retry against it`,
      preserved: `the newer criteria text (revision ${current}) is unchanged`,
    })
  }
  return item.criteria
}

function criteriaMissing(item: PortItem): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.criteriaMissing,
    message: `No acceptance criteria are recorded for ${item.id}`,
    why: 'the item has no criteria yet, so there is no revision to write against',
    fix: 'Draft the criteria first (expected revision 0), then retry',
    preserved: 'nothing was changed',
  })
}

function noteUnknown(itemId: string, noteId: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.criteriaNoteUnknown,
    message: `No advisor note ${noteId} on item ${itemId}`,
    why: `the criteria for ${itemId} carry no advisor note with id ${noteId}`,
    fix: 'Read the criteria advisor notes, then retry with one of those ids',
    preserved: 'the criteria are unchanged',
  })
}

function record(
  options: CriteriaWriteOptions,
  kind: string,
  itemId: string,
  actor: string,
  after: Record<string, unknown>,
): void {
  eventLogFor(options).append({
    kind,
    subjectId: itemId,
    actor,
    time: clock(options),
    after: asJson(after),
  })
}

/** Write the item with new criteria and log the event after the write. */
function write(
  options: CriteriaWriteOptions,
  item: PortItem,
  criteria: AcceptanceCriteria,
  kind: string,
  actor: string,
  after: Record<string, unknown>,
): PortItem {
  const saved = savePortItem(options.registryDir, { ...item, criteria })
  record(options, kind, item.id, actor, after)
  return saved
}

export interface SaveCriteriaDraftInput extends CriteriaWriteOptions {
  entries: CriterionEntry[]
  /** Replaces the advisor notes when given; keeps them when omitted. */
  advisorNotes?: AdvisorNote[] | undefined
}

/**
 * Draft (or redraft) the criteria for an item: current-versus-expected
 * entries with evidence pointers, stored with the item under the next
 * revision. Any approval is cleared, because the text it approved changed.
 */
export function saveCriteriaDraft(input: SaveCriteriaDraftInput): PortItem {
  const item = requirePortItem(input.registryDir, input.itemId)
  const current = assertRevision(item, input.expectedRevision)
  const criteria: AcceptanceCriteria = {
    revision: currentRevision(item) + 1,
    entries: input.entries,
    advisorNotes: input.advisorNotes ?? current?.advisorNotes ?? [],
  }
  return write(input, item, criteria, 'criteria.drafted', ACTOR, {
    revision: criteria.revision,
    entries: criteria.entries.length,
    advisorNotes: criteria.advisorNotes.length,
  })
}

export interface AttachAdvisorNotesInput extends CriteriaWriteOptions {
  /** Notes as an advisor proposal carries them: id, text, optional evidence. */
  notes: ReadonlyArray<{ id: string; text: string; evidence?: string[] | undefined }>
}

/**
 * Attach advisor proposal notes to the item criteria. Notes whose id is
 * already attached are skipped, so attaching twice writes nothing the
 * second time. Attaching new notes moves to a new revision.
 */
export function attachAdvisorNotes(input: AttachAdvisorNotesInput): PortItem {
  const item = requirePortItem(input.registryDir, input.itemId)
  const current = assertRevision(item, input.expectedRevision)
  if (current === undefined) {
    // Notes attach onto a draft; with no criteria there is nothing to attach to.
    return saveCriteriaDraft({
      ...input,
      entries: [],
      advisorNotes: input.notes.map((note) => ({
        id: note.id,
        text: note.text,
        ...(note.evidence === undefined ? {} : { evidence: [...note.evidence] }),
      })),
    })
  }
  const known = new Set(current.advisorNotes.map((note) => note.id))
  const fresh = input.notes
    .filter((note) => !known.has(note.id))
    .map((note) => ({
      id: note.id,
      text: note.text,
      ...(note.evidence === undefined ? {} : { evidence: [...note.evidence] }),
    }))
  // Already attached: keep the revision and every disposition as they are.
  if (fresh.length === 0) return item
  const criteria: AcceptanceCriteria = {
    revision: current.revision + 1,
    entries: current.entries,
    advisorNotes: [...current.advisorNotes, ...fresh],
  }
  return write(input, item, criteria, 'criteria.advisorNotesAttached', ACTOR, {
    revision: criteria.revision,
    attached: fresh.map((note) => note.id),
  })
}

function withDisposition(
  input: CriteriaWriteOptions,
  noteId: string,
  disposition: NonNullable<AdvisorNote['disposition']>,
  kind: string,
  mutate: (criteria: AcceptanceCriteria) => AcceptanceCriteria,
): PortItem {
  const item = requirePortItem(input.registryDir, input.itemId)
  const current = assertRevision(item, input.expectedRevision)
  if (current === undefined) throw criteriaMissing(item)
  if (!current.advisorNotes.some((note) => note.id === noteId)) {
    throw noteUnknown(input.itemId, noteId)
  }
  const staged = mutate(current)
  const criteria: AcceptanceCriteria = {
    revision: current.revision + 1,
    entries: staged.entries,
    advisorNotes: staged.advisorNotes.map((note) =>
      note.id === noteId ? { ...note, disposition } : note,
    ),
  }
  return write(input, item, criteria, kind, disposition.by, {
    revision: criteria.revision,
    note: noteId,
    disposition: disposition.kind,
    by: disposition.by,
    at: disposition.at,
    ...(disposition.kind === 'converted' ? { criterion: disposition.criterionId } : {}),
  })
}

export interface WaiveAdvisorNoteInput extends CriteriaWriteOptions {
  noteId: string
  by: string
  reason?: string | undefined
}

/** Waive one advisor note by the owner, recorded with by, at and any reason. */
export function waiveAdvisorNote(input: WaiveAdvisorNoteInput): PortItem {
  const at = clock(input)
  return withDisposition(
    input,
    input.noteId,
    {
      kind: 'waived',
      by: input.by,
      at,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    },
    'criteria.waived',
    (criteria) => ({ ...criteria, approval: undefined }),
  )
}

export interface ConvertAdvisorNoteInput extends CriteriaWriteOptions {
  noteId: string
  by: string
  /** The existing criterion the note becomes a check under, or... */
  criterionId?: string | undefined
  /** ...a new named check criterion to add with the conversion. */
  newCriterion?: CriterionEntry | undefined
}

/**
 * Convert one advisor note to a named check: either against an existing
 * criterion, or by adding the new criterion it names. Recorded with by/at.
 */
export function convertAdvisorNote(input: ConvertAdvisorNoteInput): PortItem {
  if ((input.criterionId === undefined) === (input.newCriterion === undefined)) {
    throw new AtlasError({
      code: ATLAS_CODES.criteriaCriterionUnknown,
      message: 'A conversion names exactly one criterion',
      why: 'give criterionId for an existing criterion, or newCriterion for a new named check, not both and not neither',
      fix: 'Retry with exactly one of criterionId and newCriterion',
      preserved: 'the criteria are unchanged',
    })
  }
  const at = clock(input)
  const criterionId = input.newCriterion?.id ?? input.criterionId ?? ''
  return withDisposition(
    input,
    input.noteId,
    { kind: 'converted', criterionId, by: input.by, at },
    'criteria.converted',
    (criteria) => {
      if (
        input.criterionId !== undefined &&
        !criteria.entries.some((e) => e.id === input.criterionId)
      ) {
        throw new AtlasError({
          code: ATLAS_CODES.criteriaCriterionUnknown,
          message: `No criterion ${input.criterionId} on item ${input.itemId}`,
          why: `the criteria for ${input.itemId} carry no entry with id ${input.criterionId}`,
          fix: 'Convert to a criterion from the criteria entries, or add a new named check',
          preserved: 'the criteria are unchanged',
        })
      }
      if (
        input.newCriterion !== undefined &&
        criteria.entries.some((e) => e.id === input.newCriterion?.id)
      ) {
        throw new AtlasError({
          code: ATLAS_CODES.criteriaCriterionUnknown,
          message: `Criterion ${input.newCriterion.id} already exists on item ${input.itemId}`,
          why: 'a named check with that id is already in the criteria',
          fix: 'Convert to that existing criterion by id instead',
          preserved: 'the criteria are unchanged',
        })
      }
      return {
        ...criteria,
        approval: undefined,
        entries:
          input.newCriterion === undefined
            ? criteria.entries
            : [...criteria.entries, input.newCriterion],
      }
    },
  )
}

export interface ApproveCriteriaInput extends CriteriaWriteOptions {
  by: string
}

/** The approval blockers: every gate blocker except the approval ones. */
function approvalBlockers(criteria: AcceptanceCriteria): string[] {
  return criteriaGate(criteria).blockers.filter(
    (blocker) =>
      !blocker.includes('not approved by the owner') &&
      !blocker.startsWith('approval is for revision'),
  )
}

/**
 * Approve the current criteria revision, recording revision and approver.
 * Refused while any advisor note is undisposed (the reason names the note)
 * or any other gate rule fails, and refused for a stale revision with the
 * newer text kept. Approving an already-approved revision is a no-op that
 * returns the item unchanged.
 */
export function approveCriteria(input: ApproveCriteriaInput): PortItem {
  const item = requirePortItem(input.registryDir, input.itemId)
  const current = assertRevision(item, input.expectedRevision)
  if (current === undefined) throw criteriaMissing(item)
  const blockers = approvalBlockers(current)
  if (blockers.length > 0) {
    throw new AtlasError({
      code: ATLAS_CODES.criteriaGateBlocked,
      message: `Criteria gate refuses approval for ${item.id} revision ${current.revision}: ${blockers.join('; ')}`,
      why: blockers.join('; '),
      fix: 'Convert or waive each named advisor note, record the missing criteria, then approve again',
      preserved: `the criteria (revision ${current.revision}) are unchanged, with no approval recorded`,
    })
  }
  if (current.approval?.revision === current.revision) return item
  const at = clock(input)
  const criteria: AcceptanceCriteria = {
    ...current,
    approval: { revision: current.revision, by: input.by, at },
  }
  return write(input, item, criteria, 'criteria.approved', input.by, {
    revision: current.revision,
    by: input.by,
    at,
  })
}
