import { mkdirSync } from 'node:fs'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { addTokenUsage, type EventLog, type TokenUsage } from '../core/events/log.ts'
import { buildBundle } from './bundle.ts'
import type { SliceCache } from './cache.ts'
import { buildOntologyProposal, ontologyAnswerSchema, ontologyTaskDefinition } from './ontology.ts'
import type { PlannedSlice } from './planning.ts'
import { sliceContent } from './planning.ts'
import { writeProposal } from './proposals.ts'
import {
  outcomeError,
  progressPercent,
  proposalId,
  type RunOutcome,
  retryAfterFailure,
  runOutcome,
  type SliceState,
  sliceInputDigest,
} from './rules.ts'
import type { Runner } from './runner.ts'

export type TaskName = 'ontology'

/** A small default: two CLIs at once is plenty for one local machine. */
export const DEFAULT_CONCURRENCY = 2
/** The most a run accepts, so a typo cannot spawn a hundred agents. */
export const MAX_CONCURRENCY = 8

/**
 * How many CLIs a run starts at once: the caller's cap, never above
 * MAX_CONCURRENCY, never more than there are slices, and at least one.
 */
export function workerCount(concurrency: number, slices: number): number {
  return Math.max(1, Math.min(concurrency, MAX_CONCURRENCY, slices || 1))
}

export interface SliceResult {
  key: string
  state: SliceState
  /** Digest of the slice's input, which decides reuse. */
  digest: string
  /** Tokens this run spent on the slice (0 when its result was cached). */
  tokensUsed: number
  attempts: number
  /** Why it failed, or why it was cancelled. */
  reason?: string
  proposalId?: string
}

export interface RunProgress {
  done: number
  total: number
  percent: number
  phase: 'running' | 'done'
  slices: SliceResult[]
}

export interface RunError {
  code: string
  message: string
  why?: string
  fix?: string
  preserved?: string
}

export interface RunResult {
  runId: string
  task: TaskName
  outcome: RunOutcome
  slices: SliceResult[]
  /** The keys of the failed slices, for the partial outcome. */
  failed: string[]
  tokensUsed: number
  startedAt: string
  endedAt: string
  error?: RunError
}

export interface StartRunInput {
  runId: string
  task: TaskName
  slices: readonly PlannedSlice[]
  /** A fresh Runner per slice, so each CLI process has its own cancel. */
  createRunner: () => Runner
  concurrency: number
  /** The run folder under the cache: every CLI runs here. */
  runFolder: string
  cacheDir: string
  cache: SliceCache
  eventLog: EventLog
  runnerName: string
  model?: string | undefined
  timeoutMs?: number | undefined
  now?: (() => Date) | undefined
  onProgress?: ((progress: RunProgress) => void) | undefined
}

/**
 * The run's entry point: start it, observe it, cancel it. The console (part 2)
 * starts runs through jobs, so nothing here is bound to the command line.
 */
export interface RunHandle {
  readonly runId: string
  /** The latest snapshot, safe to read at any time. */
  progress(): RunProgress
  readonly result: Promise<RunResult>
  /** Cooperative: no new slice starts, the running CLIs are signalled. */
  cancel(): void
}

const ACTOR = 'swarm'

