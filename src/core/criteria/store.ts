import { join } from 'node:path'
import {
  type AcceptanceCriteria,
  type AdvisorNote,
  acceptanceCriteriaSchema,
  type CriterionEntry,
  type GateRecord,
  type PortItem,
} from '../../shared/contracts.ts'
import { isValidationOnlyAttribution } from '../../shared/gate-authority.ts'
import { asJson } from '../../shared/json.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { EventLog } from '../events/log.ts'
import {
  type AuthorityScope,
  type Authorization,
  authorizeAction,
  eventIdentityFields,
  gateRecordFor,
  gateRecordRefusalReason,
  type ResolvedIdentity,
} from '../identity/store.ts'
import { requirePortItem, savePortItem } from '../registry/items.ts'
import { criteriaPrerequisiteBlockers } from './gate.ts'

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
  /**
   * Actual identity bound by the server/CLI (D38). Absent keeps the legacy
   * owner actor for direct core calls; present runs delegation authority and
   * records attribution on events and stored dispositions/approvals.
   */
  identity?: string | ResolvedIdentity | undefined
}

const ACTOR = 'owner'

function clock(options: CriteriaWriteOptions): string {
  return (options.now ?? (() => new Date()))().toISOString()
}

function authorizeCriteria(
  options: CriteriaWriteOptions,
  action: AuthorityScope,
  by?: string,
): Authorization | null {
  if (options.identity === undefined) return null
  const identityId = typeof options.identity === 'string' ? options.identity : options.identity.id
  return authorizeAction({
    registryDir: options.registryDir,
    identity: identityId,
    action,
    ...(by === undefined ? {} : { by }),
    ...(options.now === undefined ? {} : { now: options.now() }),
  })
}

