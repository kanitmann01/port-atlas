import { mkdirSync } from 'node:fs'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { addTokenUsage, type EventLog, type TokenUsage } from '../core/events/log.ts'
import {
  type AdvisorAnswer,
  type AdvisorScope,
  advisorAnswerSchema,
  advisorTaskDefinition,
  buildAdvisorProposal,
} from './advisor.ts'
import { buildBundle } from './bundle.ts'
import type { SliceCache } from './cache.ts'
import { appendBoundedRunnerWarning, mergeBoundedRunnerWarnings } from './cli-runner.ts'
import {
  buildCriteriaDraftProposal,
  type CriteriaDraftAnswer,
  criteriaDraftAnswerSchema,
  criteriaDraftScopeOfSlice,
  criteriaDraftTaskDefinition,
} from './criteria-draft.ts'
import {
  buildMappingProposal,
  type MappingAnswer,
  mappingAnswerSchema,
  mappingTaskDefinition,
  type UnavailableTierNote,
} from './mapping.ts'
import {
  buildMiningProposal,
  type MiningAnswer,
  miningAnswerSchema,
  miningTaskDefinition,
} from './mining.ts'
import type { OntologyAnswer } from './ontology.ts'
import {
  buildOntologyProposal,
  type OntologyPair,
  ontologyAnswerSchema,
  ontologyTaskDefinition,
} from './ontology.ts'
import type { PlannedSlice } from './planning.ts'
import { sliceContent } from './planning.ts'
import {
  writeAdvisorProposal,
  writeCriteriaDraftProposal,
  writeMappingProposal,
  writeMiningProposal,
  writeProposal,
} from './proposals.ts'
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
import {
  safeErrorCode,
  safeParseFailureReason,
  safeRunnerWarning,
  safeSliceFailureReason,
  safeThrownRunError,
  sanitizePersistedSliceReason,
} from './safe-failure.ts'

export type TaskName = 'ontology' | 'advisor' | 'mining' | 'mapping' | 'criteria-draft'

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
  /**
   * The proposal this slice produced, or, on a cached slice (ticket #183),
   * the origin proposal the cached result serves: a cached hit names the
   * proposal it serves instead of looking like an empty attempt.
   */
  proposalId?: string
  /**
   * The run that wrote the served proposal, on a cached slice only
   * (ticket #183 review): proposal ids restart at P-001 every run, so the
   * full identity of a cached proposal is `originRunId/proposalId`, never
   * the bare id under the current run. Absent on fresh slices and on
   * cached rows written before the origin envelope existed.
   */
  originRunId?: string
  /**
   * Mapping entries downgraded or dropped for unextracted tiers
   * (ticket #148 review): carried on the result and the swarm.call event
   * so a dropped entry is traceable in the run report, never silent.
   */
  /**
   * Named runner warnings from tolerated malformed lines (ticket #178),
   * `name: message` per warning, across this slice's attempts. Recorded
   * only: the validated answer, never a warning, decides success.
   */
  warnings?: string[]
  unavailableTiers?: UnavailableTierNote[]
  /** Fabricated target pointers dropped with their unavailable-tier entries. */
  fabricatedTargetPointers?: Array<{ tier: UnavailableTierNote['tier']; targetPointer: string }>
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
  /** The settings-named pair the ontology instruction and digest cover. */
  pair?: OntologyPair | undefined
  /** True when a validation-classified workspace simulation runs these slices. */
  validationOnly?: boolean | undefined
  /** The item and module an advisor run is scoped to; required for `advisor`. */
  advisor?: AdvisorScope | undefined
  /**
   * Signatures of mined entries a rejected proposal already carries; a
   * mining run drops them instead of proposing them again (ticket #14).
   */
  excludedMinedEntries?: ReadonlySet<string> | undefined
  /**
   * Signatures mapping entries a rejected proposal already carries; a
   * mapping run drops them instead of proposing them again (ticket #18).
   */
  excludedMappingEntries?: ReadonlySet<string> | undefined
  /**
   * Input digests whose cached outcome a Review rejection has busted
   * (ticket #183): a slice with one of these digests is never served from
   * the cache and is attempted fresh. Scoped to the rejected slices only;
   * every other slice reuses its cached result as before.
   */
  cacheBustDigests?: ReadonlySet<string> | undefined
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

