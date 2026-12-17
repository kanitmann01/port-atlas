import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import type { JobError, JobSlice } from '../core/jobs/store.ts'

/**
 * Safe, content-free failure summaries for swarm runs (ticket 204 review).
 * Answers, runner stdout, trailing output and runner stderr never travel into
 * persisted job slices, job errors, the event log or API responses: only a
 * bounded machine code and a fixed category message do. Distinct failure codes
 * stay distinct; the free text a runner or parser produced is dropped.
 */
const SAFE_FAILURE_MESSAGES: Record<string, string> = {
  [ATLAS_CODES.runFailed]: 'the slice failed',
  [ATLAS_CODES.runnerFailed]: 'the runner exited without a valid answer',
  [ATLAS_CODES.runnerTimeout]: 'the runner did not finish before the timeout',
  [ATLAS_CODES.runnerOutputInvalid]: 'the runner output could not be validated',
  [ATLAS_CODES.runnerMissing]: 'the runner executable was not found',
  [ATLAS_CODES.runnerUnavailable]: 'the runner is not available',
  [ATLAS_CODES.runnerUnknown]: 'the runner name is not known',
  [ATLAS_CODES.runnerNoAdapter]: 'the runner has no adapter',
  [ATLAS_CODES.runnerModeUnsupported]: 'the runner does not support this mode',
  [ATLAS_CODES.toolTimeout]: 'the runner tool timed out',
  [ATLAS_CODES.toolArgument]: 'the runner tool argument was refused',
}

/** Keep a known machine code, or fall back to the generic run failure code. */
export function safeErrorCode(code: string | null | undefined): string {
  return code !== null && code !== undefined && /^ATLAS_[A-Z0-9_]+$/.test(code)
    ? code
    : ATLAS_CODES.runFailed
}

/** The bounded generic message for a failure code; never free runner text. */
export function safeFailureMessage(code: string | null | undefined): string {
  return SAFE_FAILURE_MESSAGES[safeErrorCode(code)] ?? 'the run failed'
}

/** A safe slice failure reason: a machine code plus its fixed category text. */
export function safeSliceFailureReason(code: string | null | undefined): string {
  const safeCode = safeErrorCode(code)
  return `${safeCode}: ${safeFailureMessage(safeCode)}`
}

/** Safe parser summaries: a fixed category, an issue count and fixed tier names. */
export function safeParseFailureReason(
  kind: 'json' | 'schema',
  issueCount = 0,
  missingTiers: readonly string[] = [],
): string {
  if (kind === 'json') return 'the answer is not valid JSON'
  if (missingTiers.length > 0) {
    return `the answer does not match the proposal schema: missing tiers ${missingTiers.join(', ')}`
  }
  return `the answer does not match the proposal schema (${issueCount} issue${issueCount === 1 ? '' : 's'})`
}

const SAFE_SLICE_MESSAGE_PATTERNS: readonly RegExp[] = [
  /^the answer is not valid JSON$/,
  /^the answer does not match the proposal schema(?: \(\d+ issues?\)|: missing tiers tier[0-3](?:, tier[0-3])*)$/,
  /^mapping answer refused: missing tiers: tier[0-3](?:, tier[0-3])*$/,
  /^mapping answer refused: \d+ issues?$/,
  /^criteria-draft answer refused: \d+ issues?$/,
]

/**
 * Sanitize a slice reason before it is persisted or logged. Only our own
 * bounded summaries survive verbatim; anything else, including raw parser or
 * runner text, collapses to the safe generic summary for its code.
 */
export function sanitizePersistedSliceReason(reason: string | null | undefined): string {
  if (reason === null || reason === undefined || reason === '') return 'the slice failed'
  if (reason === 'cancelled') return 'cancelled'
  if (/^not started: run (succeeded|failed|partial|cancelled)$/.test(reason)) return reason
  const match = /^(ATLAS_[A-Z0-9_]+): ([\s\S]*)$/.exec(reason)
  if (match === null) return safeSliceFailureReason(ATLAS_CODES.runFailed)
  const code = safeErrorCode(match[1])
  const message = match[2] ?? ''
  if (code !== ATLAS_CODES.runnerOutputInvalid) {
    return `${code}: ${safeFailureMessage(code)}`
  }
  if (SAFE_SLICE_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))) {
    return `${code}: ${message}`
  }
  return `${code}: ${safeFailureMessage(code)}`
}

