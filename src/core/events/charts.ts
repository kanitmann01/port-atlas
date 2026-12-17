import type { BoardColumn } from '../board/derive.ts'
import type { EventRecord, TokenUsage } from './log.ts'

/**
 * Scope and burn chart aggregation (ticket #31): a pure replay of the
 * append-only event log. Charts read recorded events only, so a fixed log
 * gives fixed points; nothing here recounts items or re-derives proof at
 * render time, and this module adds no logging.
 *
 * Scope replay, per leaf item, in log order:
 * - `queue.enqueued` and the `criteria.*` events bring an item into the
 *   count as waiting (criteria approval alone never moves it further).
 * - `queue.assigned` moves it to in-progress; `queue.released` and
 *   `queue.removed` move an unreturned item back to waiting.
 * - `board.returned` moves it to blocked when the recorded return names
 *   failed checks or unapproved exceptions, otherwise to being-checked.
 *   `board.exceptionApproved` and `board.leannessApproved` clear those
 *   recorded blockers toward being-checked.
 * - `board.doneConfirmed` moves it to done. That event is written only by
 *   the owner-confirmation gate after every proof blocker and criteria
 *   gate blocker has cleared, so it is the recorded form of the proof
 *   definition of Done: behaviour checks with no failures, Tier 0 to
 *   Tier 3 matched or genuinely-not-applicable with a rationale or
 *   covered by an approved exception, no mismatched, missing expected
 *   functionality or extraction-unavailable tier, approved exceptions and
 *   leanness breaches, and owner confirmation present. Linked, planned or
 *   checklist-ticked items are never moved by those events: `review.*`,
 *   `checklist.*`, `item.edited` and `item.whoSet` are ignored here.
 * - `item.skipped` takes an item out of the board count, as the board
 *   itself shows skipped items with no column. Done is sticky.
 *
 * Known gap, recorded in the pull request for #31: `board.returned`
 * records check counts, failed check names and exception counts, but not
 * tier outcomes or leanness detail, so blocked versus being-checked after
 * a return follows the recorded failures and approvals only. Done does
 * not depend on that approximation, because only `board.doneConfirmed`
 * creates it. No logged event kind records a board state transition
 * directly, and none records tier conformance on return.
 *
 * Burn replay, per run: the `run.finished` token total when one is
 * recorded, otherwise the sum of the run's `swarm.call` token totals;
 * a `porting.finished` event contributes its recorded token total under
 * the run id in its payload (ticket #163). A run with no recorded tokens
 * has no point, and tokenless legacy `porting.finished` events never gain
 * one. Burn is cost observability only, never leanness or completion
 * evidence.
 */

export const MAX_CHART_POINTS = 200

export type ScopeCounts = Record<BoardColumn, number>

export interface ScopePoint extends ScopeCounts {
  at: string
  total: number
}

export interface BurnPoint {
  at: string
  runId: string
  tokens: number
}

export interface ChartSeries<T> {
  points: T[]
  /** Points before capping. */
  total: number
  truncated: boolean
}

export interface ScopeBurnCharts {
  /** Latest recorded event time in the log, or null when it is empty. */
  asOf: string | null
  scope: ChartSeries<ScopePoint>
  burn: ChartSeries<BurnPoint>
  /** Leaf items in the population (items no other item names as parent). */
  leafTotal: number
}

const CRITERIA_KINDS = new Set([
  'criteria.drafted',
  'criteria.advisorNotesAttached',
  'criteria.converted',
  'criteria.waived',
  'criteria.approved',
])

/** The leaf item ids among `items`: ids no other item names as its parent. */
export function leafItemIds(
  items: readonly { id: string; parentId?: string | undefined }[],
): string[] {
  const parents = new Set(
    items.flatMap((item) => (item.parentId === undefined ? [] : [item.parentId])),
  )
  return items.filter((item) => !parents.has(item.id)).map((item) => item.id)
}