/** Everything one run shares between its workers. */
interface RunContext {
  readonly input: StartRunInput
  readonly now: () => Date
  readonly startedAt: string
  readonly slices: SliceResult[]
  /** The runners of the CLI processes in flight, for cancel. */
  readonly running: Set<Runner>
  cancelled: boolean
  runError: RunError | undefined
  /** The next slice index a worker takes. */
  next: number
  ended: boolean
}

function createContext(input: StartRunInput): RunContext {
  const now = input.now ?? (() => new Date())
  return {
    input,
    now,
    startedAt: now().toISOString(),
    slices: input.slices.map((slice) => ({
      key: slice.key,
      state: 'queued',
      digest: '',
      tokensUsed: 0,
      attempts: 0,
    })),
    running: new Set(),
    cancelled: false,
    runError: undefined,
    next: 0,
    ended: false,
  }
}

function settledCount(context: RunContext): number {
  return context.slices.filter((slice) => ['succeeded', 'failed', 'cached'].includes(slice.state))
    .length
}

function progressOf(context: RunContext): RunProgress {
  const done = settledCount(context)
  return {
    done,
    total: context.slices.length,
    percent: progressPercent(done, context.slices.length, context.ended),
    phase: context.ended ? 'done' : 'running',
    slices: context.slices.map((slice) => ({ ...slice })),
  }
}

function notify(context: RunContext): void {
  context.input.onProgress?.(progressOf(context))
}

function cancelRun(context: RunContext): void {
  if (context.cancelled || context.ended) return
  context.cancelled = true
  for (const runner of context.running) runner.cancel()
  notify(context)
}

/** The task definition a slice's digest and bundle cover, by task. */
function taskDefinitionFor(input: StartRunInput, slice: PlannedSlice): unknown {
  if (input.task === 'advisor') {
    return advisorTaskDefinition(input.advisor ?? { itemId: '', module: slice.title })
  }
  if (input.task === 'mining') return miningTaskDefinition(input.pair ?? {})
  if (input.task === 'mapping') return mappingTaskDefinition(input.pair ?? {})
  if (input.task === 'criteria-draft') {
    return criteriaDraftTaskDefinition(criteriaDraftScopeOfSlice(slice), input.pair ?? {})
  }
  return ontologyTaskDefinition(input.pair ?? {})
}

/** Refuse an advisor run with no scope: it would have nothing to read only. */
function assertAdvisorScope(input: StartRunInput): void {
  if (input.task !== 'advisor') return
  if (
    input.advisor !== undefined &&
    input.advisor.itemId !== '' &&
    input.advisor.module.trim() !== ''
  ) {
    if (input.advisor.mode === 'post-port' && (input.advisor.criteria ?? []).length === 0) {
      throw new AtlasError({
        code: ATLAS_CODES.taskUnsupported,
        message: 'A post-port advisor run needs the approved criteria',
        why: 'no criteria text was given, so the new target code cannot be compared against criteria only',
        fix: 'Pass advisor criteria text naming the approved criteria for the item',
        preserved: 'nothing was changed: no slice was run',
      })
    }
    return
  }
  throw new AtlasError({
    code: ATLAS_CODES.taskUnsupported,
    message: 'An advisor run needs its item and the module named in the job',
    why: 'no item id and module scope was given, so the reading cannot be restricted to one module',
    fix: 'Pass advisor: { itemId, module } naming the job sheet module',
    preserved: 'nothing was changed: no slice was run',
  })
}

/** Run the planned slices through the Runner, at most `concurrency` at once. */
export function startRun(input: StartRunInput): RunHandle {
  assertAdvisorScope(input)
  const context = createContext(input)
  return {
    runId: input.runId,
    progress: () => progressOf(context),
    result: executeRun(context),
    cancel: () => cancelRun(context),
  }
}

async function executeRun(context: RunContext): Promise<RunResult> {
  const { input } = context
  mkdirSync(input.runFolder, { recursive: true })
  input.eventLog.append({
    kind: 'run.started',
    subjectId: input.runId,
    actor: ACTOR,
    time: context.startedAt,
    ...(input.validationOnly === true
      ? { validationOnly: true, workspaceClassification: 'validation' as const }
      : {}),
    after: {
      task: input.task,
      runner: input.runnerName,
      ...(input.model === undefined ? {} : { model: input.model }),
      slices: context.slices.length,
      concurrency: Math.max(1, Math.min(input.concurrency, MAX_CONCURRENCY)),
    },
  })
  notify(context)
  const workers = workerCount(input.concurrency, context.slices.length)
  await Promise.all(Array.from({ length: workers }, () => worker(context)))
  context.ended = true
  return finishRun(context)
}