function parseAnswer(
  text: string,
): { answer: ReturnType<typeof ontologyAnswerSchema.parse> } | { reason: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return {
      reason: `the answer is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const result = ontologyAnswerSchema.safeParse(parsed)
  if (!result.success) {
    return {
      reason: `the answer does not match the proposal schema: ${result.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`,
    }
  }
  return { answer: result.data }
}

/** Run the planned slices through the Runner, at most `concurrency` at once. */
export function startRun(input: StartRunInput): RunHandle {
  const now = input.now ?? (() => new Date())
  const startedAt = now().toISOString()
  const slices: SliceResult[] = input.slices.map((slice) => ({
    key: slice.key,
    state: 'queued',
    digest: '',
    tokensUsed: 0,
    attempts: 0,
  }))
  const running = new Set<Runner>()
  let cancelled = false
  let runError: RunError | undefined
  let next = 0
  let ended = false

  const settled = (): number =>
    slices.filter((slice) => ['succeeded', 'failed', 'cached'].includes(slice.state)).length

  const progress = (): RunProgress => {
    const done = settled()
    const terminal = ended
    return {
      done,
      total: slices.length,
      percent: progressPercent(done, slices.length, terminal),
      phase: terminal ? 'done' : 'running',
      slices: slices.map((slice) => ({ ...slice })),
    }
  }
  const notify = (): void => input.onProgress?.(progress())

  const runSlice = async (index: number): Promise<void> => {
    const slice = input.slices[index]
    const entry = slices[index]
    if (slice === undefined || entry === undefined) return
    const digest = sliceInputDigest({
      task: input.task,
      key: slice.key,
      content: sliceContent(slice),
      definition: ontologyTaskDefinition(),
    })
    entry.digest = digest

    const cached = input.cache.findByDigest(input.task, digest)
    if (cached !== null) {
      entry.state = 'cached'
      input.cache.save({
        key: slice.key,
        task: input.task,
        inputDigest: digest,
        state: 'cached',
        tokensUsed: cached.tokensUsed,
        result: cached.result,
      })
      notify()
      return
    }

    input.cache.save({
      key: slice.key,
      task: input.task,
      inputDigest: digest,
      state: 'running',
      tokensUsed: 0,
      result: null,
    })

    while (true) {
      if (cancelled) {
        entry.state = 'failed'
        entry.reason = 'cancelled'
        break
      }
      entry.attempts += 1
      entry.state = 'running'
      notify()

      const runner = input.createRunner()
      running.add(runner)
      let text = ''
      let tokens: TokenUsage | undefined
      let failure: string | undefined
      try {
        for await (const event of runner.run(
          buildBundle({ runId: input.runId, task: input.task, slice }),
          {
            cwd: input.runFolder,
            model: input.model,
            timeoutMs: input.timeoutMs,
          },
        )) {
          if (event.type === 'message') {
            text += event.text
          } else if (event.type === 'usage') {
            tokens = tokens === undefined ? event.tokens : addTokenUsage(tokens, event.tokens)
          } else if (event.type === 'result') {
            text = event.text
            if (event.tokens !== undefined) tokens = event.tokens
          } else if (event.type === 'error') {
            failure ??= event.message
          }
        }
      } catch (error) {
        failure ??= error instanceof Error ? error.message : String(error)
      } finally {
        running.delete(runner)
      }

      const spent = tokens?.total ?? 0
      entry.tokensUsed += spent
      const time = now().toISOString()

      if (cancelled) {
        entry.state = 'failed'
        entry.reason = 'cancelled'
        input.eventLog.append({
          kind: 'swarm.call',
          subjectId: slice.key,
          actor: ACTOR,
          time,
          after: { runId: input.runId, attempt: entry.attempts, outcome: 'cancelled' },
          ...(tokens === undefined ? {} : { tokens }),
        })
        break
      }

      if (failure === undefined) {
        const parsed = parseAnswer(text)
        if ('answer' in parsed) {
          const proposal = buildOntologyProposal({
            id: proposalId(index),
            runId: input.runId,
            slice,
            answer: parsed.answer,
            createdAt: time,
          })
          writeProposal(input.cacheDir, input.runId, proposal)
          entry.proposalId = proposal.id
          entry.state = 'succeeded'
          delete entry.reason
          input.cache.save({
            key: slice.key,
            task: input.task,
            inputDigest: digest,
            state: 'succeeded',
            tokensUsed: entry.tokensUsed,
            result: JSON.stringify(parsed.answer),
          })
          input.eventLog.append({
            kind: 'swarm.call',
            subjectId: slice.key,
            actor: ACTOR,
            time,
            after: {
              runId: input.runId,
              attempt: entry.attempts,
              outcome: 'succeeded',
              proposal: proposal.id,
            },
            ...(tokens === undefined ? {} : { tokens }),
          })
          break
        }
        failure = parsed.reason
      }

      input.eventLog.append({
        kind: 'swarm.call',
        subjectId: slice.key,
        actor: ACTOR,
        time,
        after: {
          runId: input.runId,
          attempt: entry.attempts,
          outcome: 'failed',
          reason: failure,
        },
        ...(tokens === undefined ? {} : { tokens }),
      })
      if (retryAfterFailure(entry.attempts) === 'retry') continue
      entry.state = 'failed'
      entry.reason = failure
      input.cache.save({
        key: slice.key,
        task: input.task,
        inputDigest: digest,
        state: 'failed',
        tokensUsed: entry.tokensUsed,
        result: null,
      })
      break
    }
    notify()
  }

  const result = (async (): Promise<RunResult> => {
    mkdirSync(input.runFolder, { recursive: true })
    input.eventLog.append({
      kind: 'run.started',
      subjectId: input.runId,
      actor: ACTOR,
      time: startedAt,
      after: {
        task: input.task,
        runner: input.runnerName,
        slices: slices.length,
        concurrency: Math.max(1, Math.min(input.concurrency, MAX_CONCURRENCY)),
      },
    })
    notify()

    const worker = async (): Promise<void> => {
      while (!cancelled && runError === undefined) {
        const index = next
        next += 1
        if (index >= slices.length) return
        try {
          await runSlice(index)
        } catch (error) {
          const code = error instanceof AtlasError ? error.code : ATLAS_CODES.runFailed
          runError ??= {
            code,
            message: error instanceof Error ? error.message : String(error),
            ...(error instanceof AtlasError && error.why !== undefined ? { why: error.why } : {}),
            ...(error instanceof AtlasError && error.fix !== undefined ? { fix: error.fix } : {}),
            preserved: 'completed slices are kept in the cache and their proposals are written',
          }
          const entry = slices[index]
          if (entry !== undefined && entry.state !== 'succeeded' && entry.state !== 'cached') {
            entry.state = 'failed'
            if (entry.reason === undefined) entry.reason = runError.message
          }
        }
      }
    }
    const workers = workerCount(input.concurrency, slices.length)
    await Promise.all(Array.from({ length: workers }, () => worker()))

    ended = true
    const outcome = runOutcome({ cancelled, runError, slices })
    const failedSlices = slices.filter((slice) => slice.state === 'failed')
    const cached = slices.filter((slice) => slice.state === 'cached').length
    const finished = slices.filter(
      (slice) => slice.state === 'succeeded' || slice.state === 'cached',
    ).length
    // Every non-succeeded outcome carries the full error anatomy.
    const error =
      outcomeError({
        outcome,
        runError,
        cached,
        finished,
        failed: failedSlices.map((slice) => ({ key: slice.key, reason: slice.reason })),
      }) ?? undefined
    const tokensUsed = slices.reduce((sum, slice) => sum + slice.tokensUsed, 0)
    const endedAt = now().toISOString()
    input.eventLog.append({
      kind: 'run.finished',
      subjectId: input.runId,
      actor: ACTOR,
      time: endedAt,
      after: {
        outcome,
        slices: slices.length,
        failed: failedSlices.map((slice) => slice.key),
        ...(error === undefined ? {} : { error: error.code }),
      },
      ...(tokensUsed === 0 ? {} : { tokens: { total: tokensUsed } }),
    })
    notify()
    return {
      runId: input.runId,
      task: input.task,
      outcome,
      slices,
      failed: failedSlices.map((slice) => slice.key),
      tokensUsed,
      startedAt,
      endedAt,
      ...(error === undefined ? {} : { error }),
    }
  })()

  return {
    runId: input.runId,
    progress,
    result,
    cancel: () => {
      if (cancelled || ended) return
      cancelled = true
      for (const runner of running) runner.cancel()
      notify()
    },
  }
}
