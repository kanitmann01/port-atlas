import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import type {
  JobSheet,
  PortItem,
  QueueAssignment,
  QueueEntry,
  QueueRecord,
} from '../../shared/contracts.ts'
import { queueRecordSchema } from '../../shared/contracts.ts'
import { asJson } from '../../shared/json.ts'
import { isProofVerifiedDone } from '../board/derive.ts'
import { registryProofContextForItems } from '../board/registry-blockers.ts'
import { criteriaGate } from '../criteria/gate.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { EventLog } from '../events/log.ts'
import {
  type Authorization,
  assertNotVerifierIdentity,
  authorizeAction,
  eventIdentityFields,
  gateRecordFor,
  loadIdentityStore,
  type ResolvedIdentity,
} from '../identity/store.ts'
import { isValidationSimulationItem, loadPortItems, requirePortItem } from '../registry/items.ts'
import { writeJsonAtomic } from '../registry/write.ts'
import { isSkippedByEngineRules } from '../status/engine.ts'
import { assertExecutionTargetAllowed, buildJobSheet } from './job-sheet.ts'
import { isQueueReady, orderQueuedItems, type QueueBlocker, queueBlockers } from './ordering.ts'

/**
 * The queue store (ticket #71). The tracked record is one file,
 * `registry/queue.json`: every queued item carries its immutable job
 * sheet snapshot (revisioned: a criteria change while waiting generates
 * the next revision; a sheet already handed out never changes under its
 * holder) and, while assigned, the assignment record. Assignment here is
 * a claim and hand-off record: this module launches no coding agent, and
 * the hand-off (job sheet, agent, target) is exactly what a preview
 * returns without writing anything. The D24 hand-off boundary (ticket
 * #149) is extended in one place only: the porting service
 * (`src/core/porting/run-port.ts`) may launch native porting execution for
 * the assignment holder, in an isolated target worktree, consuming this
 * record; claim semantics here are otherwise unchanged. Each assignment
 * records the concurrency limit it was admitted under (ticket #206), and
 * port launch re-checks active assignments against the recorded limit
 * before creating anything (`assertLaunchWithinConcurrencyLimit`).
 */

/** The tracked queue file inside the registry folder. */
export const QUEUE_FILE = 'queue.json'
/** The separate validation-simulation overlay; production queue.json is untouched. */
export const QUEUE_VALIDATION_FILE = 'queue.validation.json'

/** Default cap on simultaneously assigned agents; callers may raise it. */
export const DEFAULT_CONCURRENCY_LIMIT = 1

export interface QueueWriteOptions {
  registryDir: string
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
  /** Bound identity for identity-aware writes; omitted keeps legacy production writes. */
  identity?: string | ResolvedIdentity | undefined
  /** Precomputed authorization from the server layer. */
  authorization?: Authorization | undefined
}