async function worker(context: RunContext): Promise<void> {
  while (!context.cancelled && context.runError === undefined) {
    const index = context.next
    context.next += 1
    if (index >= context.slices.length) return
    try {
      await runSlice(context, index)
    } catch (error) {
      recordRunError(context, index, error)
    }
  }
}

/** A slice threw instead of settling: the run fails, keeping what it has. */
function recordRunError(context: RunContext, index: number, error: unknown): void {
  const safe = safeThrownRunError(error)
  context.runError ??= {
    code: safe.code,
    message: safe.message,
    ...(safe.why === undefined ? {} : { why: safe.why }),
    ...(safe.fix === undefined ? {} : { fix: safe.fix }),
    preserved: 'completed slices are kept in the cache and their proposals are written',
  }
  const entry = context.slices[index]
  if (entry !== undefined && entry.state !== 'succeeded' && entry.state !== 'cached') {
    entry.state = 'failed'
    if (entry.reason === undefined) entry.reason = safeSliceFailureReason(safe.code)
  }
}

function finishRun(context: RunContext): RunResult {
  const { input, slices } = context
  const outcome = runOutcome({ cancelled: context.cancelled, runError: context.runError, slices })
  const failedSlices = slices.filter((slice) => slice.state === 'failed')
  const cached = slices.filter((slice) => slice.state === 'cached').length
  const finished = slices.filter(
    (slice) => slice.state === 'succeeded' || slice.state === 'cached',
  ).length
  // Every non-succeeded outcome carries the full error anatomy.
  const error =
    outcomeError({
      outcome,
      runError: context.runError,
      cached,
      finished,
      failed: failedSlices.map((slice) => ({ key: slice.key, reason: slice.reason })),
    }) ?? undefined
  const tokensUsed = slices.reduce((sum, slice) => sum + slice.tokensUsed, 0)
  const endedAt = context.now().toISOString()
  input.eventLog.append({
    kind: 'run.finished',
    subjectId: input.runId,
    actor: ACTOR,
    time: endedAt,
    ...(input.validationOnly === true
      ? { validationOnly: true, workspaceClassification: 'validation' as const }
      : {}),
    after: {
      outcome,
      slices: slices.length,
      failed: failedSlices.map((slice) => slice.key),
      ...(error === undefined ? {} : { error: error.code }),
    },
    ...(tokensUsed === 0 ? {} : { tokens: { total: tokensUsed } }),
  })
  notify(context)
  return {
    runId: input.runId,
    task: input.task,
    outcome,
    slices,
    failed: failedSlices.map((slice) => slice.key),
    tokensUsed,
    startedAt: context.startedAt,
    endedAt,
    ...(error === undefined ? {} : { error }),
  }
}

async function runSlice(context: RunContext, index: number): Promise<void> {
  const slice = context.input.slices[index]
  const entry = context.slices[index]
  if (slice === undefined || entry === undefined) return
  const digest = sliceInputDigest({
    task: context.input.task,
    key: slice.key,
    content: sliceContent(slice),
    definition: taskDefinitionFor(context.input, slice),
  })
  entry.digest = digest
  if (reuseCachedSlice(context, slice, entry, digest)) return
  saveSlice(context, slice.key, digest, 'running', 0, null)
  await attemptSlice(context, index, slice, entry, digest)
  notify(context)
}

/**
 * The cached answer's origin proposal (ticket #183), when the cache row
 * carries the envelope succeedSlice wrote: the proposal id and the run
 * that wrote it, which together are the served proposal's identity. A
 * legacy row holds the bare answer and names no origin: both fields stay
 * absent rather than fabricating a run.
 */
function cachedOrigin(result: string | null): { proposalId: string; runId: string } | undefined {
  if (result === null) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(result)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const envelope = parsed as { atlasSliceCache?: unknown; proposalId?: unknown; runId?: unknown }
  return envelope.atlasSliceCache === 1 &&
    typeof envelope.proposalId === 'string' &&
    typeof envelope.runId === 'string'
    ? { proposalId: envelope.proposalId, runId: envelope.runId }
    : undefined
}

