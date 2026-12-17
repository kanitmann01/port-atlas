import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  ChecklistEntry,
  ChecklistRecord,
  PortItem,
  TicketRef,
} from '../../shared/contracts.ts'
import { checklistRecordSchema } from '../../shared/contracts.ts'
import { asJson } from '../../shared/json.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { EventLog } from '../events/log.ts'
import { isValidationWorkspace } from '../identity/store.ts'
import { loadQueueRecord, loadQueueRecordForActor } from '../queue/store.ts'
import { loadPortItems, requirePortItem } from '../registry/items.ts'
import { writeJsonAtomic } from '../registry/write.ts'
import { checklistDepthMap, checklistTreeOrder } from './tree.ts'

/**
 * The checklist store (ticket #74): one tracked record per entry in
 * `registry/checklist.json`, the single-file pattern the queue record
 * (`registry/queue.json`) established. Entries form a tree through
 * `parentId`, carry a snapshot of the linked item's criteria revision and
 * derived `doneWhen`, and bump their own `rev` on every write.
 *
 * Ticking is proof-backed, never free text alone. An item-linked entry
 * ticks only when the caller is the agent holding that item's job sheet
 * (the board return rule), supplies a proof reference the item's proof
 * record actually carries (a behaviour check evidence pointer or a tier
 * pointer), and names both the current entry revision and the current
 * criteria revision. Every refusal writes nothing, and a tick never writes
 * the item, so no owner approval field can be set by ticking. An entry
 * with no linked item cannot tick at all: link it to an item first. Tree
 * edits (add, rename, nest, remove, link) check the
 * expected entry revision and keep the newer value on a stale write.
 * Pasting a list (ticket #22) previews one entry per non-empty line
 * with its stable id, then confirms through the same add writer under
 * a whole-checklist digest guard, so a confirm against a checklist
 * that changed since the preview writes nothing.
 */

/** The tracked checklist file inside the registry folder. */
export const CHECKLIST_FILE = 'checklist.json'
/** Isolated validation-simulation checklist file; production views never read it. */
export const CHECKLIST_VALIDATION_FILE = 'checklist.validation.json'

export interface ChecklistWriteOptions {
  registryDir: string
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
  /** Who is recorded as the actor; defaults to `owner`. */
  by?: string | undefined
}

function clock(options: ChecklistWriteOptions): string {
  return (options.now ?? (() => new Date()))().toISOString()
}

function actorOf(options: ChecklistWriteOptions): string {
  return options.by?.trim() ? options.by : 'owner'
}

function eventLogFor(options: ChecklistWriteOptions): EventLog {
  return options.eventLog ?? new EventLog(join(options.registryDir, 'events.jsonl'))
}

function record(
  options: ChecklistWriteOptions,
  kind: string,
  subjectId: string,
  after: Record<string, unknown>,
): void {
  const validationOnly = isValidationWorkspace(options.registryDir)
  eventLogFor(options).append({
    kind,
    subjectId,
    actor: actorOf(options),
    ...(validationOnly
      ? { validationOnly: true, workspaceClassification: 'validation' as const }
      : {}),
    time: clock(options),
    after: asJson(after),
  })
}

function checklistPath(registryDir: string): string {
  return join(
    registryDir,
    isValidationWorkspace(registryDir) ? CHECKLIST_VALIDATION_FILE : CHECKLIST_FILE,
  )
}

/**
 * The tracked checklist record. A missing file is an empty checklist, not
 * an error; a corrupt or schema-breaking file is refused by name.
 */
export function loadChecklistRecord(registryDir: string): ChecklistRecord {
  const path = checklistPath(registryDir)
  if (!existsSync(path)) return { schemaVersion: 1, entries: [] }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new AtlasError({
      code: ATLAS_CODES.checklistInvalid,
      message: `Checklist file ${CHECKLIST_FILE} is not valid JSON`,
      why: `${path} could not be parsed`,
      fix: 'Fix the JSON in the checklist file, or remove it to start with an empty checklist',
      preserved: 'nothing was changed',
    })
  }
  const parsed = checklistRecordSchema.safeParse(raw)
  if (!parsed.success) {
    const why = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ')
    throw new AtlasError({
      code: ATLAS_CODES.checklistInvalid,
      message: `Checklist file ${CHECKLIST_FILE} does not match the checklist schema`,
      why,
      fix: 'Fix the checklist file so it matches the checklist schema, or remove it',
      preserved: 'nothing was changed',
    })
  }
  return parsed.data
}

