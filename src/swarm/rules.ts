import { createHash } from 'node:crypto'
import { ATLAS_CODES } from '../core/errors.ts'

/** The first try plus exactly one retry, as the spec says. */
export const MAX_ATTEMPTS = 2

export type RetryDecision = 'retry' | 'fail'

/**
 * What to do after a slice attempt failed (a schema failure, a crash or a
 * timeout all count the same). `attempt` is 1-based: the first attempt may be
 * retried once, every later attempt fails the slice with its reason.
 */
export function retryAfterFailure(attempt: number): RetryDecision {
  return attempt < MAX_ATTEMPTS ? 'retry' : 'fail'
}

/** A running job never shows more than this, so the bar never claims completion. */
export const PROGRESS_CAP = 95

/**
 * The progress percentage for `done` finished slices of `total`. While the run
 * is not terminal it is capped at 95 percent; once terminal it shows the real
 * fraction (100 when every slice finished, less when some failed).
 */
export function progressPercent(done: number, total: number, terminal: boolean): number {
  if (total <= 0) return terminal ? 100 : 0
  const percent = Math.floor((Math.max(0, Math.min(done, total)) / total) * 100)
  return terminal ? percent : Math.min(PROGRESS_CAP, percent)
}

/** One slice's state, following the spec's Slice record. */
export type SliceState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cached'

/** How a run ended; `partial` is terminal, never continued automatically. */
export type RunOutcome = 'succeeded' | 'failed' | 'partial' | 'cancelled'

export interface RunOutcomeInput {
  /** The owner cancelled the run; completed slices are kept. */
  cancelled: boolean
  /** The run itself failed, with its code and message. */
  runError?: { code: string; message: string } | undefined
  slices: readonly { state: SliceState }[]
}

/**
 * The outcome of a run. Cancel wins (the run stopped on purpose), then a
 * failure of the run itself, then failed slices make it partial, and slices
 * left unfinished without a cancel also mean the run failed. Only all-succeeded
 * (a cached slice counts as succeeded) is succeeded.
 */
export function runOutcome(input: RunOutcomeInput): RunOutcome {
  if (input.cancelled) return 'cancelled'
  if (input.runError !== undefined) return 'failed'
  if (input.slices.some((slice) => slice.state === 'failed')) return 'partial'
  if (input.slices.some((slice) => slice.state === 'queued' || slice.state === 'running')) {
    return 'failed'
  }
  return 'succeeded'
}

/**
 * The slices a retry covers: the failed ones only. A partial run is terminal;
 * its retry is a new attempt, never a continuation.
 */
export function retryableSlices<T extends { state: SliceState }>(slices: readonly T[]): T[] {
  return slices.filter((slice) => slice.state === 'failed')
}

export interface SliceKeyInput {
  task: string
  repo: string
  kind: string
  name: string
}

/** A slice's stable key: `task:repo:Kind/name`, e.g. `ontology:<repository>:Screen/main`. */
export function sliceKey(input: SliceKeyInput): string {
  return `${input.task}:${input.repo}:${input.kind}/${input.name}`
}

export interface SliceDigestInput {
  task: string
  key: string
  /** The slice's input text (the export excerpts it will read). */
  content: string
  /** The task definition: instruction, answer schema and vocabulary. */
  definition?: unknown
}

/**
 * The digest that decides whether a slice may be reused: SHA-256 over the
 * task, the key, the content and the task definition, so a changed file or a
 * changed task never reuses an old result.
 */
export function sliceInputDigest(input: SliceDigestInput): string {
  const canonical = JSON.stringify({
    content: input.content,
    definition: input.definition,
    key: input.key,
    task: input.task,
  })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/** Characters per token: the estimate assumes four characters of excerpt per token. */
export const CHARS_PER_TOKEN = 4

export interface PreflightInput {
  sliceCount: number
  /** Slices whose input digest is already in the cache; they will be skipped. */
  cached: number
  /** Characters of each slice that will run, in slice order: the estimate's basis. */
  charsToRun: readonly number[]
}

export interface Preflight {
  slices: number
  cached: number
  toRun: number
  /** An estimate, never a cap. */
  estimatedTokens: number
  /** One sentence on where the number comes from. */
  basis: string
}

/** The preflight a run prints before anything starts. */
export function preflight(input: PreflightInput): Preflight {
  const toRun = Math.max(0, input.sliceCount - input.cached)
  const estimatedTokens = input.charsToRun
    .slice(0, toRun)
    .reduce((sum, chars) => sum + Math.ceil(chars / CHARS_PER_TOKEN), 0)
  return {
    slices: input.sliceCount,
    cached: input.cached,
    toRun,
    estimatedTokens,
    basis: `About 1 token per ${CHARS_PER_TOKEN} characters of the excerpts each uncached slice carries, content-based; an estimate, not a cap.`,
  }
}

/** Proposal ids are per run, in slice order: P-001 for the first slice. */
export function proposalId(index: number): string {
  return `P-${String(index + 1).padStart(3, '0')}`
}

/** The error anatomy a non-succeeded run reports: the same five fields as a command error. */
export interface OutcomeError {
  code: string
  message: string
  why?: string
  fix?: string
  preserved?: string
}

export interface OutcomeErrorInput {
  outcome: RunOutcome
  /** The run's own failure, when the run itself failed. */
  runError?: OutcomeError | undefined
  /** Slices whose result came from the cache this run. */
  cached: number
  /** Slices finished at all (succeeded or cached). */
  finished: number
  failed: ReadonlyArray<{ key: string; reason?: string | undefined }>
}

/**
 * What a run keeps and what a retry would resume: the finished slices in the
 * cache, and the failed slice keys.
 */
export function preservedNote(input: {
  cached: number
  finished: number
  failed: readonly string[]
}): string {
  const plural = (count: number): string => (count === 1 ? '' : 's')
  const kept = [`the slice cache keeps ${input.finished} finished slice${plural(input.finished)}`]
  if (input.cached > 0) kept[0] += ` (${input.cached} cached)`
  if (input.failed.length > 0) kept.push(`a retry resumes ${input.failed.join(', ')}`)
  return kept.join('; ')
}

/**
 * The error anatomy for a run outcome: null when it succeeded, and otherwise
 * a code, a message, why, a fix and what was preserved. Partial is terminal:
 * its retry is a new attempt over the failed slices only.
 */
export function outcomeError(input: OutcomeErrorInput): OutcomeError | null {
  if (input.outcome === 'succeeded') return null
  const failedKeys = input.failed.map((slice) => slice.key)
  const preserved = preservedNote({
    cached: input.cached,
    finished: input.finished,
    failed: failedKeys,
  })
  if (input.outcome === 'failed') {
    const runError = input.runError ?? {
      code: ATLAS_CODES.runFailed,
      message: 'The run failed',
    }
    return { ...runError, preserved: runError.preserved ?? preserved }
  }
  if (input.outcome === 'partial') {
    const plural = failedKeys.length === 1 ? '' : 's'
    return {
      code: ATLAS_CODES.runPartial,
      message: `The run finished with ${failedKeys.length} failed slice${plural}`,
      why: input.failed
        .map((slice) => `${slice.key}${slice.reason === undefined ? '' : `: ${slice.reason}`}`)
        .join('; '),
      fix: 'Fix what the reasons name, then run again (part 2 adds a retry of the failed slices)',
      preserved,
    }
  }
  return {
    code: ATLAS_CODES.runCancelled,
    message: 'The run was cancelled',
    why: 'Cancel starts no new slice and signals the running CLIs',
    fix: 'Run again, or retry the failed slices',
    preserved,
  }
}