/**
 * A succeeded slice with the same digest is reused and reported as cached,
 * unless a Review rejection busted that digest (ticket #183), in which case
 * the rejected outcome is never served and the slice is attempted fresh.
 */
function reuseCachedSlice(
  context: RunContext,
  slice: PlannedSlice,
  entry: SliceResult,
  digest: string,
): boolean {
  if (context.input.cacheBustDigests?.has(digest) === true) return false
  const cached = context.input.cache.findByDigest(context.input.task, digest)
  if (cached === null) return false
  entry.state = 'cached'
  const origin = cachedOrigin(cached.result)
  if (origin !== undefined) {
    entry.proposalId = origin.proposalId
    entry.originRunId = origin.runId
  }
  saveSlice(context, slice.key, digest, 'cached', cached.tokensUsed, cached.result)
  notify(context)
  return true
}

function saveSlice(
  context: RunContext,
  key: string,
  digest: string,
  state: SliceState,
  tokensUsed: number,
  result: string | null,
): void {
  context.input.cache.save({
    key,
    task: context.input.task,
    inputDigest: digest,
    state,
    tokensUsed,
    result,
  })
}

interface SliceAttempt {
  text: string
  tokens: TokenUsage | undefined
  failure: { code: string } | undefined
  warnings: string[]
}

/** One CLI invocation for a slice, with its streamed events gathered. */
async function runAttempt(context: RunContext, slice: PlannedSlice): Promise<SliceAttempt> {
  const { input } = context
  const runner = input.createRunner()
  context.running.add(runner)
  let text = ''
  let tokens: TokenUsage | undefined
  let failure: { code: string } | undefined
  const warnings: string[] = []
  try {
    for await (const event of runner.run(
      buildBundle({
        runId: input.runId,
        task: input.task,
        slice,
        pair: input.pair,
        advisor: input.advisor,
      }),
      { cwd: input.runFolder, model: input.model, timeoutMs: input.timeoutMs },
    )) {
      if (event.type === 'message') {
        text += event.text
      } else if (event.type === 'usage') {
        tokens = tokens === undefined ? event.tokens : addTokenUsage(tokens, event.tokens)
      } else if (event.type === 'result') {
        text = event.text
        if (event.tokens !== undefined) tokens = event.tokens
      } else if (event.type === 'error') {
        failure ??= { code: safeErrorCode(event.code ?? ATLAS_CODES.runFailed) }
      } else if (event.type === 'warning') {
        appendBoundedRunnerWarning(warnings, safeRunnerWarning(event))
      }
    }
  } catch (error) {
    failure ??= {
      code: safeErrorCode(error instanceof AtlasError ? error.code : ATLAS_CODES.runFailed),
    }
  } finally {
    context.running.delete(runner)
  }
  return { text, tokens, failure, warnings }
}

/** Try a slice, retry a failure exactly once, then settle it. */
async function attemptSlice(
  context: RunContext,
  index: number,
  slice: PlannedSlice,
  entry: SliceResult,
  digest: string,
): Promise<void> {
  while (true) {
    if (context.cancelled) {
      cancelSlice(context, slice, entry)
      return
    }
    entry.attempts += 1
    entry.state = 'running'
    notify(context)
    const attempt = await runAttempt(context, slice)
    if (attempt.warnings.length > 0) {
      entry.warnings = mergeBoundedRunnerWarnings(entry.warnings ?? [], attempt.warnings)
    }
    entry.tokensUsed += attempt.tokens?.total ?? 0
    const time = context.now().toISOString()
    if (context.cancelled) {
      cancelSlice(context, slice, entry, attempt.tokens, time)
      return
    }
    const parsed =
      attempt.failure === undefined ? parseAnswer(context.input.task, attempt.text) : null
    if (parsed !== null && 'answer' in parsed) {
      if (
        !succeedSlice(context, index, slice, entry, digest, parsed.answer, attempt.tokens, time)
      ) {
        return
      }
      continue
    }
    const rawReason =
      parsed !== null
        ? `${ATLAS_CODES.runnerOutputInvalid}: ${parsed.reason}`
        : safeSliceFailureReason(attempt.failure?.code)
    const reason = sanitizePersistedSliceReason(rawReason)
    if (!failOrRetry(context, entry, slice.key, digest, reason, attempt.tokens, time)) return
  }
}