export function saveChecklistRecord(registryDir: string, value: ChecklistRecord): ChecklistRecord {
  const validated = checklistRecordSchema.parse(value)
  writeJsonAtomic(checklistPath(registryDir), asJson(validated))
  return validated
}

function entryUnknown(entryId: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.checklistEntryUnknown,
    message: `No checklist entry ${entryId}`,
    why: `the checklist record carries no entry with id ${entryId}`,
    fix: 'List the checklist first, then retry with an entry id it carries',
    preserved: 'the checklist is unchanged',
  })
}

function requireEntry(value: ChecklistRecord, entryId: string): ChecklistEntry {
  const entry = value.entries.find((candidate) => candidate.id === entryId)
  if (entry === undefined) throw entryUnknown(entryId)
  return entry
}

/** One entry by id, or null when the checklist carries no such entry. */
export function findChecklistEntry(registryDir: string, entryId: string): ChecklistEntry | null {
  return loadChecklistRecord(registryDir).entries.find((entry) => entry.id === entryId) ?? null
}

/** Refuse a write whose expected entry revision is not the stored revision. */
function assertEntryRevision(entry: ChecklistEntry, expectedRevision: number): void {
  if (expectedRevision === entry.rev) return
  throw new AtlasError({
    code: ATLAS_CODES.checklistStaleRevision,
    message: `Entry ${entry.id} is at revision ${entry.rev}, not revision ${expectedRevision}`,
    why: `the stored entry is at revision ${entry.rev}, so the text this write was based on is stale`,
    fix: `Read revision ${entry.rev} of the entry, then retry against it`,
    preserved: `the newer entry (revision ${entry.rev}) is unchanged`,
  })
}

function requireTitle(title: string): string {
  const trimmed = title.trim()
  if (trimmed === '') {
    throw new AtlasError({
      code: ATLAS_CODES.usage,
      message: 'A checklist entry needs a title',
      why: 'the title was empty',
      fix: 'Retry with a non-empty title',
      preserved: 'the checklist is unchanged',
    })
  }
  return trimmed
}

/** A stable id from a title: slug letters and digits, suffixed until unique. */
function newEntryId(title: string, taken: ReadonlySet<string>): string {
  const slug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'entry'
  if (!taken.has(slug)) return slug
  let suffix = 2
  while (taken.has(`${slug}-${suffix}`)) suffix += 1
  return `${slug}-${suffix}`
}

/** The `doneWhen` a linked item's current criteria imply: each expected behaviour. */
function doneWhenOf(item: PortItem | null): string {
  if (item?.criteria === undefined) return ''
  return item.criteria.entries.map((entry) => entry.expectedBehaviour).join('; ')
}

function criteriaRevisionOf(item: PortItem | null): number {
  return item?.criteria?.revision ?? 0
}

/**
 * Every evidence pointer a proof record carries: behaviour check evidence
 * plus tier source and target pointers. A tick's proof reference must be
 * one of these, so a tick cannot cite proof the item does not have.
 */
export function proofRefsOf(item: PortItem): string[] {
  if (item.proof === undefined) return []
  const refs = new Set<string>()
  for (const check of item.proof.behaviourChecks) refs.add(check.evidence)
  for (const tier of item.proof.tiers) {
    refs.add(tier.sourcePointer)
    if (tier.targetPointer !== undefined) refs.add(tier.targetPointer)
  }
  return [...refs]
}

function parentInvalid(entryId: string, parentId: string, why: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.checklistParentInvalid,
    message: `Entry ${entryId} cannot sit under ${parentId} (itself or a descendant)`,
    why,
    fix: 'Pick a different parent entry, or nest at the root',
    preserved: 'the checklist is unchanged',
  })
}

