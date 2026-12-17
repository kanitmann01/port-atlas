import { ATLAS_CODES } from '../core/errors.ts'
import {
  canonicalSlices,
  completedSliceCount,
  type JobRecord,
  type JobSlice,
  type JobStore,
} from '../core/jobs/store.ts'
import type { AdvisorScope } from './advisor.ts'
import type { PlannedSlice } from './planning.ts'
import { MAX_ATTEMPTS } from './rules.ts'
import type { RunProgress, RunResult, SliceResult, TaskName } from './run.ts'
import {
  safeErrorCode,
  safeRunError,
  safeSliceFailureReason,
  safeThrownRunError,
  sanitizePersistedSliceReason,
  sliceReasonCode,
} from './safe-failure.ts'

/**
 * What a live swarm job needs to be created and updated: the job store, the
 * planned slice list, the runner and model, and the advisor scope when one
 * applies. Scope metadata is derived from the plan; no bundle, answer text,
 * environment or credential is ever written to the job record.
 */
export interface StartLiveSwarmJobInput {
  store: JobStore
  /** The run id the proposals and result are written under. */
  runId: string
  task: TaskName
  slices: readonly PlannedSlice[]
  runnerName: string
  model?: string | undefined
  advisor?: AdvisorScope | undefined
  /** The original job a retry resumes; absent on a first run. */
  parentJobId?: string | null | undefined
  /** Who started the job: cli (a run command) or console (a server retry). */
  startedBy?: string | undefined
  /** True when a validation-classified workspace simulation runs this job. */
  validationOnly?: boolean | undefined
  now?: (() => Date) | undefined
}

export interface LiveSwarmJob {
  readonly jobId: string
  readonly startedAt: string
  /** Apply a live progress snapshot, writing phase, done, and slice state atomically. */
  progress(progress: RunProgress): void
  /** Land the settled run result as the terminal job record. */
  finish(result: RunResult): JobRecord
  /** Land a run that threw before returning a result, keeping what it recorded. */
  fail(error: unknown, endedAt?: string): JobRecord
}

function itemIdOf(slice: PlannedSlice, input: StartLiveSwarmJobInput): string | null {
  if (input.task === 'advisor' && input.advisor !== undefined) return input.advisor.itemId
  if (slice.criteriaDraft?.itemId !== undefined) return slice.criteriaDraft.itemId
  const match = /:Item\/(.+)$/.exec(slice.key)
  return match?.[1] ?? null
}

function moduleOf(slice: PlannedSlice, input: StartLiveSwarmJobInput): string | null {
  if (input.task === 'advisor' && input.advisor !== undefined) return input.advisor.module
  if (slice.criteriaDraft?.modules !== undefined && slice.criteriaDraft.modules.length > 0) {
    return slice.criteriaDraft.modules.join(', ')
  }
  return null
}

function targetFilesOf(slice: PlannedSlice): string[] {
  if (slice.targetFiles === undefined) return []
  return [...new Set(slice.targetFiles.map((file) => file.path))]
}

function initialSlice(slice: PlannedSlice, index: number, input: StartLiveSwarmJobInput): JobSlice {
  return {
    key: slice.key,
    index,
    title: slice.title,
    phase: 'Waiting',
    state: 'pending',
    itemId: itemIdOf(slice, input),
    module: moduleOf(slice, input),
    targetFiles: targetFilesOf(slice),
    attempts: 0,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    errorCode: null,
    reason: null,
    proposalId: null,
    originRunId: null,
  }
}

function elapsedMs(startedAt: string | null, finishedAt: string | null): number | null {
  if (startedAt === null || finishedAt === null) return null
  const elapsed = Date.parse(finishedAt) - Date.parse(startedAt)
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null
}

function nextSlice(entry: JobSlice, result: SliceResult, at: string): JobSlice {
  if (result.state === 'running') {
    const startedAt = entry.startedAt ?? at
    return {
      ...entry,
      state: 'running',
      phase:
        result.attempts > 1 ? `Running attempt ${result.attempts} of ${MAX_ATTEMPTS}` : 'Running',
      attempts: result.attempts,
      startedAt,
      finishedAt: null,
      durationMs: null,
      errorCode: null,
      reason: null,
    }
  }
  if (result.state === 'succeeded') {
    const startedAt = entry.startedAt ?? at
    const finishedAt = entry.finishedAt ?? at
    return {
      ...entry,
      state: 'succeeded',
      phase: 'Succeeded',
      attempts: result.attempts,
      startedAt,
      finishedAt,
      durationMs: elapsedMs(startedAt, finishedAt),
      errorCode: null,
      reason: null,
      proposalId: result.proposalId ?? entry.proposalId,
      originRunId: result.originRunId ?? entry.originRunId,
    }
  }
  if (result.state === 'cached') {
    const startedAt = entry.startedAt ?? at
    const finishedAt = entry.finishedAt ?? at
    return {
      ...entry,
      state: 'cached',
      phase: 'Cached',
      attempts: result.attempts,
      startedAt,
      finishedAt,
      durationMs: elapsedMs(startedAt, finishedAt),
      errorCode: null,
      reason: null,
      proposalId: result.proposalId ?? entry.proposalId,
      originRunId: result.originRunId ?? entry.originRunId,
    }
  }
  if (result.state === 'failed') {
    const startedAt = entry.startedAt ?? at
    const finishedAt = entry.finishedAt ?? at
    const reason = sanitizePersistedSliceReason(result.reason)
    return {
      ...entry,
      state: 'failed',
      phase: reason === 'cancelled' ? 'Cancelled' : 'Failed',
      attempts: result.attempts,
      startedAt,
      finishedAt,
      durationMs: elapsedMs(startedAt, finishedAt),
      errorCode: sliceReasonCode(reason),
      reason,
    }
  }
  // Still queued: no attempt has started, so the pending record stands.
  return {
    ...entry,
    phase: entry.state === 'pending' ? 'Waiting' : entry.phase,
    attempts: result.attempts,
  }
}