/** Log the call, then retry once or settle the slice as failed. True means retry. */
function failOrRetry(
  context: RunContext,
  entry: SliceResult,
  sliceKey: string,
  digest: string,
  reason: string,
  tokens: TokenUsage | undefined,
  time: string,
): boolean {
  logCall(
    context,
    sliceKey,
    entry.attempts,
    'failed',
    tokens,
    {
      reason,
      ...(entry.warnings === undefined ? {} : { warnings: entry.warnings }),
    },
    time,
  )
  if (retryAfterFailure(entry.attempts) === 'retry') return true
  entry.state = 'failed'
  entry.reason = reason
  saveSlice(context, sliceKey, digest, 'failed', entry.tokensUsed, null)
  return false
}

type SliceAnswer =
  | OntologyAnswer
  | AdvisorAnswer
  | MiningAnswer
  | MappingAnswer
  | CriteriaDraftAnswer

function succeedSlice(
  context: RunContext,
  index: number,
  slice: PlannedSlice,
  entry: SliceResult,
  digest: string,
  answer: SliceAnswer,
  tokens: TokenUsage | undefined,
  time: string,
): boolean {
  const validationOnly = context.input.validationOnly === true
  const markProposal = <T extends object>(proposal: T): T =>
    validationOnly ? ({ ...proposal, validationOnly: true } as T) : proposal
  if (context.input.task === 'advisor') {
    const proposal = buildAdvisorProposal({
      id: proposalId(index),
      runId: context.input.runId,
      slice,
      answer: answer as AdvisorAnswer,
      scope: context.input.advisor ?? { itemId: '', module: slice.title },
      createdAt: time,
    })
    writeAdvisorProposal(context.input.cacheDir, context.input.runId, markProposal(proposal))
    entry.proposalId = proposal.id
  } else if (context.input.task === 'mapping') {
    const built = buildMappingProposal({
      id: proposalId(index),
      runId: context.input.runId,
      slice,
      answer: answer as MappingAnswer,
      createdAt: time,
      excludedSignatures: context.input.excludedMappingEntries,
    })
    // Unavailable-tier handling rides on the slice result and the
    // swarm.call event below (ticket #148 review), so dropped entries
    // stay traceable in the run report and the event log.
    if (built.unavailableTiers.length > 0) entry.unavailableTiers = built.unavailableTiers
    else delete entry.unavailableTiers
    if (built.fabricatedTargetPointers.length > 0) {
      entry.fabricatedTargetPointers = built.fabricatedTargetPointers
    } else {
      delete entry.fabricatedTargetPointers
    }
    if (built.answerRefusal !== undefined) {
      const detail =
        built.answerRefusal.missingTiers.length > 0
          ? `missing tiers: ${built.answerRefusal.missingTiers.join(', ')}`
          : `${built.answerRefusal.issues.length} issue${built.answerRefusal.issues.length === 1 ? '' : 's'}`
      const reason = sanitizePersistedSliceReason(
        `${ATLAS_CODES.runnerOutputInvalid}: mapping answer refused: ${detail}`,
      )
      return failOrRetry(context, entry, slice.key, digest, reason, tokens, time)
    }
    if (built.proposal !== null) {
      writeMappingProposal(
        context.input.cacheDir,
        context.input.runId,
        markProposal(built.proposal),
      )
      entry.proposalId = built.proposal.id
    }
  } else if (context.input.task === 'mining') {
    const built = buildMiningProposal({
      id: proposalId(index),
      runId: context.input.runId,
      slice,
      answer: answer as MiningAnswer,
      createdAt: time,
      excludedSignatures: context.input.excludedMinedEntries,
    })
    if (built.proposal !== null) {
      writeMiningProposal(context.input.cacheDir, context.input.runId, markProposal(built.proposal))
      entry.proposalId = built.proposal.id
    }
  } else if (context.input.task === 'criteria-draft') {
    const built = buildCriteriaDraftProposal({
      id: proposalId(index),
      runId: context.input.runId,
      slice,
      answer: answer as CriteriaDraftAnswer,
      createdAt: time,
    })
    if (built.answerRefusal !== undefined) {
      const detail = `${built.answerRefusal.issues.length} issue${built.answerRefusal.issues.length === 1 ? '' : 's'}`
      const reason = sanitizePersistedSliceReason(
        `${ATLAS_CODES.runnerOutputInvalid}: criteria-draft answer refused: ${detail}`,
      )
      return failOrRetry(context, entry, slice.key, digest, reason, tokens, time)
    }
    if (built.proposal !== null) {
      writeCriteriaDraftProposal(
        context.input.cacheDir,
        context.input.runId,
        markProposal(built.proposal),
      )
      entry.proposalId = built.proposal.id
    }
  } else {
    const proposal = buildOntologyProposal({
      id: proposalId(index),
      runId: context.input.runId,
      slice,
      answer: answer as OntologyAnswer,
      createdAt: time,
    })
    writeProposal(context.input.cacheDir, context.input.runId, markProposal(proposal))
    entry.proposalId = proposal.id
  }
  entry.state = 'succeeded'
  delete entry.reason
  // The cached result carries its origin proposal (ticket #183) when one was
  // written, so a later cached hit names the proposal it serves; a slice
  // whose answer built no proposal caches the bare answer as before.
  const cachedResult =
    entry.proposalId === undefined
      ? JSON.stringify(answer)
      : JSON.stringify({
          atlasSliceCache: 1,
          proposalId: entry.proposalId,
          runId: context.input.runId,
          answer,
        })
  saveSlice(context, slice.key, digest, 'succeeded', entry.tokensUsed, cachedResult)
  logCall(
    context,
    slice.key,
    entry.attempts,
    'succeeded',
    tokens,
    {
      ...(entry.warnings === undefined ? {} : { warnings: entry.warnings }),
      ...(entry.proposalId === undefined ? {} : { proposal: entry.proposalId }),
      ...(entry.unavailableTiers === undefined ? {} : { unavailableTiers: entry.unavailableTiers }),
      ...(entry.fabricatedTargetPointers === undefined
        ? {}
        : { fabricatedTargetPointers: entry.fabricatedTargetPointers }),
    },
    time,
  )
  return false
}