function assertParentAllowed(value: ChecklistRecord, entryId: string, parentId: string): void {
  const byId = new Map(value.entries.map((entry) => [entry.id, entry]))
  if (!byId.has(parentId)) {
    throw parentInvalid(entryId, parentId, `there is no entry ${parentId} to nest under`)
  }
  let cursor: string | undefined = parentId
  while (cursor !== undefined) {
    if (cursor === entryId) {
      throw parentInvalid(
        entryId,
        parentId,
        'the new parent is the entry itself or one of its descendants, so nesting there would cycle',
      )
    }
    cursor = byId.get(cursor)?.parentId
  }
}

export interface AddChecklistEntryInput extends ChecklistWriteOptions {
  title: string
  parentId?: string | undefined
  itemId?: string | undefined
  ticket?: TicketRef | undefined
  /** An explicit stable id; defaults to one derived from the title. */
  id?: string | undefined
}

/**
 * Add one entry. Link fields are validated (the item must exist, the
 * parent must exist) and the criteria snapshot is derived from the item.
 */
export function addChecklistEntry(input: AddChecklistEntryInput): ChecklistEntry {
  const title = requireTitle(input.title)
  const value = loadChecklistRecord(input.registryDir)
  const item = input.itemId === undefined ? null : requirePortItem(input.registryDir, input.itemId)
  if (input.parentId !== undefined) {
    const taken = new Set(value.entries.map((entry) => entry.id))
    const provisional = input.id?.trim() || newEntryId(title, taken)
    assertParentAllowed(value, provisional, input.parentId)
  }
  const taken = new Set(value.entries.map((entry) => entry.id))
  const requested = input.id?.trim()
  const id = requested ? requested : newEntryId(title, taken)
  if (requested && taken.has(requested)) {
    throw new AtlasError({
      code: ATLAS_CODES.checklistInvalid,
      message: `Checklist entry id ${id} is already in use`,
      why: `the checklist already carries an entry ${id}, and ids are stable and unique`,
      fix: 'Retry with a different id, or omit the id to have one derived from the title',
      preserved: 'the checklist is unchanged',
    })
  }
  const entry: ChecklistEntry = {
    id,
    title,
    ...(input.parentId === undefined ? {} : { parentId: input.parentId }),
    ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
    ...(input.ticket === undefined ? {} : { ticket: input.ticket }),
    criteriaRevision: criteriaRevisionOf(item),
    doneWhen: doneWhenOf(item),
    status: 'open',
    rev: 1,
  }
  saveChecklistRecord(input.registryDir, { schemaVersion: 1, entries: [...value.entries, entry] })
  record(input, 'checklist.added', entry.id, {
    title: entry.title,
    itemId: entry.itemId ?? null,
    parentId: entry.parentId ?? null,
  })
  return entry
}

/**
 * Parse pasted text into entry titles (ticket #22): one title per
 * non-empty line, in paste order. Leading and trailing whitespace is
 * trimmed, so indentation never nests: every pasted line becomes a root
 * entry. A leading bullet (`-`, `*` or `•`), a leading number (`1.` or
 * `1)`) and a leading task checkbox (`[ ]`, `[x]` or `[X]`, after a
 * bullet or on its own) are stripped when followed by text; the screen
 * copy states exactly this. A checked box never ticks the new entry:
 * pasted entries always start open with no proof reference. Duplicate
 * lines are kept as separate entries; their ids are suffixed until
 * unique when the preview allocates them.
 */
export function parseChecklistPaste(text: string): string[] {
  const titles: string[] = []
  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine
      .trim()
      .replace(/^(?:[-*•]\s+|\d+[.)]\s+|\[(?:\s|x|X)\]\s+)/, '')
      .replace(/^\[(?:\s|x|X)\]\s+/, '')
      .trim()
    if (line !== '') titles.push(line)
  }
  return titles
}

/**
 * A whole-checklist revision guard for paste confirm (ticket #22): a
 * digest over each entry's id, revision, title, parent, item link and
 * status, in record order. Any edit to the checklist between preview
 * and confirm changes the digest, so a stale confirm is refused and
 * writes nothing rather than landing on a checklist the owner did not
 * preview.
 */