/** The safe error code named by a stored slice reason, when it names one. */
export function sliceReasonCode(reason: string | null | undefined): string | null {
  if (reason === null || reason === undefined) return null
  if (reason === 'cancelled') return ATLAS_CODES.runCancelled
  const match = /^(ATLAS_[A-Z0-9_]+):/.exec(reason)
  return match?.[1] === undefined ? null : safeErrorCode(match[1])
}

/**
 * The safe error anatomy for a settled swarm run: built from the outcome and
 * the persisted slice snapshot, never from raw runner or parser messages.
 */
export function safeRunError(input: {
  outcome: 'succeeded' | 'failed' | 'partial' | 'cancelled'
  code?: string | null | undefined
  slices: readonly JobSlice[]
}): JobError | null {
  const { outcome, slices } = input
  if (outcome === 'succeeded') return null
  const failedKeys = slices.filter((slice) => slice.state === 'failed').map((slice) => slice.key)
  const finished = slices.filter(
    (slice) => slice.state === 'succeeded' || slice.state === 'cached',
  ).length
  const plural = (count: number): string => (count === 1 ? '' : 's')
  const kept = [`the slice cache keeps ${finished} finished slice${plural(finished)}`]
  if (failedKeys.length > 0) kept.push(`a retry resumes ${failedKeys.join(', ')}`)
  const preserved = kept.join('; ')
  if (outcome === 'partial') {
    return {
      code: ATLAS_CODES.runPartial,
      message: `The run finished with ${failedKeys.length} failed slice${plural(failedKeys.length)}`,
      why:
        failedKeys.length === 0
          ? 'Some slices failed'
          : `Failed slices: ${failedKeys.join(', ')}; see each slice error code for the category`,
      fix: 'Fix what the slice error codes name, then run again',
      preserved,
    }
  }
  if (outcome === 'cancelled') {
    return {
      code: ATLAS_CODES.runCancelled,
      message: 'The run was cancelled',
      why: 'Cancel starts no new slice and signals the running CLIs',
      fix: 'Run again, or retry the failed slices',
      preserved,
    }
  }
  const code = safeErrorCode(input.code ?? ATLAS_CODES.runFailed)
  return {
    code,
    message: code === ATLAS_CODES.runFailed ? 'The run failed' : `The run failed (${code})`,
    why: 'The run stopped before every slice finished',
    fix: 'Check the slice error codes, then try again',
    preserved,
  }
}

/** The safe error anatomy for a run that threw before a settled result. */
export function safeThrownRunError(error: unknown): JobError {
  if (error instanceof AtlasError) {
    const code = safeErrorCode(error.code)
    const detail = SAFE_FAILURE_MESSAGES[code]
    return {
      code,
      message: detail !== undefined && code !== ATLAS_CODES.runFailed ? detail : 'The run failed',
      why: 'The run stopped before every slice finished',
      fix: 'Check the slice error codes, then try again',
    }
  }
  return {
    code: 'ATLAS_INTERNAL',
    message: 'An unexpected error stopped the run',
    why: 'The run stopped before every slice finished',
    fix: 'Check the slice error codes, then try again',
  }
}

/** Sanitize one runner warning before it is stored or logged: no output text. */
export function safeRunnerWarning(warning: { name: string; message: string }): {
  name: string
  message: string
} {
  const name = /^[a-z][a-z0-9-]{0,39}$/.test(warning.name) ? warning.name : 'warning'
  if (name === 'warnings-truncated') {
    return { name, message: 'further runner warnings were not listed' }
  }
  if (name === 'malformed-line') {
    return { name, message: 'a line of output is not valid JSON for the runner' }
  }
  if (name.startsWith('malformed-')) {
    return {
      name,
      message: `a line of output did not match the runner event shape (${name.slice(10)})`,
    }
  }
  return { name, message: 'the runner reported a warning' }
}
