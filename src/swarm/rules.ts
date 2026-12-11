import { createHash } from 'node:crypto'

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

/** A slice's stable key: `task:repo:Kind/name`, e.g. `ontology:agent-desk:Screen/main`. */
export function sliceKey(input: SliceKeyInput): string {
  return `${input.task}:${input.repo}:${input.kind}/${input.name}`
}

export interface SliceDigestInput {
  task: string
  key: string
  /** The slice's input text (the export excerpts it will read). */
  content: string
}

/**
 * The digest that decides whether a slice may be reused: SHA-256 over the
 * task, the key and the content, so a changed file changes the digest.
 */
export function sliceInputDigest(input: SliceDigestInput): string {
  const canonical = JSON.stringify({ content: input.content, key: input.key, task: input.task })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/**
 * Tokens assumed per uncached slice. The spec estimates a full pass at about
 * 50 slices and under 2 million tokens, so 40,000 per slice is the basis.
 */
export const ESTIMATED_TOKENS_PER_SLICE = 40_000

export interface PreflightInput {
  sliceCount: number
  /** Slices whose input digest is already in the cache; they will be skipped. */
  cached: number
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
  return {
    slices: input.sliceCount,
    cached: input.cached,
    toRun,
    estimatedTokens: toRun * ESTIMATED_TOKENS_PER_SLICE,
    basis: `About ${ESTIMATED_TOKENS_PER_SLICE.toLocaleString('en-US')} tokens per slice, uncached ones only (the spec's full pass: about 50 slices, under 2 million tokens); an estimate, not a cap.`,
  }
}

/** Proposal ids are per run, in slice order: P-001 for the first slice. */
export function proposalId(index: number): string {
  return `P-${String(index + 1).padStart(3, '0')}`
}