function checklistDigest(value: ChecklistRecord): string {
  const canonical = value.entries.map((entry) => [
    entry.id,
    entry.rev,
    entry.title,
    entry.parentId ?? null,
    entry.itemId ?? null,
    entry.status,
  ])
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

/** One previewed pasted entry: the title and the stable id it will carry. */
export interface ChecklistPastePreviewEntry {
  id: string
  title: string
}

/** The paste preview: one entry per non-empty pasted line, plus the guard. */
export interface ChecklistPastePreview {
  entries: ChecklistPastePreviewEntry[]
  /** The checklist digest at preview time; confirm must present it back. */
  checklistRevision: string
}

function pasteIdsFor(titles: readonly string[], taken: Set<string>): ChecklistPastePreviewEntry[] {
  return titles.map((title) => {
    const id = newEntryId(title, taken)
    taken.add(id)
    return { id, title }
  })
}

/**
 * Preview a paste (ticket #22): parse the text and allocate the stable
 * id each line will carry, against the current checklist plus the lines
 * ahead of it (so duplicate titles receive suffixed ids). Reads only:
 * the preview writes neither the record nor the event log, and an
 * empty paste previews as no entries.
 */
export function previewChecklistPaste(input: {
  registryDir: string
  text: string
}): ChecklistPastePreview {
  const value = loadChecklistRecord(input.registryDir)
  const taken = new Set(value.entries.map((entry) => entry.id))
  return {
    entries: pasteIdsFor(parseChecklistPaste(input.text), taken),
    checklistRevision: checklistDigest(value),
  }
}

export interface ConfirmChecklistPasteInput extends ChecklistWriteOptions {
  /** The previewed entries, in order, as previewChecklistPaste returned them. */
  entries: readonly ChecklistPastePreviewEntry[]
  /** The checklist digest the preview carried. */
  expectedChecklistRevision: string
}

/**
 * Confirm a paste preview (ticket #22): refuse a stale checklist
 * digest, refuse entries that are not the preview of the current
 * checklist (an id or title changed since preview), and only then
 * create every entry through addChecklistEntry in preview order. The
 * check and the creates run in one synchronous pass, so no other write
 * can land between the guard and the entries; a refusal writes
 * nothing. Confirming an empty preview is a no-op that writes nothing.
 * Pasted entries start open, unticked and without proof, like any
 * newly added entry.
 */
export function confirmChecklistPaste(input: ConfirmChecklistPasteInput): ChecklistEntry[] {
  if (input.entries.length === 0) return []
  const value = loadChecklistRecord(input.registryDir)
  const currentDigest = checklistDigest(value)
  if (input.expectedChecklistRevision !== currentDigest) {
    throw new AtlasError({
      code: ATLAS_CODES.checklistStaleRevision,
      message: 'The checklist changed since this paste was previewed',
      why: `the preview was taken at checklist revision ${input.expectedChecklistRevision}, and the checklist is now at revision ${currentDigest}`,
      fix: 'Preview the pasted lines again against the current checklist, then confirm',
      preserved: 'nothing was written: no pasted entry was added',
    })
  }
  const titles = input.entries.map((entry) => requireTitle(entry.title))
  const taken = new Set(value.entries.map((entry) => entry.id))
  const expected = pasteIdsFor(titles, taken)
  const mismatch =
    expected.length !== input.entries.length ||
    expected.some(
      (entry, index) => entry.id !== input.entries[index]?.id || entry.title !== titles[index],
    )
  if (mismatch) {
    throw new AtlasError({
      code: ATLAS_CODES.checklistInvalid,
      message: 'The confirmed entries do not match the paste preview',
      why: 'an id or title in the confirmation differs from the preview of the pasted lines',
      fix: 'Preview the pasted lines again, then confirm the preview unchanged',
      preserved: 'nothing was written: no pasted entry was added',
    })
  }
  return expected.map((entry) =>
    addChecklistEntry({
      registryDir: input.registryDir,
      now: input.now,
      eventLog: input.eventLog,
      by: input.by,
      title: entry.title,
      id: entry.id,
    }),
  )
}

export interface RenameChecklistEntryInput extends ChecklistWriteOptions {
  entryId: string
  title: string
  expectedRevision: number
}

/** Rename one entry; a stale expected revision keeps the newer title. */
export function renameChecklistEntry(input: RenameChecklistEntryInput): ChecklistEntry {
  const title = requireTitle(input.title)
  const value = loadChecklistRecord(input.registryDir)
  const entry = requireEntry(value, input.entryId)
  assertEntryRevision(entry, input.expectedRevision)
  const renamed: ChecklistEntry = { ...entry, title, rev: entry.rev + 1 }
  saveChecklistRecord(input.registryDir, {
    schemaVersion: 1,
    entries: value.entries.map((candidate) => (candidate.id === entry.id ? renamed : candidate)),
  })
  record(input, 'checklist.renamed', entry.id, { title, rev: renamed.rev })
  return renamed
}

export interface MoveChecklistEntryInput extends ChecklistWriteOptions {
  entryId: string
  /** The new parent, or null to nest at the root. */
  parentId: string | null
  expectedRevision: number
}

/** Nest one entry under another (or at the root); cycles are refused. */
export function moveChecklistEntry(input: MoveChecklistEntryInput): ChecklistEntry {
  const value = loadChecklistRecord(input.registryDir)
  const entry = requireEntry(value, input.entryId)
  assertEntryRevision(entry, input.expectedRevision)
  if (input.parentId !== null) assertParentAllowed(value, entry.id, input.parentId)
  const moved: ChecklistEntry = {
    ...entry,
    parentId: input.parentId ?? undefined,
    rev: entry.rev + 1,
  }
  saveChecklistRecord(input.registryDir, {
    schemaVersion: 1,
    entries: value.entries.map((candidate) => (candidate.id === entry.id ? moved : candidate)),
  })
  record(input, 'checklist.moved', entry.id, {
    parentId: input.parentId,
    rev: moved.rev,
  })
  return moved
}

export interface RemoveChecklistEntryInput extends ChecklistWriteOptions {
  entryId: string
  expectedRevision: number
}

/**
 * Remove one entry. Its children are promoted to the root (their revision
 * bumps, since their parent changed) rather than deleted with it.
 */
export function removeChecklistEntry(input: RemoveChecklistEntryInput): void {
  const value = loadChecklistRecord(input.registryDir)
  const entry = requireEntry(value, input.entryId)
  assertEntryRevision(entry, input.expectedRevision)
  const entries = value.entries
    .filter((candidate) => candidate.id !== entry.id)
    .map((candidate) =>
      candidate.parentId === entry.id
        ? { ...candidate, parentId: undefined, rev: candidate.rev + 1 }
        : candidate,
    )
  saveChecklistRecord(input.registryDir, { schemaVersion: 1, entries })
  record(input, 'checklist.removed', entry.id, { title: entry.title, rev: entry.rev })
}

export interface LinkChecklistEntryInput extends ChecklistWriteOptions {
  entryId: string
  /** The item to link, null to clear it; omitted keeps the current link. */
  itemId?: string | null | undefined
  /** The ticket to link, null to clear it; omitted keeps the current link. */
  ticket?: TicketRef | null | undefined
  expectedRevision: number
}

/**
 * Link (or unlink) an entry to an item and/or a ticket. Linking to an item
 * refreshes the criteria revision and `doneWhen` snapshot from that item;
 * unlinking clears both.
 */
export function linkChecklistEntry(input: LinkChecklistEntryInput): ChecklistEntry {
  const value = loadChecklistRecord(input.registryDir)
  const entry = requireEntry(value, input.entryId)
  assertEntryRevision(entry, input.expectedRevision)
  const itemId = input.itemId === undefined ? entry.itemId : (input.itemId ?? undefined)
  const item = itemId === undefined ? null : requirePortItem(input.registryDir, itemId)
  const ticket = input.ticket === undefined ? entry.ticket : (input.ticket ?? undefined)
  const linked: ChecklistEntry = {
    ...entry,
    itemId,
    ticket,
    criteriaRevision: criteriaRevisionOf(item),
    doneWhen: doneWhenOf(item),
    rev: entry.rev + 1,
  }
  saveChecklistRecord(input.registryDir, {
    schemaVersion: 1,
    entries: value.entries.map((candidate) => (candidate.id === entry.id ? linked : candidate)),
  })
  record(input, 'checklist.linked', entry.id, {
    itemId: itemId ?? null,
    ticket: ticket ?? null,
    criteriaRevision: linked.criteriaRevision,
    rev: linked.rev,
  })
  return linked
}

export interface TickChecklistEntryInput extends ChecklistWriteOptions {
  entryId: string
  /** The ticking identity; for an item-linked entry, the job sheet holder. */
  by: string
  /** The proof reference: a pointer the linked item's proof record carries. */
  proofRef: string
  /** The entry revision the caller read. */
  expectedRevision: number
  /** The criteria revision the caller read for the linked item. */
  expectedCriteriaRevision: number
}

/**
 * Tick one entry on proof. Refusals write nothing: a stale entry or
 * criteria revision keeps the newer value, a missing or unmatched proof
 * reference ticks nothing, and an item-linked tick from anyone but the
 * holding agent is refused, consistent with the board return rule. The
 * tick writes only the checklist record and its event, never the item, so
 * no owner approval field can be set through ticking.
 */
export function tickChecklistEntry(input: TickChecklistEntryInput): ChecklistEntry {
  const by = input.by.trim()
  if (by === '') {
    throw new AtlasError({
      code: ATLAS_CODES.usage,
      message: 'A tick needs the ticking identity',
      why: 'the by field was empty',
      fix: 'Retry with the identity that holds the job sheet (or the owner, for an unlinked entry)',
      preserved: 'the checklist is unchanged',
    })
  }
  const value = loadChecklistRecord(input.registryDir)
  const entry = requireEntry(value, input.entryId)
  assertEntryRevision(entry, input.expectedRevision)
  if (entry.status === 'done') {
    throw new AtlasError({
      code: ATLAS_CODES.checklistAlreadyDone,
      message: `Entry ${entry.id} is already done`,
      why: `it was ticked against proof "${entry.proofRef ?? '(none recorded)'}" at revision ${entry.rev}`,
      fix: 'Leave the recorded tick as it is',
      preserved: 'the checklist is unchanged',
    })
  }
  if (entry.itemId === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.checklistLinkRequired,
      message: `Entry ${entry.id} cannot be ticked: it is not linked to an item`,
      why: 'a tick needs a linked item with a holder and a proof record (link-required)',
      fix: 'Link the entry to its port item first, then tick as the holding agent on proof from that item',
      preserved: 'the checklist is unchanged, with nothing ticked',
    })
  }
  const proofRef = input.proofRef.trim()
  if (proofRef === '') {
    throw new AtlasError({
      code: ATLAS_CODES.checklistProofRequired,
      message: `Entry ${entry.id} cannot be ticked without proof`,
      why: 'a tick needs a proof reference: evidence the work was checked',
      fix:
        entry.itemId === undefined
          ? 'Name the proof reference (a test run, a manual record), then tick again'
          : 'Name a proof reference the item proof record carries, then tick again',
      preserved: 'the checklist is unchanged',
    })
  }
  let item: PortItem | undefined
  if (entry.itemId !== undefined) {
    item = requirePortItem(input.registryDir, entry.itemId)
    const currentCriteriaRevision = criteriaRevisionOf(item)
    if (
      input.expectedCriteriaRevision !== currentCriteriaRevision ||
      input.expectedCriteriaRevision !== entry.criteriaRevision
    ) {
      throw new AtlasError({
        code: ATLAS_CODES.checklistStaleRevision,
        message:
          `Criteria for ${item.id} are at revision ${currentCriteriaRevision} ` +
          `(entry snapshot ${entry.criteriaRevision}), not revision ${input.expectedCriteriaRevision}`,
        why: 'the proof was checked against a criteria revision that is no longer current',
        fix: 'Read the current criteria, re-link the entry to refresh its snapshot, then tick again',
        preserved: 'the checklist entry is unchanged',
      })
    }
    const validationSimulation =
      item.validationOnly === true && isValidationWorkspace(input.registryDir)
    const queueRecord = validationSimulation
      ? loadQueueRecordForActor(input.registryDir, { validationOnly: true })
      : loadQueueRecord(input.registryDir)
    const assignment = queueRecord.entries.find((candidate) => candidate.itemId === item?.id)
    if (assignment?.state !== 'assigned' || assignment.assignment === undefined) {
      throw new AtlasError({
        code: ATLAS_CODES.queueNotAssigned,
        message: `Item ${item.id} is not assigned`,
        why: 'only the agent holding the job sheet can tick its checklist entry on proof',
        fix: 'Assign the item first, then tick from the holding agent',
        preserved: 'the checklist is unchanged, with nothing ticked',
      })
    }
    if (assignment.assignment.agentId !== by) {
      throw new AtlasError({
        code: ATLAS_CODES.checklistNotHolder,
        message: `${by} does not hold the job sheet for ${item.id}`,
        why: `the job sheet is held by ${assignment.assignment.agentId}, and only the holder can tick on its proof`,
        fix: 'Tick as the holding agent, or release and reassign the job sheet first',
        preserved: 'the checklist is unchanged, with nothing ticked',
      })
    }
    if (item.proof === undefined) {
      throw new AtlasError({
        code: ATLAS_CODES.boardProofMissing,
        message: `Item ${item.id} has no proof record`,
        why: 'a tick cites proof the item proof record carries, and none is recorded yet',
        fix: 'Read the item back once the assigned agent has returned proof, then tick again',
        preserved: 'the checklist is unchanged, with nothing ticked',
      })
    }
    const refs = proofRefsOf(item)
    if (!refs.includes(proofRef)) {
      throw new AtlasError({
        code: ATLAS_CODES.checklistProofMismatch,
        message: `Proof "${proofRef}" is not in the proof record for ${item.id}`,
        why: `the proof record carries these references: ${refs.join(', ') || '(none)'}`,
        fix: 'Tick with one of the proof references the record carries',
        preserved: 'the checklist is unchanged, with nothing ticked',
      })
    }
  }
  const ticked: ChecklistEntry = {
    ...entry,
    status: 'done',
    proofRef,
    rev: entry.rev + 1,
  }
  saveChecklistRecord(input.registryDir, {
    schemaVersion: 1,
    entries: value.entries.map((candidate) => (candidate.id === entry.id ? ticked : candidate)),
  })
  record({ ...input, by }, 'checklist.ticked', entry.id, {
    by,
    proofRef,
    itemId: entry.itemId ?? null,
    criteriaRevision: entry.criteriaRevision,
    rev: ticked.rev,
  })
  return ticked
}