function effectiveTokens(tokens: TokenUsage | undefined): number | undefined {
  if (tokens === undefined) return undefined
  if (tokens.total > 0) return tokens.total
  return tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function numberField(record: Record<string, unknown>, field: string): number {
  const value = record[field]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function stringArrayField(record: Record<string, unknown>, field: string): string[] {
  const value = record[field]
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : []
}

interface ItemReplay {
  column: BoardColumn | null
  hasReturn: boolean
  returnFailed: boolean
  pendingExceptions: number
}

function emptyCounts(): ScopeCounts {
  return { waiting: 0, 'in-progress': 0, 'being-checked': 0, blocked: 0, done: 0 }
}

/** Evenly spaced selection keeping the first and last point, deterministic. */
function capSeries<T>(points: readonly T[]): ChartSeries<T> {
  if (points.length <= MAX_CHART_POINTS) {
    return { points: [...points], total: points.length, truncated: false }
  }
  const picked: T[] = []
  for (let index = 0; index < MAX_CHART_POINTS; index += 1) {
    const at = Math.round((index * (points.length - 1)) / (MAX_CHART_POINTS - 1))
    const point = points[at]
    if (point !== undefined && picked.at(-1) !== point) picked.push(point)
  }
  return { points: picked, total: points.length, truncated: true }
}

/** Apply one scope event to an item replay; returns whether the column changed. */
function applyScopeEvent(replay: ItemReplay, event: EventRecord): boolean {
  const before = replay.column
  const after = asRecord(event.after)
  if (replay.column === 'done' && event.kind !== 'board.doneConfirmed') return false
  if (event.kind === 'board.doneConfirmed') {
    replay.column = 'done'
  } else if (event.kind === 'item.skipped') {
    replay.column = null
  } else if (event.kind === 'board.returned') {
    replay.hasReturn = true
    replay.returnFailed = stringArrayField(after, 'failedChecks').length > 0
    replay.pendingExceptions = Math.max(0, Math.trunc(numberField(after, 'exceptions')))
    replay.column =
      replay.returnFailed || replay.pendingExceptions > 0 ? 'blocked' : 'being-checked'
  } else if (event.kind === 'board.exceptionApproved') {
    replay.pendingExceptions = Math.max(0, replay.pendingExceptions - 1)
    if (
      replay.hasReturn &&
      !replay.returnFailed &&
      replay.pendingExceptions === 0 &&
      replay.column === 'blocked'
    ) {
      replay.column = 'being-checked'
    }
  } else if (event.kind === 'board.leannessApproved') {
    if (
      replay.hasReturn &&
      !replay.returnFailed &&
      replay.pendingExceptions === 0 &&
      replay.column === 'blocked'
    ) {
      replay.column = 'being-checked'
    }
  } else if (event.kind === 'queue.assigned') {
    if (!replay.hasReturn) replay.column = 'in-progress'
  } else if (event.kind === 'queue.released' || event.kind === 'queue.removed') {
    if (!replay.hasReturn) replay.column = 'waiting'
  } else if (event.kind === 'queue.enqueued' || CRITERIA_KINDS.has(event.kind)) {
    if (replay.column === null) replay.column = 'waiting'
  }
  return replay.column !== before
}

function isScopeKind(kind: string): boolean {
  return (
    kind === 'queue.enqueued' ||
    kind === 'queue.assigned' ||
    kind === 'queue.released' ||
    kind === 'queue.removed' ||
    kind === 'board.returned' ||
    kind === 'board.exceptionApproved' ||
    kind === 'board.leannessApproved' ||
    kind === 'board.doneConfirmed' ||
    kind === 'item.skipped' ||
    CRITERIA_KINDS.has(kind)
  )
}

interface RunReplay {
  startedAt?: string | undefined
  finishedAt?: string | undefined
  finishedTokens?: number | undefined
  callTokens: number
  lastCallAt?: string | undefined
}

/**
 * Build both chart series from recorded events over the leaf population.
 * Pure: the same log and leaf set always give the same points.
 */
export function buildScopeBurnCharts(
  events: readonly EventRecord[],
  leafIds: readonly string[],
): ScopeBurnCharts {
  const leaf = new Set(leafIds)
  const replays = new Map<string, ItemReplay>()
  const scopePoints: ScopePoint[] = []

  const snapshot = (at: string): void => {
    const counts = emptyCounts()
    let total = 0
    for (const replay of replays.values()) {
      if (replay.column !== null) {
        counts[replay.column] += 1
        total += 1
      }
    }
    const point: ScopePoint = { at, ...counts, total }
    if (scopePoints.at(-1)?.at === at) scopePoints[scopePoints.length - 1] = point
    else scopePoints.push(point)
  }

  const runs = new Map<string, RunReplay>()

  for (const event of events) {
    if (event.kind === 'run.started') {
      const run = runs.get(event.subjectId) ?? { callTokens: 0 }
      run.startedAt = event.time
      runs.set(event.subjectId, run)
    } else if (event.kind === 'swarm.call') {
      const runId = asRecord(event.after).runId
      if (typeof runId === 'string' && runId !== '') {
        const tokens = effectiveTokens(event.tokens)
        const run = runs.get(runId) ?? { callTokens: 0 }
        if (tokens !== undefined) run.callTokens += tokens
        run.lastCallAt = event.time
        runs.set(runId, run)
      }
    } else if (event.kind === 'run.finished') {
      const run = runs.get(event.subjectId) ?? { callTokens: 0 }
      run.finishedAt = event.time
      run.finishedTokens = effectiveTokens(event.tokens)
      runs.set(event.subjectId, run)
    } else if (event.kind === 'porting.finished') {
      // Porting spend (ticket #163): the run id rides the payload (the
      // subject is the item), and the recorded total is the event tokens
      // when present, else the numeric payload total. No recorded tokens
      // means no burn point, never a fabricated one.
      const after = asRecord(event.after)
      const runId = after.runId
      if (typeof runId === 'string' && runId !== '') {
        const fromTokens = effectiveTokens(event.tokens)
        const payloadTotal = after.tokens
        const run = runs.get(runId) ?? { callTokens: 0 }
        run.finishedAt = event.time
        run.finishedTokens =
          fromTokens !== undefined && fromTokens > 0
            ? fromTokens
            : typeof payloadTotal === 'number' && Number.isFinite(payloadTotal) && payloadTotal > 0
              ? Math.trunc(payloadTotal)
              : undefined
        runs.set(runId, run)
      }
    }

    if (!isScopeKind(event.kind) || !leaf.has(event.subjectId)) continue
    const replay = replays.get(event.subjectId) ?? {
      column: null,
      hasReturn: false,
      returnFailed: false,
      pendingExceptions: 0,
    }
    replays.set(event.subjectId, replay)
    if (applyScopeEvent(replay, event)) snapshot(event.time)
  }

  const burnPoints: BurnPoint[] = []
  for (const [runId, run] of runs) {
    const at = run.finishedAt ?? run.lastCallAt
    const tokens = run.finishedTokens ?? (run.callTokens > 0 ? run.callTokens : undefined)
    if (at !== undefined && tokens !== undefined) burnPoints.push({ at, runId, tokens })
  }
  burnPoints.sort((a, b) => a.at.localeCompare(b.at) || a.runId.localeCompare(b.runId))

  return {
    asOf: events.reduce<string | null>(
      (latest, event) => (latest === null || event.time > latest ? event.time : latest),
      null,
    ),
    scope: capSeries(scopePoints),
    burn: capSeries(burnPoints),
    leafTotal: leafIds.length,
  }
}