function livePhase(slices: readonly JobSlice[], done: number, total: number): string {
  const running = slices.filter((slice) => slice.state === 'running')
  if (running.length === 0) return done >= total ? 'Finishing slices' : 'Running slices'
  if (running.length === 1) return `Running ${running[0]?.key}`
  return `Running ${running.length} slices`
}

/**
 * Create the job record when a swarm run starts and keep its per-slice state
 * current as slices move through pending, running, succeeded, failed, cached
 * and skipped. The record is created running with its canonical slice list;
 * progress updates are atomic conditional writes, and the terminal landing
 * never overwrites a cancel that landed first.
 */
export function startLiveSwarmJob(input: StartLiveSwarmJobInput): LiveSwarmJob {
  const now = input.now ?? (() => new Date())
  const startedAt = now().toISOString()
  const total = input.slices.length
  const initial = input.slices.map((slice, index) => initialSlice(slice, index, input))
  const name = `${input.task[0]?.toUpperCase()}${input.task.slice(1)} run`
  const created = input.store.createSwarmJob(
    {
      name,
      type: 'swarm',
      startedBy: input.startedBy ?? 'cli',
      runner: input.runnerName,
      model: input.model ?? null,
      task: input.task,
      parentJobId: input.parentJobId ?? null,
      runId: input.runId,
      ...(input.validationOnly === true ? { validationOnly: true } : {}),
    },
    {
      phase: total === 1 ? 'Starting 1 slice' : `Starting ${total} slices`,
      total,
      startedAt,
      slices: initial,
    },
  )
  let current = canonicalSlices(created.slices)

  return {
    jobId: created.id,
    startedAt,
    progress(progress: RunProgress): void {
      const at = now().toISOString()
      const next = progress.slices.map((result, index) => {
        const entry = current[index]
        if (entry === undefined)
          return initialSlice(input.slices[index] as PlannedSlice, index, input)
        return nextSlice(entry, result, at)
      })
      const canonical = canonicalSlices(next)
      const done = completedSliceCount(canonical)
      input.store.updateSwarmProgress(created.id, {
        phase: livePhase(canonical, done, canonical.length),
        done,
        total: canonical.length,
        slices: canonical,
      })
      current = canonical
    },
    finish(result: RunResult): JobRecord {
      const at = result.endedAt
      const skippedCode =
        result.outcome === 'cancelled'
          ? ATLAS_CODES.runCancelled
          : result.outcome === 'failed'
            ? safeErrorCode(result.error?.code)
            : null
      const finalized = result.slices.map((slice, index) => {
        const entry =
          current[index] ?? initialSlice(input.slices[index] as PlannedSlice, index, input)
        if (slice.state === 'queued') {
          return {
            ...entry,
            state: 'skipped' as const,
            phase: 'Skipped',
            attempts: slice.attempts,
            finishedAt: at,
            durationMs: null,
            errorCode: skippedCode,
            reason: `not started: run ${result.outcome}`,
          }
        }
        return nextSlice(entry, slice, at)
      })
      const base = canonicalSlices(finalized)
      const safeError = safeRunError({
        outcome: result.outcome,
        code: result.error?.code,
        slices: base,
      })
      const adjusted = base.map((slice) =>
        slice.state === 'failed' && slice.errorCode === null && safeError !== null
          ? { ...slice, errorCode: safeError.code }
          : slice,
      )
      const canonical = canonicalSlices(adjusted)
      const done = completedSliceCount(canonical)
      current = canonical
      return input.store.finishSwarmJob(created.id, {
        state: result.outcome,
        done,
        total: canonical.length,
        phase: result.outcome === 'cancelled' ? 'Cancelled' : `Run ${result.outcome}`,
        endedAt: result.endedAt,
        error: safeError,
        preserved: safeError?.preserved ?? null,
        slices: canonical,
      })
    },
    fail(error: unknown, endedAt?: string): JobRecord {
      const at = endedAt ?? now().toISOString()
      const details = safeThrownRunError(error)
      const code = safeErrorCode(details.code)
      const reason = safeSliceFailureReason(code)
      const finalized = current.map((entry) => {
        if (entry.state === 'running') {
          return {
            ...entry,
            state: 'failed' as const,
            phase: 'Failed',
            errorCode: code,
            reason,
            finishedAt: at,
            durationMs: elapsedMs(entry.startedAt, at),
          }
        }
        if (entry.state === 'pending') {
          return {
            ...entry,
            state: 'skipped' as const,
            phase: 'Skipped',
            errorCode: code,
            reason: 'not started: run failed',
            finishedAt: at,
            durationMs: null,
          }
        }
        return entry
      })
      const canonical = canonicalSlices(finalized)
      const done = completedSliceCount(canonical)
      current = canonical
      return input.store.finishSwarmJob(created.id, {
        state: 'failed',
        done,
        total: canonical.length,
        phase: 'Run failed',
        endedAt: at,
        error: details,
        preserved: details.preserved ?? null,
        slices: canonical,
      })
    },
  }
}