/** One entry as the operator surfaces show it: tree depth and live item facts. */
export interface ChecklistEntryView extends ChecklistEntry {
  depth: number
  /** The agent holding the linked item's job sheet, or null. */
  assignee: string | null
  /** The linked item's current criteria revision, or null when unlinked. */
  currentCriteriaRevision: number | null
  /** Proof references the linked item's proof record carries. */
  proofRefs: string[]
}

export interface ChecklistView {
  /** Entries in depth-first tree order. */
  entries: ChecklistEntryView[]
  progress: { done: number; total: number }
}

/**
 * The whole checklist in tree order, each entry enriched with its depth and
 * the linked item's live holder, criteria revision and proof references.
 * Reads only: loading the view never writes the store or the event log.
 */
export function loadChecklistView(registryDir: string): ChecklistView {
  const value = loadChecklistRecord(registryDir)
  const items = new Map(loadPortItems(registryDir).map((item) => [item.id, item]))
  const queueRecord = isValidationWorkspace(registryDir)
    ? loadQueueRecordForActor(registryDir, { validationOnly: true })
    : loadQueueRecord(registryDir)
  const assignments = new Map(queueRecord.entries.map((entry) => [entry.itemId, entry]))
  const depths = checklistDepthMap(value.entries)
  const entries = checklistTreeOrder(value.entries).map((entry) => {
    const item = entry.itemId === undefined ? undefined : items.get(entry.itemId)
    const queueEntry = entry.itemId === undefined ? undefined : assignments.get(entry.itemId)
    return {
      ...entry,
      depth: depths.get(entry.id) ?? 0,
      assignee: queueEntry?.state === 'assigned' ? (queueEntry.assignment?.agentId ?? null) : null,
      currentCriteriaRevision: item === undefined ? null : criteriaRevisionOf(item),
      proofRefs: item === undefined ? [] : proofRefsOf(item),
    }
  })
  return {
    entries,
    progress: {
      done: value.entries.filter((entry) => entry.status === 'done').length,
      total: value.entries.length,
    },
  }
}

/** The live checklist entry for one id in view shape, or null. */
export function findChecklistEntryView(
  registryDir: string,
  entryId: string,
): ChecklistEntryView | null {
  return loadChecklistView(registryDir).entries.find((entry) => entry.id === entryId) ?? null
}