const validationQueueOverlaySchema = z
  .object({
    schemaVersion: z.literal(1),
    entries: z.array(queueRecordSchema.shape.entries.element).default([]),
    removed: z.array(z.string().min(1)).default([]),
  })
  .superRefine((overlay, ctx) => {
    const seen = new Set<string>()
    overlay.entries.forEach((entry, index) => {
      if (seen.has(entry.itemId)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate validation queue entry for ${entry.itemId}`,
          path: ['entries', index, 'itemId'],
        })
      }
      seen.add(entry.itemId)
    })
  })
interface ValidationQueueOverlay {
  schemaVersion: 1
  entries: QueueEntry[]
  removed: string[]
}

function overlayPath(registryDir: string): string {
  return join(registryDir, QUEUE_VALIDATION_FILE)
}

function loadValidationOverlay(registryDir: string): ValidationQueueOverlay {
  const path = overlayPath(registryDir)
  if (!existsSync(path)) return { schemaVersion: 1, entries: [], removed: [] }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new AtlasError({
      code: ATLAS_CODES.queueInvalid,
      message: `Queue validation file ${QUEUE_VALIDATION_FILE} is not valid JSON`,
      why: `${path} could not be parsed`,
      fix: 'Fix the JSON in the validation queue file, or remove it to clear the validation simulation',
      preserved: 'nothing was changed',
    })
  }
  const parsed = validationQueueOverlaySchema.safeParse(raw)
  if (!parsed.success) {
    throw new AtlasError({
      code: ATLAS_CODES.queueInvalid,
      message: `Queue validation file ${QUEUE_VALIDATION_FILE} does not match the queue schema`,
      why: parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
      fix: 'Fix the validation queue file so it matches the queue schema, or remove it',
      preserved: 'nothing was changed',
    })
  }
  return parsed.data
}

function saveValidationOverlay(
  registryDir: string,
  overlay: ValidationQueueOverlay,
): ValidationQueueOverlay {
  const validated = validationQueueOverlaySchema.parse(overlay)
  writeJsonAtomic(overlayPath(registryDir), asJson(validated))
  return validated
}

function upsertValidationEntry(registryDir: string, entry: QueueEntry): void {
  const overlay = loadValidationOverlay(registryDir)
  saveValidationOverlay(registryDir, {
    schemaVersion: 1,
    entries: [...overlay.entries.filter((candidate) => candidate.itemId !== entry.itemId), entry],
    removed: overlay.removed.filter((itemId) => itemId !== entry.itemId),
  })
}

function removeValidationEntry(registryDir: string, itemId: string, baseHasEntry: boolean): void {
  const overlay = loadValidationOverlay(registryDir)
  saveValidationOverlay(registryDir, {
    schemaVersion: 1,
    entries: overlay.entries.filter((candidate) => candidate.itemId !== itemId),
    removed:
      baseHasEntry && !overlay.removed.includes(itemId)
        ? [...overlay.removed, itemId]
        : overlay.removed,
  })
}

function effectiveEntries(
  registryDir: string,
  base: QueueRecord,
  includeValidation: boolean,
): QueueEntry[] {
  if (!includeValidation) return base.entries
  const overlay = loadValidationOverlay(registryDir)
  const removed = new Set(overlay.removed)
  const overrides = new Map(overlay.entries.map((entry) => [entry.itemId, entry]))
  const merged: QueueEntry[] = []
  for (const entry of base.entries) {
    if (removed.has(entry.itemId)) continue
    merged.push(overrides.get(entry.itemId) ?? entry)
    overrides.delete(entry.itemId)
  }
  for (const entry of overrides.values()) {
    if (!removed.has(entry.itemId)) merged.push(entry)
  }
  return merged
}

function isValidationWorkspace(registryDir: string): boolean {
  return loadIdentityStore(registryDir).workspaceClassification === 'validation'
}

function authorizeQueueWrite(
  options: QueueWriteOptions,
  by?: string | undefined,
): Authorization | null {
  if (options.authorization !== undefined) return options.authorization
  if (options.identity === undefined) return null
  const identityId = typeof options.identity === 'string' ? options.identity : options.identity.id
  return authorizeAction({
    registryDir: options.registryDir,
    identity: identityId,
    action: 'item.edit',
    ...(by === undefined ? {} : { by }),
    ...(options.now === undefined ? {} : { now: options.now() }),
  })
}

function queueEntriesForWrite(
  options: QueueWriteOptions,
  authorization: Authorization | null,
): { base: QueueRecord; recordValue: QueueRecord; validationOnly: boolean } {
  const base = loadQueueRecord(options.registryDir)
  const validationOnly = authorization?.validationOnly === true
  const entries = validationOnly ? effectiveEntries(options.registryDir, base, true) : base.entries
  return {
    base,
    recordValue: { schemaVersion: 1, entries },
    validationOnly,
  }
}

function validationMark(
  authorization: Authorization,
  at: string,
  decision: string,
): Pick<QueueEntry, 'validationOnly' | 'gateRecord'> {
  return {
    validationOnly: true,
    gateRecord: gateRecordFor(authorization, { at, decision }),
  }
}

function clock(options: QueueWriteOptions): string {
  return (options.now ?? (() => new Date()))().toISOString()
}

function eventLogFor(options: QueueWriteOptions): EventLog {
  return options.eventLog ?? new EventLog(join(options.registryDir, 'events.jsonl'))
}

function record(
  options: QueueWriteOptions,
  kind: string,
  itemId: string,
  actor: string,
  after: Record<string, unknown>,
  authorization?: Authorization | null,
): void {
  const identityFields =
    authorization === null || authorization === undefined
      ? { actor }
      : eventIdentityFields(authorization, { actor, decision: kind })
  eventLogFor(options).append({
    kind,
    subjectId: itemId,
    ...identityFields,
    time: clock(options),
    after: asJson(after),
  })
}

function queuePath(registryDir: string): string {
  return join(registryDir, QUEUE_FILE)
}

/**
 * The tracked queue record. A missing file is an empty queue, not an
 * error; a corrupt or schema-breaking file is refused by name.
 */
export function loadQueueRecord(registryDir: string): QueueRecord {
  const path = queuePath(registryDir)
  if (!existsSync(path)) return { schemaVersion: 1, entries: [] }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new AtlasError({
      code: ATLAS_CODES.queueInvalid,
      message: `Queue file ${QUEUE_FILE} is not valid JSON`,
      why: `${path} could not be parsed`,
      fix: 'Fix the JSON in the queue file, or remove it to start with an empty queue',
      preserved: 'nothing was changed',
    })
  }
  const parsed = queueRecordSchema.safeParse(raw)
  if (!parsed.success) {
    const why = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ')
    throw new AtlasError({
      code: ATLAS_CODES.queueInvalid,
      message: `Queue file ${QUEUE_FILE} does not match the queue schema`,
      why,
      fix: 'Fix the queue file so it matches the queue schema, or remove it',
      preserved: 'nothing was changed',
    })
  }
  return parsed.data
}

function saveQueueRecord(registryDir: string, recordValue: QueueRecord): QueueRecord {
  const validated = queueRecordSchema.parse(recordValue)
  writeJsonAtomic(queuePath(registryDir), asJson(validated))
  return validated
}

function entryFor(recordValue: QueueRecord, itemId: string): QueueEntry | undefined {
  return recordValue.entries.find((entry) => entry.itemId === itemId)
}

function notQueued(itemId: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.queueNotQueued,
    message: `Item ${itemId} is not queued`,
    why: `the queue record carries no entry for ${itemId}`,
    fix: 'Enqueue the item first, then retry',
    preserved: 'the queue is unchanged',
  })
}

function requireEntry(recordValue: QueueRecord, itemId: string): QueueEntry {
  const entry = entryFor(recordValue, itemId)
  if (entry === undefined) throw notQueued(itemId)
  return entry
}

/** The ancestor item ids of one item, walking parentId links (cycle-safe). */
function ancestorIdsOf(item: PortItem, byId: ReadonlyMap<string, PortItem>): Set<string> {
  const ancestors = new Set<string>()
  let current = item.parentId
  while (current !== undefined && !ancestors.has(current)) {
    ancestors.add(current)
    current = byId.get(current)?.parentId
  }
  return ancestors
}

function overlapText(nodeIds: readonly string[]): string {
  const shown = nodeIds.slice(0, 10).join(', ')
  return nodeIds.length > 10 ? `${shown}, and ${nodeIds.length - 10} more` : shown
}

/**
 * Source-node exclusivity (ticket #146): refuse to queue or assign an item
 * whose source nodes overlap another item that is already on the board
 * (queued waiting or assigned) or proof-verified done, or that stands in
 * an ancestor/descendant relation (via parentId) to such an item. Skipped
 * items release their nodes and block nothing. Here "skipped" means the
 * parts of the engine rules decidable from the item alone (parity
 * replaced, or decision references): the not-planned-ticket rule needs
 * synced ticket facts, which the queue paths do not load (the same known
 * gap as the item-read derivation). The refusal names the conflicting
 * items and the overlapping nodes. Applied at enqueue and again at
 * assign, because the board may have changed between the two.
 */
function assertNoSourceOverlap(
  candidate: PortItem,
  byId: ReadonlyMap<string, PortItem>,
  recordValue: QueueRecord,
  registryDir: string,
): void {
  const allItems = [...byId.values()]
  const proofContext = registryProofContextForItems(registryDir, allItems, {
    validationForItem: (item) => isValidationSimulationItem(registryDir, item),
  })
  const baseSkipOptions = {
    absorptionItems: allItems,
    registryProofBlockersById: proofContext.registryProofBlockersById,
    trustedLegacyQualificationById: proofContext.trustedLegacyQualificationById,
    ownerIdentityId: proofContext.ownerIdentityId,
  }
  if (
    isSkippedByEngineRules(candidate, [], {
      ...baseSkipOptions,
      validation: isValidationSimulationItem(registryDir, candidate),
    })
  )
    return
  const queuedIds = new Set(recordValue.entries.map((entry) => entry.itemId))
  const candidateNodes = new Set(candidate.sourceNodeIds)
  const candidateAncestors = ancestorIdsOf(candidate, byId)
  const conflicts: string[] = []
  const sorted = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  for (const other of sorted) {
    if (other.id === candidate.id) continue
    if (
      isSkippedByEngineRules(other, [], {
        ...baseSkipOptions,
        validation: isValidationSimulationItem(registryDir, other),
      })
    )
      continue
    if (!queuedIds.has(other.id) && !isProofVerifiedDone(other, registryDir)) continue
    const overlap = other.sourceNodeIds.filter((nodeId) => candidateNodes.has(nodeId)).sort()
    const related = candidateAncestors.has(other.id) || ancestorIdsOf(other, byId).has(candidate.id)
    if (overlap.length === 0 && !related) continue
    conflicts.push(
      overlap.length > 0
        ? `${other.id} shares source node${overlap.length === 1 ? '' : 's'} ${overlapText(overlap)}`
        : `${other.id} is in a parent/child relation with ${candidate.id}`,
    )
  }
  if (conflicts.length === 0) return
  const why = conflicts.join('; ')
  throw new AtlasError({
    code: ATLAS_CODES.queueSourceOverlap,
    message: `Item ${candidate.id} cannot proceed: it would duplicate work (${why})`,
    why,
    fix: 'Release the conflicting work first (remove it from the queue, or skip it with a decision reference so it releases its nodes), then retry the enqueue or assignment',
    preserved: 'the queue is unchanged',
  })
}

export interface EnqueueItemInput extends QueueWriteOptions {
  itemId: string
  targetName?: string | undefined
  sourceName?: string | undefined
}

/**
 * Queue one gate-approved item with a fresh job sheet snapshot. Refused
 * while the criteria gate does not pass (the reason names every blocker),
 * while an assigned sheet is outstanding (release it first, so a
 * handed-out sheet never changes), and while its source nodes duplicate
 * work already queued or proof-verified done (`ATLAS_QUEUE_SOURCE_OVERLAP`,
 * ticket #146). Re-enqueueing with unchanged criteria keeps the existing
 * snapshot untouched.
 */
export function enqueueItem(input: EnqueueItemInput): QueueEntry {
  const authorization = authorizeQueueWrite(input)
  const item = requirePortItem(input.registryDir, input.itemId)
  const validation = isValidationSimulationItem(input.registryDir, item)
  const gate = criteriaGate(item.criteria, { validation })
  if (!gate.passes) {
    throw new AtlasError({
      code: ATLAS_CODES.criteriaGateBlocked,
      message: `Cannot queue ${item.id}: the criteria gate does not pass (${gate.blockers.join('; ')})`,
      why: gate.blockers.join('; '),
      fix: 'Record and approve the criteria (converting or waiving every advisor note), then enqueue again',
      preserved: 'the queue is unchanged',
    })
  }
  const { recordValue, validationOnly } = queueEntriesForWrite(input, authorization)
  const existing = entryFor(recordValue, input.itemId)
  if (existing !== undefined && existing.state === 'assigned') {
    throw new AtlasError({
      code: ATLAS_CODES.queueAlreadyAssigned,
      message: `Item ${item.id} is already assigned to ${existing.assignment?.agentId ?? 'an agent'}`,
      why: `its job sheet revision ${existing.jobSheet.revision} is handed out, so it cannot be regenerated under its holder`,
      fix: 'Release the assignment first, then enqueue again',
      preserved: 'the queue and the handed-out job sheet are unchanged',
    })
  }
  assertNoSourceOverlap(item, itemsById(input.registryDir), recordValue, input.registryDir)
  const criteriaRevision = item.criteria?.revision ?? 0
  if (existing !== undefined && existing.jobSheet.criteriaRevision === criteriaRevision) {
    return existing
  }
  const jobSheet = buildJobSheet(item, {
    revision: (existing?.jobSheet.revision ?? 0) + 1,
    generatedAt: clock(input),
    targetName: input.targetName,
    sourceName: input.sourceName,
  })
  const at = clock(input)
  const entry: QueueEntry = {
    itemId: item.id,
    queuedAt: existing?.queuedAt ?? at,
    state: 'waiting',
    jobSheet,
    ...(validationOnly && authorization !== null
      ? validationMark(authorization, at, 'queue enqueued')
      : {}),
  }
  const entries =
    existing === undefined
      ? [...recordValue.entries, entry]
      : recordValue.entries.map((candidate) => (candidate.itemId === item.id ? entry : candidate))
  if (validationOnly) {
    upsertValidationEntry(input.registryDir, entry)
  } else {
    saveQueueRecord(input.registryDir, { schemaVersion: 1, entries })
  }
  record(
    input,
    'queue.enqueued',
    item.id,
    authorization?.identityId ?? 'owner',
    { jobSheetRevision: jobSheet.revision, criteriaRevision },
    authorization,
  )
  return entry
}

export interface RemoveQueuedItemInput extends QueueWriteOptions {
  itemId: string
}

/** Remove a waiting item from the queue. An assigned item must be released first. */
export function removeQueuedItem(input: RemoveQueuedItemInput): void {
  const authorization = authorizeQueueWrite(input)
  const { base, recordValue, validationOnly } = queueEntriesForWrite(input, authorization)
  const entry = requireEntry(recordValue, input.itemId)
  if (entry.state === 'assigned') {
    throw new AtlasError({
      code: ATLAS_CODES.queueAlreadyAssigned,
      message: `Item ${input.itemId} is assigned to ${entry.assignment?.agentId ?? 'an agent'}`,
      why: 'an assigned job sheet is handed out and must be released before the item leaves the queue',
      fix: 'Release the assignment first, then remove the item',
      preserved: 'the queue is unchanged',
    })
  }
  if (validationOnly) {
    removeValidationEntry(
      input.registryDir,
      input.itemId,
      base.entries.some((candidate) => candidate.itemId === input.itemId),
    )
  } else {
    saveQueueRecord(input.registryDir, {
      schemaVersion: 1,
      entries: recordValue.entries.filter((candidate) => candidate.itemId !== input.itemId),
    })
  }
  record(
    input,
    'queue.removed',
    input.itemId,
    authorization?.identityId ?? 'owner',
    { jobSheetRevision: entry.jobSheet.revision },
    authorization,
  )
}

/** One queue entry as the operator surface shows it: readiness included. */
export interface QueueEntryView {
  itemId: string
  queuedAt: string
  state: QueueEntry['state']
  jobSheet: JobSheet
  assignment?: QueueAssignment | undefined
  validationOnly?: boolean | undefined
  gateRecord?: QueueEntry['gateRecord'] | undefined
  ready: boolean
  blockers: QueueBlocker[]
  /** Zero-based position in queue order. */
  position: number
}

export interface QueueView {
  entries: QueueEntryView[]
  concurrencyLimit: number
  activeAssignments: number
}

function itemsById(registryDir: string): Map<string, PortItem> {
  return new Map(loadPortItems(registryDir).map((item) => [item.id, item]))
}

/**
 * The whole queue in queue order, each entry with its live readiness:
 * the criteria gate re-read from the stored item (so a criteria change
 * after enqueue shows as a gate blocker) and dependency readiness from
 * the status engine. Gate and dependency blockers stay distinct kinds.
 */
/**
 * The queue record for a caller that may be a validation simulation:
 * production queue.json only unless the caller is validation-only and the
 * workspace is classified validation, in which case the marked overlay is
 * merged over the production queue. Production callers always read base.
 */
export function loadQueueRecordForActor(
  registryDir: string,
  options: { validationOnly?: boolean | undefined } = {},
): QueueRecord {
  const base = loadQueueRecord(registryDir)
  const includeValidation = options.validationOnly === true && isValidationWorkspace(registryDir)
  return {
    schemaVersion: 1,
    entries: effectiveEntries(registryDir, base, includeValidation),
  }
}

/**
 * The queue record for views: production queue.json, plus the marked
 * validation overlay only while the workspace is classified validation.
 */
export function loadQueueRecordForView(registryDir: string): QueueRecord {
  const base = loadQueueRecord(registryDir)
  return {
    schemaVersion: 1,
    entries: effectiveEntries(registryDir, base, isValidationWorkspace(registryDir)),
  }
}

export function queueView(registryDir: string): QueueView {
  const recordValue = loadQueueRecordForView(registryDir)
  const byId = itemsById(registryDir)
  const queuedItems = recordValue.entries
    .map((entry) => byId.get(entry.itemId))
    .filter((item): item is PortItem => item !== undefined)
  const order = orderQueuedItems(queuedItems)
  const positions = new Map(order.map((itemId, index) => [itemId, index]))
  const views: QueueEntryView[] = recordValue.entries.map((entry) => {
    const item = byId.get(entry.itemId)
    const blockers: QueueBlocker[] =
      item === undefined
        ? [
            {
              kind: 'criteria-gate',
              message: `item ${entry.itemId} is not in the registry items`,
            },
          ]
        : queueBlockers(item, byId, registryDir)
    return {
      itemId: entry.itemId,
      queuedAt: entry.queuedAt,
      state: entry.state,
      jobSheet: entry.jobSheet,
      ...(entry.assignment === undefined ? {} : { assignment: entry.assignment }),
      ...(entry.validationOnly === true ? { validationOnly: true } : {}),
      ...(entry.gateRecord === undefined ? {} : { gateRecord: entry.gateRecord }),
      ready: blockers.length === 0,
      blockers,
      position: positions.get(entry.itemId) ?? Number.MAX_SAFE_INTEGER,
    }
  })
  views.sort((a, b) => a.position - b.position || (a.itemId < b.itemId ? -1 : 1))
  // Renumber missing items after the ordered ones, deterministically.
  views.forEach((view, index) => {
    view.position = index
  })
  return {
    entries: views,
    concurrencyLimit: DEFAULT_CONCURRENCY_LIMIT,
    activeAssignments: recordValue.entries.filter((entry) => entry.state === 'assigned').length,
  }
}

export interface AssignInput extends QueueWriteOptions {
  itemId: string
  agentId: string
  /** The only folder the agent may work in (the target project). */
  targetPath: string
  /** The pinned read-only source checkout the target must stay outside. */
  sourcePath: string
  concurrencyLimit?: number | undefined
}

/** What assignment hands to an agent: the job sheet, the agent, the target. */
export interface QueueHandOff {
  itemId: string
  jobSheet: JobSheet
  agentId: string
  targetPath: string
  sourcePath: string
  sourceAccess: 'pinned-read-only'
  validationOnly?: boolean
}

function assertLimit(limit: number | undefined): number {
  const value = limit ?? DEFAULT_CONCURRENCY_LIMIT
  if (!Number.isInteger(value) || value < 1) {
    throw new AtlasError({
      code: ATLAS_CODES.usage,
      message: `Concurrency limit must be a whole number of 1 or more, got ${value}`,
      why: 'the limit counts simultaneously assigned agents',
      fix: 'Retry with a positive whole-number limit',
      preserved: 'nothing was assigned',
    })
  }
  return value
}

/**
 * Every rule assignment enforces, shared by assign and preview so a
 * preview shows exactly what assignment would hand out (and refuse).
 * Order: target outside the source, not already assigned, ready (gate
 * and dependencies named distinctly), then the concurrency limit.
 */
function assertAssignable(
  input: AssignInput,
  authorization: Authorization | null,
): { entry: QueueEntry; handOff: QueueHandOff; validationOnly: boolean; limit: number } {
  const agentId = input.agentId.trim()
  if (agentId === '') {
    throw new AtlasError({
      code: ATLAS_CODES.usage,
      message: 'An assignment needs an agent identity',
      why: 'the agentId was empty',
      fix: 'Retry with the agent identity that will receive the job sheet',
      preserved: 'nothing was assigned',
    })
  }
  assertNotVerifierIdentity({
    registryDir: input.registryDir,
    identityId: agentId,
    subject: `hold the porting assignment for ${input.itemId}`,
  })
  const limit = assertLimit(input.concurrencyLimit)
  assertExecutionTargetAllowed(input.targetPath, input.sourcePath)
  const { recordValue, validationOnly } = queueEntriesForWrite(input, authorization)
  const entry = requireEntry(recordValue, input.itemId)
  if (entry.state === 'assigned') {
    throw new AtlasError({
      code: ATLAS_CODES.queueAlreadyAssigned,
      message: `Item ${input.itemId} is already assigned to ${entry.assignment?.agentId ?? 'an agent'}`,
      why: `its job sheet revision ${entry.jobSheet.revision} is already handed out, and an item is never assigned twice`,
      fix: 'Release the current assignment first, or assign a different item',
      preserved: 'the queue is unchanged',
    })
  }
  const item = requirePortItem(input.registryDir, input.itemId)
  const byId = itemsById(input.registryDir)
  if (!isQueueReady(item, byId, input.registryDir)) {
    const blockers = queueBlockers(item, byId, input.registryDir)
    const why = blockers.map((blocker) => blocker.message).join('; ')
    throw new AtlasError({
      code: ATLAS_CODES.queueNotReady,
      message: `Item ${input.itemId} is not ready to assign: ${why}`,
      why,
      fix: 'Pass the criteria gate and wait for every dependency to be done, then retry',
      preserved: 'the queue is unchanged',
    })
  }
  assertNoSourceOverlap(item, byId, recordValue, input.registryDir)
  const active = recordValue.entries.filter((candidate) => candidate.state === 'assigned')
  if (active.length >= limit) {
    const holders = active
      .map((candidate) => `${candidate.itemId} to ${candidate.assignment?.agentId}`)
      .join(', ')
    throw new AtlasError({
      code: ATLAS_CODES.queueLimitReached,
      message: `The concurrency limit ${limit} is reached (${active.length} assigned: ${holders})`,
      why: `at most ${limit} agent(s) may hold job sheets at once`,
      fix: `Release a held assignment first (POST /api/queue/<itemId>/release for one of ${active.map((candidate) => candidate.itemId).join(', ')}), or retry with a higher limit`,
      preserved: 'the queue is unchanged',
    })
  }
  return {
    entry,
    validationOnly,
    limit,
    handOff: {
      itemId: entry.itemId,
      jobSheet: entry.jobSheet,
      agentId,
      targetPath: resolve(input.targetPath),
      sourcePath: resolve(input.sourcePath),
      sourceAccess: 'pinned-read-only',
      ...(validationOnly || entry.validationOnly === true ? { validationOnly: true } : {}),
    },
  }
}

/**
 * Dry-run preview: exactly what assignment would hand out (job sheet,
 * agent, target), creating nothing: no queue write and no event.
 */
export function previewHandOff(input: AssignInput): QueueHandOff {
  const authorization = authorizeQueueWrite(input)
  return assertAssignable(input, authorization).handOff
}

export interface AssignResult {
  entry: QueueEntry
  handOff: QueueHandOff
}

/**
 * Assign a queued, ready job sheet to an agent identity, up to the
 * concurrency limit (default {@link DEFAULT_CONCURRENCY_LIMIT}), never
 * the same item twice, and never with a target inside the source
 * checkout. This records the claim; it launches no agent.
 */
export function assignQueuedItem(input: AssignInput): AssignResult {
  const authorization = authorizeQueueWrite(input)
  const { entry, handOff, validationOnly, limit } = assertAssignable(input, authorization)
  const at = clock(input)
  const mark =
    validationOnly && authorization !== null
      ? validationMark(authorization, at, 'queue assigned')
      : {}
  const assignment: QueueAssignment = {
    agentId: handOff.agentId,
    assignedAt: at,
    targetPath: handOff.targetPath,
    sourcePath: handOff.sourcePath,
    concurrencyLimit: limit,
    ...mark,
  }
  const assigned: QueueEntry = { ...entry, state: 'assigned', assignment, ...mark }
  if (validationOnly) {
    upsertValidationEntry(input.registryDir, assigned)
  } else {
    const base = loadQueueRecord(input.registryDir)
    saveQueueRecord(input.registryDir, {
      schemaVersion: 1,
      entries: base.entries.map((candidate) =>
        candidate.itemId === entry.itemId ? assigned : candidate,
      ),
    })
  }
  record(
    input,
    'queue.assigned',
    entry.itemId,
    handOff.agentId,
    {
      jobSheetRevision: entry.jobSheet.revision,
      targetPath: handOff.targetPath,
      sourcePath: handOff.sourcePath,
    },
    authorization,
  )
  return { entry: assigned, handOff }
}

/**
 * The active assignment count and effective recorded concurrency limit:
 * the highest limit recorded on an active assignment, with legacy
 * assignments without one counting as {@link DEFAULT_CONCURRENCY_LIMIT}.
 */
function activeConcurrency(recordValue: QueueRecord): {
  active: QueueEntry[]
  limit: number
} {
  const active = recordValue.entries.filter(
    (entry) => entry.state === 'assigned' && entry.assignment !== undefined,
  )
  const limit = Math.max(
    DEFAULT_CONCURRENCY_LIMIT,
    ...active.map((entry) => entry.assignment?.concurrencyLimit ?? DEFAULT_CONCURRENCY_LIMIT),
  )
  return { active, limit }
}

/**
 * Launch-time queue concurrency guard (ticket #206): assignment enforces
 * the limit when a job sheet is handed out, and port launch re-checks the
 * recorded limit before any worktree, run folder, lock or event exists, so
 * a concurrent or direct launch cannot exceed it. The effective limit is
 * the highest limit recorded among active assignments; active assignments
 * above that limit are refused coded naming the limit and every holder,
 * preserving all state. Read-only.
 */
export function assertLaunchWithinConcurrencyLimit(recordValue: QueueRecord, itemId: string): void {
  const { active, limit } = activeConcurrency(recordValue)
  if (active.length <= limit) return
  const holders = active
    .map((entry) => `${entry.itemId} to ${entry.assignment?.agentId ?? 'an agent'}`)
    .join(', ')
  const releaseable = active.map((entry) => entry.itemId).join(', ')
  throw new AtlasError({
    code: ATLAS_CODES.queueLimitReached,
    message: `The queue concurrency limit ${limit} is exceeded at port launch for item ${itemId} (${active.length} assigned: ${holders})`,
    why: `at most ${limit} job sheet(s) may be held and ported at once, but ${active.length} assignments are active`,
    fix: `Release a held assignment first (POST /api/queue/<itemId>/release for one of ${releaseable}) so no more than ${limit} remain, then retry`,
    preserved:
      'nothing was changed: no worktree was created, no run folder or job was written, no agent ran and the queue is unchanged',
  })
}

export interface ReleaseInput extends QueueWriteOptions {
  itemId: string
  /** Who releases; defaults to `operator`. */
  by?: string | undefined
}

/** Release an assignment: the entry returns to waiting with its job sheet kept. */
export function releaseQueuedItem(input: ReleaseInput): QueueEntry {
  const authorization = authorizeQueueWrite(input, input.by)
  const { recordValue, validationOnly } = queueEntriesForWrite(input, authorization)
  const entry = requireEntry(recordValue, input.itemId)
  if (entry.state !== 'assigned' || entry.assignment === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.queueNotAssigned,
      message: `Item ${input.itemId} is not assigned`,
      why: 'its queue entry is waiting, so no agent holds its job sheet',
      fix: 'Assign the item first, or pick an assigned item to release',
      preserved: 'the queue is unchanged',
    })
  }
  const at = clock(input)
  const released: QueueEntry = {
    ...entry,
    state: 'waiting',
    assignment: undefined,
    ...(validationOnly && authorization !== null
      ? validationMark(authorization, at, 'queue released')
      : {}),
  }
  if (validationOnly) {
    upsertValidationEntry(input.registryDir, released)
  } else {
    const base = loadQueueRecord(input.registryDir)
    saveQueueRecord(input.registryDir, {
      schemaVersion: 1,
      entries: base.entries.map((candidate) =>
        candidate.itemId === entry.itemId ? released : candidate,
      ),
    })
  }
  record(
    input,
    'queue.released',
    entry.itemId,
    authorization?.validationOnly === true ? authorization.identityId : (input.by ?? 'operator'),
    {
      jobSheetRevision: entry.jobSheet.revision,
      agent: entry.assignment.agentId,
    },
    authorization,
  )
  return released
}
