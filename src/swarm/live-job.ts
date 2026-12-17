import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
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

/**
 * What a live swarm job needs to be created and updated: the job store, the
 * planned slice list, the runner and model, and the advisor scope when one
 * applies. Scope metadata is derived from the plan; no bundle, answer text,
 * environment or credential is ever written to the job record.
 */
export interface StartLiveSwarmJobInput {
  store: JobStore
  task: TaskName
  slices: readonly PlannedSlice[]
  runnerName: string
  model?: string | undefined
  advisor?: AdvisorScope | undefined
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

/** The machine code a failed slice's reason names, when it names one. */
export function sliceErrorCode(reason: string | undefined): string | null {
  if (reason === undefined) return null
  if (reason === 'cancelled') return ATLAS_CODES.runCancelled
  const match = /^(ATLAS_[A-Z0-9_]+):/.exec(reason)
  return match?.[1] ?? null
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
    return {
      ...entry,
      state: 'failed',
      phase: result.reason === 'cancelled' ? 'Cancelled' : 'Failed',
      attempts: result.attempts,
      startedAt,
      finishedAt,
      durationMs: elapsedMs(startedAt, finishedAt),
      errorCode: sliceErrorCode(result.reason),
      reason: result.reason ?? 'failed',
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

function failureError(error: unknown): {
  code: string
  message: string
  why?: string
  fix?: string
  preserved?: string
} {
  if (error instanceof AtlasError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.why === undefined ? {} : { why: error.why }),
      ...(error.fix === undefined ? {} : { fix: error.fix }),
      ...(error.preserved === undefined ? {} : { preserved: error.preserved }),
    }
  }
  return {
    code: 'ATLAS_INTERNAL',
    message: error instanceof Error ? error.message : String(error),
    why: 'An unexpected error escaped the run',
    fix: 'Check the console or CLI output, then run again',
  }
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
      startedBy: 'cli',
      runner: input.runnerName,
      model: input.model ?? null,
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
            ? (result.error?.code ?? ATLAS_CODES.runFailed)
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
      const adjusted = finalized.map((slice) =>
        slice.state === 'failed' &&
        slice.errorCode === null &&
        result.outcome === 'failed' &&
        result.error !== undefined
          ? { ...slice, errorCode: result.error.code }
          : slice,
      )
      const canonical = canonicalSlices(adjusted)
      const done = completedSliceCount(canonical)
      current = canonical
      return input.store.finishSwarmJob(created.id, {
        state: result.outcome,
        done,
        total: canonical.length,
        phase: `Run ${result.outcome}`,
        endedAt: result.endedAt,
        error: result.error ?? null,
        preserved: result.error?.preserved ?? null,
        slices: canonical,
      })
    },
    fail(error: unknown, endedAt?: string): JobRecord {
      const at = endedAt ?? now().toISOString()
      const details = failureError(error)
      const finalized = current.map((entry) => {
        if (entry.state === 'running') {
          return {
            ...entry,
            state: 'failed' as const,
            phase: 'Failed',
            errorCode: details.code,
            reason: details.message,
            finishedAt: at,
            durationMs: elapsedMs(entry.startedAt, at),
          }
        }
        if (entry.state === 'pending') {
          return {
            ...entry,
            state: 'skipped' as const,
            phase: 'Skipped',
            errorCode: details.code,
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