function actorFor(_options: CriteriaWriteOptions, authorization: Authorization | null): string {
  if (authorization === null) return ACTOR
  return authorization.identityId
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

interface EventMeta {
  authorization?: Authorization | undefined
  decision?: string | undefined
  criteriaRevision?: number | undefined
}

function record(
  options: CriteriaWriteOptions,
  kind: string,
  itemId: string,
  actor: string,
  after: Record<string, unknown>,
  meta?: EventMeta,
): void {
  const fields =
    meta?.authorization === undefined
      ? { actor }
      : eventIdentityFields(meta.authorization, {
          ...(meta.decision === undefined ? {} : { decision: meta.decision }),
          ...(meta.criteriaRevision === undefined
            ? {}
            : { criteriaRevision: meta.criteriaRevision }),
        })
  eventLogFor(options).append({
    kind,
    subjectId: itemId,
    ...fields,
    time: clock(options),
    after: asJson(after),
  })
}

function productionNotes(notes: readonly AdvisorNote[]): AdvisorNote[] {
  return notes
    .filter((note) => !isValidationOnlyAttribution(note))
    .map((note) => ({
      id: note.id,
      text: note.text,
      ...(note.evidence === undefined ? {} : { evidence: [...note.evidence] }),
      ...(note.disposition === undefined ? {} : { disposition: note.disposition }),
    }))
}

function markedValidationNotes(
  notes: ReadonlyArray<{ id: string; text: string; evidence?: string[] | undefined }>,
  gateRecord: GateRecord | undefined,
): AdvisorNote[] {
  return notes.map((note) => ({
    id: note.id,
    text: note.text,
    ...(note.evidence === undefined ? {} : { evidence: [...note.evidence] }),
    validationOnly: true,
    ...(gateRecord === undefined ? {} : { gateRecord }),
  }))
}

/**
 * The advisor notes a new criteria draft preserves when the caller supplies no
 * replacement: production drafts keep production notes (validation-only notes
 * stay filtered), validation drafts keep the current notes as they are.
 */
export function preservedAdvisorNotesForDraft(
  current: AcceptanceCriteria | undefined,
  validationOnly = false,
): AdvisorNote[] {
  if (current === undefined) return []
  if (validationOnly) return current.advisorNotes
  return productionNotes(current.advisorNotes)
}

/** Write the item with new criteria and log the event after the write. */
function write(
  options: CriteriaWriteOptions,
  item: PortItem,
  criteria: AcceptanceCriteria,
  kind: string,
  actor: string,
  after: Record<string, unknown>,
  meta?: EventMeta,
): PortItem {
  const saved = savePortItem(options.registryDir, { ...item, criteria })
  record(options, kind, item.id, actor, after, meta)
  return saved
}

export interface SaveCriteriaDraftInput extends CriteriaWriteOptions {
  entries: CriterionEntry[]
  /** Replaces the advisor notes when given; keeps them when omitted. */
  advisorNotes?: AdvisorNote[] | undefined
  /** Override marking for completion of a recorded validation decision. */
  validationOnly?: boolean | undefined
  gateRecord?: GateRecord | undefined
}

/**
 * Draft (or redraft) the criteria for an item: current-versus-expected
 * entries with evidence pointers, stored with the item under the next
 * revision. Any approval is cleared, because the text it approved changed.
 */
export function saveCriteriaDraft(input: SaveCriteriaDraftInput): PortItem {
  const authorization = authorizeCriteria(input, 'criteria.prepare')
  const item = requirePortItem(input.registryDir, input.itemId)
  const current = assertRevision(item, input.expectedRevision)
  const validationOnly = authorization?.validationOnly === true || input.validationOnly === true
  if (validationOnly && current !== undefined && current.validationOnly !== true) {
    return item
  }
  const revision = currentRevision(item) + 1
  const draftGateRecord =
    input.gateRecord ??
    (validationOnly && authorization !== null
      ? gateRecordFor(authorization, {
          at: clock(input),
          decision: 'criteria drafted',
          criteriaRevision: revision,
        })
      : undefined)
  const criteria: AcceptanceCriteria = validationOnly
    ? {
        revision,
        entries: input.entries,
        advisorNotes:
          input.advisorNotes === undefined
            ? preservedAdvisorNotesForDraft(current, true)
            : markedValidationNotes(input.advisorNotes, draftGateRecord),
        validationOnly: true,
        ...(draftGateRecord === undefined ? {} : { gateRecord: draftGateRecord }),
      }
    : {
        revision,
        entries: input.entries,
        advisorNotes:
          input.advisorNotes === undefined
            ? preservedAdvisorNotesForDraft(current, false)
            : productionNotes(input.advisorNotes),
      }
  const checked = acceptanceCriteriaSchema.safeParse(criteria)
  if (!checked.success) {
    throw new AtlasError({
      code: ATLAS_CODES.criteriaDraftIncompatible,
      message: `Cannot save the criteria draft for ${item.id}`,
      why: checked.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
      fix: 'Keep the criterion every converted advisor note points at in the draft, or waive or re-dispose those notes on the proof detail first',
      preserved: `the stored criteria (revision ${currentRevision(item)}) are unchanged`,
    })
  }
  return write(
    input,
    item,
    criteria,
    'criteria.drafted',
    actorFor(input, authorization),
    {
      revision: criteria.revision,
      entries: criteria.entries.length,
      advisorNotes: criteria.advisorNotes.length,
    },
    {
      authorization: authorization ?? undefined,
      decision: 'criteria drafted',
      criteriaRevision: criteria.revision,
    },
  )
}

export interface AttachAdvisorNotesInput extends CriteriaWriteOptions {
  /** Notes as an advisor proposal carries them: id, text, optional evidence. */
  notes: ReadonlyArray<{ id: string; text: string; evidence?: string[] | undefined }>
  /** Override marking for completion of a recorded validation decision. */
  validationOnly?: boolean | undefined
  gateRecord?: GateRecord | undefined
}

/**
 * Attach advisor proposal notes to the item criteria. Notes whose id is
 * already attached are skipped, so attaching twice writes nothing the
 * second time. Attaching new notes moves to a new revision.
 */
export function attachAdvisorNotes(input: AttachAdvisorNotesInput): PortItem {
  const authorization = authorizeCriteria(input, 'criteria.prepare')
  const item = requirePortItem(input.registryDir, input.itemId)
  const current = assertRevision(item, input.expectedRevision)
  const validationOnly = authorization?.validationOnly === true || input.validationOnly === true
  const nextRevision = currentRevision(item) + 1
  const gateRecord =
    input.gateRecord ??
    (validationOnly && authorization !== null
      ? gateRecordFor(authorization, {
          at: clock(input),
          decision: 'advisor notes attached',
          criteriaRevision: nextRevision,
        })
      : undefined)
  if (current === undefined) {
    // Notes attach onto a draft; with no criteria there is nothing to attach to.
    return saveCriteriaDraft({
      ...input,
      entries: [],
      advisorNotes: input.notes.map((note) => ({
        id: note.id,
        text: note.text,
        ...(note.evidence === undefined ? {} : { evidence: [...note.evidence] }),
        ...(validationOnly
          ? {
              validationOnly: true,
              ...(gateRecord === undefined ? {} : { gateRecord }),
            }
          : {}),
      })),
      ...(validationOnly ? { validationOnly: true } : {}),
      ...(gateRecord === undefined ? {} : { gateRecord }),
    })
  }
  if (validationOnly && current.validationOnly !== true) {
    // Production criteria stay immutable to validation: store validation notes
    // in a marked overlay without touching revision, entries, notes or approval.
    const known = new Set([
      ...current.advisorNotes.map((note) => note.id),
      ...(current.validationAdvisorNotes ?? []).map((note) => note.id),
    ])
    const fresh = input.notes.filter((note) => !known.has(note.id))
    if (fresh.length === 0) return item
    const marked = markedValidationNotes(fresh, gateRecord)
    const criteria: AcceptanceCriteria = {
      ...current,
      validationAdvisorNotes: [...(current.validationAdvisorNotes ?? []), ...marked],
    }
    return write(
      input,
      item,
      criteria,
      'criteria.advisorNotesAttached',
      actorFor(input, authorization),
      { revision: current.revision, attached: fresh.map((note) => note.id) },
      {
        authorization: authorization ?? undefined,
        decision: 'advisor notes attached',
        criteriaRevision: current.revision,
      },
    )
  }
  const allIds = new Set([
    ...current.advisorNotes.map((note) => note.id),
    ...(current.validationAdvisorNotes ?? []).map((note) => note.id),
  ])
  const productionIds = new Set(
    current.advisorNotes
      .filter((note) => !isValidationOnlyAttribution(note))
      .map((note) => note.id),
  )
  const fresh = input.notes
    .filter((note) => (validationOnly ? !allIds.has(note.id) : !productionIds.has(note.id)))
    .map((note) => ({
      id: note.id,
      text: note.text,
      ...(note.evidence === undefined ? {} : { evidence: [...note.evidence] }),
      ...(validationOnly
        ? {
            validationOnly: true,
            ...(gateRecord === undefined ? {} : { gateRecord }),
          }
        : {}),
    }))
  // Already attached: keep the revision and every disposition as they are.
  if (fresh.length === 0) return item
  const criteria: AcceptanceCriteria = validationOnly
    ? {
        ...current,
        revision: current.revision + 1,
        entries: current.entries,
        advisorNotes: [...current.advisorNotes, ...fresh],
        validationOnly: true,
        ...(gateRecord === undefined ? {} : { gateRecord }),
      }
    : {
        revision: current.revision + 1,
        entries: current.entries,
        advisorNotes: [...productionNotes(current.advisorNotes), ...fresh],
      }
  return write(
    input,
    item,
    criteria,
    'criteria.advisorNotesAttached',
    actorFor(input, authorization),
    {
      revision: criteria.revision,
      attached: fresh.map((note) => note.id),
    },
    {
      authorization: authorization ?? undefined,
      decision: 'advisor notes attached',
      criteriaRevision: criteria.revision,
    },
  )
}

function withDisposition(
  input: CriteriaWriteOptions,
  noteId: string,
  disposition: NonNullable<AdvisorNote['disposition']>,
  kind: string,
  mutate: (criteria: AcceptanceCriteria) => AcceptanceCriteria,
  authorization: Authorization | null = null,
): PortItem {
  const item = requirePortItem(input.registryDir, input.itemId)
  const current = assertRevision(item, input.expectedRevision)
  if (current === undefined) throw criteriaMissing(item)
  const validationOnly = authorization?.validationOnly === true
  const inAdvisorNotes = current.advisorNotes.some((note) => note.id === noteId)
  const inValidationOverlay = (current.validationAdvisorNotes ?? []).some(
    (note) => note.id === noteId,
  )
  if (!inAdvisorNotes && !(validationOnly && inValidationOverlay)) {
    throw noteUnknown(input.itemId, noteId)
  }
  if (validationOnly && current.validationOnly !== true) {
    const overlayIndex = (current.validationAdvisorNotes ?? []).findIndex(
      (note) => note.id === noteId,
    )
    if (overlayIndex < 0) return item
    const overlay = [...(current.validationAdvisorNotes ?? [])]
    overlay[overlayIndex] = { ...(overlay[overlayIndex] as AdvisorNote), disposition }
    const criteria: AcceptanceCriteria = { ...current, validationAdvisorNotes: overlay }
    return write(
      input,
      item,
      criteria,
      kind,
      disposition.by,
      {
        revision: current.revision,
        note: noteId,
        disposition: disposition.kind,
        by: disposition.by,
        at: disposition.at,
        ...(disposition.kind === 'converted' ? { criterion: disposition.criterionId } : {}),
        ...(disposition.gateRecord === undefined ? {} : { gateRecord: disposition.gateRecord }),
      },
      {
        authorization: authorization ?? undefined,
        decision: `advisor note ${disposition.kind}`,
        criteriaRevision: current.revision,
      },
    )
  }
  const staged = mutate(current)
  const updatedNotes = staged.advisorNotes.map((note) =>
    note.id === noteId ? { ...note, disposition } : note,
  )
  const criteria: AcceptanceCriteria = validationOnly
    ? {
        ...staged,
        revision: current.revision + 1,
        entries: staged.entries,
        advisorNotes: updatedNotes,
        validationOnly: true,
      }
    : {
        revision: current.revision + 1,
        entries: staged.entries,
        advisorNotes: updatedNotes.filter((note) => !isValidationOnlyAttribution(note)),
      }
  return write(
    input,
    item,
    criteria,
    kind,
    disposition.by,
    {
      revision: criteria.revision,
      note: noteId,
      disposition: disposition.kind,
      by: disposition.by,
      at: disposition.at,
      ...(disposition.kind === 'converted' ? { criterion: disposition.criterionId } : {}),
      ...(disposition.gateRecord === undefined ? {} : { gateRecord: disposition.gateRecord }),
    },
    {
      authorization: authorization ?? undefined,
      decision: `advisor note ${disposition.kind}`,
      criteriaRevision: criteria.revision,
    },
  )
}

export interface WaiveAdvisorNoteInput extends CriteriaWriteOptions {
  noteId: string
  by: string
  reason?: string | undefined
}

/** Waive one advisor note by the owner, recorded with by, at and any reason. */
export function waiveAdvisorNote(input: WaiveAdvisorNoteInput): PortItem {
  const authorization = authorizeCriteria(input, 'criteria.disposition', input.by)
  const at = clock(input)
  const gateRecord: GateRecord | undefined =
    authorization === null
      ? undefined
      : gateRecordFor(authorization, {
          at,
          decision: 'advisor note waived',
          ...(input.expectedRevision === undefined
            ? {}
            : { criteriaRevision: input.expectedRevision + 1 }),
        })
  return withDisposition(
    input,
    input.noteId,
    {
      kind: 'waived',
      by: input.by,
      at,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(gateRecord === undefined ? {} : { gateRecord }),
    },
    'criteria.waived',
    (criteria) => ({ ...criteria, approval: undefined }),
    authorization,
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
  const authorization = authorizeCriteria(input, 'criteria.disposition', input.by)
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
  const gateRecord: GateRecord | undefined =
    authorization === null
      ? undefined
      : gateRecordFor(authorization, {
          at,
          decision: 'advisor note converted',
          ...(input.expectedRevision === undefined
            ? {}
            : { criteriaRevision: input.expectedRevision + 1 }),
        })
  return withDisposition(
    input,
    input.noteId,
    {
      kind: 'converted',
      criterionId,
      by: input.by,
      at,
      ...(gateRecord === undefined ? {} : { gateRecord }),
    },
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
    authorization,
  )
}

export interface ApproveCriteriaInput extends CriteriaWriteOptions {
  by: string
}

/** The approval blockers: every gate blocker except the approval ones. */
function approvalBlockers(criteria: AcceptanceCriteria, validation: boolean): string[] {
  return criteriaPrerequisiteBlockers(criteria, { validation })
}

/**
 * Approve the current criteria revision, recording revision and approver.
 * Refused while any advisor note is undisposed (the reason names the note)
 * or any other gate rule fails, and refused for a stale revision with the
 * newer text kept. Approving an already-approved revision is a no-op that
 * returns the item unchanged.
 */
export function approveCriteria(input: ApproveCriteriaInput): PortItem {
  const authorization = authorizeCriteria(input, 'criteria.approve', input.by)
  const item = requirePortItem(input.registryDir, input.itemId)
  const current = assertRevision(item, input.expectedRevision)
  if (current === undefined) throw criteriaMissing(item)
  const validationOnly = authorization?.validationOnly === true
  if (validationOnly && current.validationOnly !== true) {
    // A validation simulation never rewrites production criteria or its approval.
    return item
  }
  const blockers = approvalBlockers(current, validationOnly)
  if (blockers.length > 0) {
    throw new AtlasError({
      code: ATLAS_CODES.criteriaGateBlocked,
      message: `Criteria gate refuses approval for ${item.id} revision ${current.revision}: ${blockers.join('; ')}`,
      why: blockers.join('; '),
      fix: 'Convert or waive each named advisor note, record the missing criteria, then approve again',
      preserved: `the criteria (revision ${current.revision}) are unchanged, with no approval recorded`,
    })
  }
  if (
    current.approval?.revision === current.revision &&
    gateRecordRefusalReason(current.approval.gateRecord, 'criteria approval', {
      validation: validationOnly,
    }) === undefined
  ) {
    return item
  }
  const at = clock(input)
  const gateRecord: GateRecord | undefined =
    authorization === null
      ? undefined
      : gateRecordFor(authorization, {
          at,
          decision: 'criteria approved',
          criteriaRevision: current.revision,
        })
  const approval = {
    revision: current.revision,
    by: input.by,
    at,
    ...(gateRecord === undefined ? {} : { gateRecord }),
  }
  const criteria: AcceptanceCriteria = validationOnly
    ? { ...current, approval }
    : {
        revision: current.revision,
        entries: current.entries,
        advisorNotes: productionNotes(current.advisorNotes),
        approval,
      }
  return write(
    input,
    item,
    criteria,
    'criteria.approved',
    input.by,
    {
      revision: current.revision,
      by: input.by,
      at,
      ...(gateRecord === undefined ? {} : { gateRecord }),
    },
    {
      authorization: authorization ?? undefined,
      decision: 'criteria approved',
      criteriaRevision: current.revision,
    },
  )
}