/** A running slice when the run is cancelled: kept as failed, with its reason. */
function cancelSlice(
  context: RunContext,
  slice: PlannedSlice,
  entry: SliceResult,
  tokens?: TokenUsage,
  time?: string,
): void {
  entry.state = 'failed'
  entry.reason = 'cancelled'
  if (time !== undefined) {
    logCall(context, slice.key, entry.attempts, 'cancelled', tokens, {}, time)
  }
}

function logCall(
  context: RunContext,
  sliceKey: string,
  attempt: number,
  outcome: 'succeeded' | 'failed' | 'cancelled',
  tokens: TokenUsage | undefined,
  details: Record<string, unknown>,
  time: string,
): void {
  context.input.eventLog.append({
    kind: 'swarm.call',
    subjectId: sliceKey,
    actor: ACTOR,
    time,
    ...(context.input.validationOnly === true
      ? { validationOnly: true, workspaceClassification: 'validation' as const }
      : {}),
    after: { runId: context.input.runId, attempt, outcome, ...details },
    ...(tokens === undefined ? {} : { tokens }),
  })
}

function parseAnswer(task: TaskName, text: string): { answer: SliceAnswer } | { reason: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { reason: safeParseFailureReason('json') }
  }
  const result =
    task === 'advisor'
      ? advisorAnswerSchema.safeParse(parsed)
      : task === 'mining'
        ? miningAnswerSchema.safeParse(parsed)
        : task === 'mapping'
          ? mappingAnswerSchema.safeParse(parsed)
          : task === 'criteria-draft'
            ? criteriaDraftAnswerSchema.safeParse(parsed)
            : ontologyAnswerSchema.safeParse(parsed)
  if (!result.success) {
    const missingTiers = result.error.issues.flatMap((issue) => {
      const match =
        issue.code === 'custom' && issue.path[0] === 'conformance'
          ? /^Missing (tier[0-3]) conformance entry/.exec(issue.message)
          : null
      return match?.[1] === undefined ? [] : [match[1]]
    })
    return { reason: safeParseFailureReason('schema', result.error.issues.length, missingTiers) }
  }
  return { answer: result.data as SliceAnswer }
}
