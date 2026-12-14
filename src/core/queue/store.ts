import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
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
import { criteriaGate } from '../criteria/gate.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { EventLog } from '../events/log.ts'
import { loadPortItems, requirePortItem } from '../registry/items.ts'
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
 * record; claim semantics here are otherwise unchanged.
 */

/** The tracked queue file inside the registry folder. */
export const QUEUE_FILE = 'queue.json'

/** Default cap on simultaneously assigned agents; callers may raise it. */
export const DEFAULT_CONCURRENCY_LIMIT = 1

export interface QueueWriteOptions {
  registryDir: string
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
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
): void {
  eventLogFor(options).append({
    kind,
    subjectId: itemId,
    actor,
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
): void {
  if (isSkippedByEngineRules(candidate, [])) return
  const queuedIds = new Set(recordValue.entries.map((entry) => entry.itemId))
  const candidateNodes = new Set(candidate.sourceNodeIds)
  const candidateAncestors = ancestorIdsOf(candidate, byId)
  const conflicts: string[] = []
  const sorted = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  for (const other of sorted) {
    if (other.id === candidate.id) continue
    if (isSkippedByEngineRules(other, [])) continue
    if (!queuedIds.has(other.id) && !isProofVerifiedDone(other)) continue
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
  const item = requirePortItem(input.registryDir, input.itemId)
  const gate = criteriaGate(item.criteria)
  if (!gate.passes) {
    throw new AtlasError({
      code: ATLAS_CODES.criteriaGateBlocked,
      message: `Cannot queue ${item.id}: the criteria gate does not pass (${gate.blockers.join('; ')})`,
      why: gate.blockers.join('; '),
      fix: 'Record and approve the criteria (converting or waiving every advisor note), then enqueue again',
      preserved: 'the queue is unchanged',
    })
  }
  const recordValue = loadQueueRecord(input.registryDir)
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
  assertNoSourceOverlap(item, itemsById(input.registryDir), recordValue)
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
  const entry: QueueEntry = {
    itemId: item.id,
    queuedAt: existing?.queuedAt ?? clock(input),
    state: 'waiting',
    jobSheet,
  }
  const entries =
    existing === undefined
      ? [...recordValue.entries, entry]
      : recordValue.entries.map((candidate) => (candidate.itemId === item.id ? entry : candidate))
  saveQueueRecord(input.registryDir, { schemaVersion: 1, entries })
  record(input, 'queue.enqueued', item.id, 'owner', {
    jobSheetRevision: jobSheet.revision,
    criteriaRevision,
  })
  return entry
}

export interface RemoveQueuedItemInput extends QueueWriteOptions {
  itemId: string
}

/** Remove a waiting item from the queue. An assigned item must be released first. */
export function removeQueuedItem(input: RemoveQueuedItemInput): void {
  const recordValue = loadQueueRecord(input.registryDir)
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
  saveQueueRecord(input.registryDir, {
    schemaVersion: 1,
    entries: recordValue.entries.filter((candidate) => candidate.itemId !== input.itemId),
  })
  record(input, 'queue.removed', input.itemId, 'owner', {
    jobSheetRevision: entry.jobSheet.revision,
  })
}

/** One queue entry as the operator surface shows it: readiness included. */
export interface QueueEntryView {
  itemId: string
  queuedAt: string
  state: QueueEntry['state']
  jobSheet: JobSheet
  assignment?: QueueAssignment | undefined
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
export function queueView(registryDir: string): QueueView {
  const recordValue = loadQueueRecord(registryDir)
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
        : queueBlockers(item, byId)
    return {
      itemId: entry.itemId,
      queuedAt: entry.queuedAt,
      state: entry.state,
      jobSheet: entry.jobSheet,
      ...(entry.assignment === undefined ? {} : { assignment: entry.assignment }),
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
function assertAssignable(input: AssignInput): { entry: QueueEntry; handOff: QueueHandOff } {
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
  const limit = assertLimit(input.concurrencyLimit)
  assertExecutionTargetAllowed(input.targetPath, input.sourcePath)
  const recordValue = loadQueueRecord(input.registryDir)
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
  if (!isQueueReady(item, byId)) {
    const blockers = queueBlockers(item, byId)
    const why = blockers.map((blocker) => blocker.message).join('; ')
    throw new AtlasError({
      code: ATLAS_CODES.queueNotReady,
      message: `Item ${input.itemId} is not ready to assign: ${why}`,
      why,
      fix: 'Pass the criteria gate and wait for every dependency to be done, then retry',
      preserved: 'the queue is unchanged',
    })
  }
  assertNoSourceOverlap(item, byId, recordValue)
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
    handOff: {
      itemId: entry.itemId,
      jobSheet: entry.jobSheet,
      agentId,
      targetPath: resolve(input.targetPath),
      sourcePath: resolve(input.sourcePath),
      sourceAccess: 'pinned-read-only',
    },
  }
}

/**
 * Dry-run preview: exactly what assignment would hand out (job sheet,
 * agent, target), creating nothing: no queue write and no event.
 */
export function previewHandOff(input: AssignInput): QueueHandOff {
  return assertAssignable(input).handOff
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
  const { entry, handOff } = assertAssignable(input)
  const assignment: QueueAssignment = {
    agentId: handOff.agentId,
    assignedAt: clock(input),
    targetPath: handOff.targetPath,
    sourcePath: handOff.sourcePath,
  }
  const assigned: QueueEntry = { ...entry, state: 'assigned', assignment }
  const recordValue = loadQueueRecord(input.registryDir)
  saveQueueRecord(input.registryDir, {
    schemaVersion: 1,
    entries: recordValue.entries.map((candidate) =>
      candidate.itemId === entry.itemId ? assigned : candidate,
    ),
  })
  record(input, 'queue.assigned', entry.itemId, handOff.agentId, {
    jobSheetRevision: entry.jobSheet.revision,
    targetPath: handOff.targetPath,
    sourcePath: handOff.sourcePath,
  })
  return { entry: assigned, handOff }
}

export interface ReleaseInput extends QueueWriteOptions {
  itemId: string
  /** Who releases; defaults to `operator`. */
  by?: string | undefined
}

/** Release an assignment: the entry returns to waiting with its job sheet kept. */
export function releaseQueuedItem(input: ReleaseInput): QueueEntry {
  const recordValue = loadQueueRecord(input.registryDir)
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
  const released: QueueEntry = { ...entry, state: 'waiting', assignment: undefined }
  saveQueueRecord(input.registryDir, {
    schemaVersion: 1,
    entries: recordValue.entries.map((candidate) =>
      candidate.itemId === entry.itemId ? released : candidate,
    ),
  })
  record(input, 'queue.released', entry.itemId, input.by ?? 'operator', {
    jobSheetRevision: entry.jobSheet.revision,
    agent: entry.assignment.agentId,
  })
  return released
}
