import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { EventLog } from '../core/events/log.ts'
import type { GraphStore } from '../core/graph/store.ts'
import { isValidationWorkspace } from '../core/identity/store.ts'
import {
  canonicalSlices,
  isRetryableSwarmJob,
  type JobRecord,
  JobStore,
  sliceNeedsRetry,
} from '../core/jobs/store.ts'
import {
  DB_FILE,
  repositoryByRole,
  repositoryPath,
  type Workspace,
} from '../core/workspace/config.ts'
import { openWorkspaceStore } from '../extract/build.ts'
import { UsageError } from '../shared/usage-error.ts'
import { createRunner } from './adapters.ts'
import { SliceCache } from './cache.ts'
import { describeRunner, type RunnerChoice, selectRunner } from './detect.ts'
import { startLiveSwarmJob } from './live-job.ts'
import {
  type BuildContext,
  openReadOnlyStore,
  type PreparedRun,
  prepareSwarmRun,
  type RunTask,
  readBuildContext,
} from './prepare-run.ts'
import {
  DEFAULT_CONCURRENCY,
  MAX_CONCURRENCY,
  type RunHandle,
  type RunProgress,
  type RunResult,
  startRun,
} from './run.ts'
import { newRunId } from './run-id.ts'

const CANCEL_POLL_MS = 100
const RETRY_TASKS: readonly RunTask[] = [
  'ontology',
  'mining',
  'mapping',
  'advisor',
  'criteria-draft',
]

export interface PlanSwarmRetryOptions {
  workspace: Workspace
  env?: NodeJS.ProcessEnv | undefined
  parentJobId: string
  /** Read-only planning for a preflight or dry run: writes nothing. */
  dryRun?: boolean | undefined
  /** Override the original job's runner (default: the runner it recorded). */
  runner?: string | undefined
  /** Override the original job's model. */
  model?: string | undefined
  /** Worker cap for the retry (default 2, at most 8). */
  concurrency?: number | undefined
}

export interface PlannedSwarmRetry {
  original: JobRecord
  task: RunTask
  prepared: PreparedRun
  runnerName: string
  model: string | null
  concurrency: number
  /** The original slices that ran failed or never started and will be retried. */
  retrySliceKeys: string[]
}

export interface StartSwarmRetryRunOptions {
  startedBy?: string | undefined
  env?: NodeJS.ProcessEnv | undefined
  signal?: AbortSignal | undefined
  now?: (() => Date) | undefined
  runId?: string | undefined
  validationOnly?: boolean | undefined
  onProgress?: ((progress: RunProgress) => void) | undefined
}

export interface SwarmRetryRunHandle {
  job: JobRecord
  result: Promise<RunResult>
  done: Promise<JobRecord>
  cancel(): void
}

function retryError(
  code: string,
  message: string,
  why: string,
  fix: string,
  preserved: string,
): AtlasError {
  return new AtlasError({ code, message, why, fix, preserved })
}

function taskOfJob(job: JobRecord): RunTask {
  if (job.task !== null && (RETRY_TASKS as readonly string[]).includes(job.task)) {
    return job.task as RunTask
  }
  const prefix = job.slices[0]?.key.split(':')[0]
  if (prefix !== undefined && (RETRY_TASKS as readonly string[]).includes(prefix)) {
    return prefix as RunTask
  }
  throw retryError(
    ATLAS_CODES.jobNotRetryable,
    `Job ${job.id} does not name a swarm task`,
    'the job record carries neither a task name nor slice keys that name one',
    'Start a fresh run with atlas run <task>',
    'nothing was changed: the original job record is untouched',
  )
}

function advisorItemIdOf(job: JobRecord): string {
  const slice = job.slices[0]
  if (slice?.itemId != null && slice.itemId !== '') return slice.itemId
  const match = /:Item\/(.+)$/.exec(slice?.key ?? '')
  if (match?.[1] !== undefined && match[1] !== '') return match[1]
  throw retryError(
    ATLAS_CODES.jobRetryPrecondition,
    `Job ${job.id} has no advisor item scope to retry`,
    'the advisor job slices do not name the item whose module they read',
    'Start a fresh advisor run with atlas run advisor --item <id>',
    'nothing was changed: the original job record is untouched',
  )
}

function assertRetryableJob(job: JobRecord): void {
  if (job.state === 'queued' || job.state === 'running') {
    throw retryError(
      ATLAS_CODES.jobRetryActive,
      `Job ${job.id} is still ${job.state}`,
      'An active job cannot be retried; wait for it to finish or cancel it first',
      'Wait for the job to end or stop it, then retry it if it failed',
      'nothing was changed: the active job and its history are untouched',
    )
  }
  if (isRetryableSwarmJob(job)) return
  throw retryError(
    ATLAS_CODES.jobNotRetryable,
    `Job ${job.id} is not a retryable swarm job`,
    job.type !== 'swarm'
      ? `the job type is ${job.type}, and only swarm jobs record retryable slices`
      : job.state === 'succeeded'
        ? 'the job succeeded, and a terminal succeeded job has nothing to retry'
        : job.slices.length === 0
          ? 'the job has no per-slice record, so there is nothing to resume'
          : 'no failed or unstarted slice remains to retry',
    'Start a fresh run when you need one; only failed, interrupted or cancelled swarm jobs with failed or unstarted slices can be retried',
    'nothing was changed: the original job record is untouched',
  )
}

function assertRepositoriesPresent(workspace: Workspace): void {
  for (const role of ['source', 'target'] as const) {
    const repository = repositoryByRole(workspace.config, role)
    const path = repositoryPath(workspace, repository)
    if (!existsSync(path)) {
      throw retryError(
        ATLAS_CODES.repoMissing,
        `${repository.name} is missing`,
        `the configured ${role} repository path ${path} does not exist`,
        `Restore ${repository.name} at its configured path, or run atlas init again with the correct path`,
        'nothing was changed: the original job record is untouched',
      )
    }
  }
}

function retryPrecondition(error: UsageError): AtlasError {
  return retryError(
    ATLAS_CODES.jobRetryPrecondition,
    error.message,
    error.why ?? 'the current workspace can no longer plan the job the way it was run',
    error.fix ?? 'Restore the source, target, graph build and registry inputs, then retry',
    'nothing was changed: the original job record is untouched',
  )
}

/**
 * Read the original job, check every precondition, and plan the slices a
 * retry would run through the same planning path a fresh run uses. It writes
 * nothing: a plan is safe for a CLI preflight, a dry run or a server refusal;
 * only startSwarmRetryRun records and runs the retry job.
 */
export function planSwarmRetry(options: PlanSwarmRetryOptions): PlannedSwarmRetry {
  const dryRun = options.dryRun === true
  const dbPath = join(options.workspace.cacheDir, DB_FILE)
  if (!existsSync(dbPath)) {
    throw retryError(
      ATLAS_CODES.noBuild,
      'No graph build yet',
      'There is no graph database in the workspace to read the job and build from',
      'Run atlas build first',
      'nothing was changed: the retry did not start',
    )
  }
  let original: JobRecord | null
  const reader = new JobStore(dbPath, { readonly: true })
  const validationWorkspace = isValidationWorkspace(options.workspace.registryDir)
  try {
    original = reader.get(options.parentJobId)
    if (original !== null && (original.validationOnly === true) !== validationWorkspace) {
      original = null
    }
    if (original !== null) {
      assertRetryableJob(original)
      const activeChild = reader
        .list()
        .find(
          (job) =>
            job.parentJobId === original?.id &&
            (job.state === 'queued' || job.state === 'running') &&
            (job.validationOnly === true) === validationWorkspace,
        )
      if (activeChild !== undefined) {
        throw retryError(
          ATLAS_CODES.jobRetryInProgress,
          `A retry of job ${original.id} is already running`,
          `job ${activeChild.id} is still active for this original job`,
          'Wait for the running retry to finish, or stop it before starting another',
          'nothing was changed: the original job record is untouched',
        )
      }
    }
  } finally {
    reader.close()
  }
  if (original === null) {
    throw retryError(
      ATLAS_CODES.jobNotFound,
      `No job ${options.parentJobId}`,
      'The job id is not in this workspace database',
      'List the jobs from the Runs screen, then retry the one you meant',
      'nothing was changed: no retry job was recorded',
    )
  }
  const job = original
  const task = taskOfJob(job)
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    throw new UsageError(`--concurrency must be a whole number from 1 to ${MAX_CONCURRENCY}`)
  }
  assertRepositoriesPresent(options.workspace)
  const runnerOverride = options.runner ?? job.runner ?? undefined
  const selectedRunner = selectRunner({
    ...(runnerOverride === undefined ? {} : { override: runnerOverride }),
    preferred: options.workspace.config.runner,
    env: options.env,
  })
  const runner: RunnerChoice = {
    name: selectedRunner.name,
    source: runnerOverride === undefined ? 'preferred' : 'override',
    installed: true,
    adapter: selectedRunner.adapter,
  }
  const model = options.model !== undefined ? options.model : (job.model ?? null)
  const store: GraphStore = dryRun
    ? openReadOnlyStore(options.workspace)
    : openWorkspaceStore(
        options.workspace,
        'nothing was changed: the original job record is untouched',
      )
  let prepared: PreparedRun
  try {
    const build = readBuildContext(options.workspace, store)
    assertPinnedExportsPresent(options.workspace, build, task)
    const itemId = task === 'advisor' ? advisorItemIdOf(job) : undefined
    try {
      prepared = prepareSwarmRun({
        workspace: options.workspace,
        store,
        task,
        ...(itemId === undefined ? {} : { itemId }),
        selectedKeys: canonicalSlices(job.slices).map((slice) => slice.key),
        concurrency,
        runner,
        runnerLabel: describeRunner(runner),
        dryRun,
        build,
      })
    } catch (error) {
      if (error instanceof UsageError) throw retryPrecondition(error)
      throw error
    }
  } finally {
    store.close()
  }
  if (prepared.missingKeys !== undefined && prepared.missingKeys.length > 0) {
    throw retryError(
      ATLAS_CODES.jobRetryPrecondition,
      'The job cannot be retried because its planned slices no longer exist',
      `the current build no longer plans ${prepared.missingKeys.join(', ')}; the graph, registry items or pinned exports changed since the job ran`,
      'Restore the item or source files and rebuild, or start a fresh run',
      'nothing was changed: the original job record is untouched',
    )
  }
  prepared.retryOfJobId = job.id
  const retrySliceKeys = canonicalSlices(job.slices)
    .filter(sliceNeedsRetry)
    .map((slice) => slice.key)
  return {
    original: job,
    task,
    prepared,
    runnerName: selectedRunner.name,
    model,
    concurrency,
    retrySliceKeys,
  }
}

function assertPinnedExportsPresent(
  workspace: Workspace,
  build: BuildContext,
  task: RunTask,
): void {
  if (task !== 'mapping') return
  const target = repositoryByRole(workspace.config, 'target')
  if (build.targetExportDir === '' || !existsSync(build.targetExportDir)) {
    throw retryError(
      ATLAS_CODES.noBuild,
      `The pinned export of ${target.name} is missing`,
      `${target.name}'s pinned export does not exist, so mapping slices cannot read the target side`,
      'Run atlas build again',
      'nothing was changed: the original job record is untouched',
    )
  }
}

/**
 * Record a retry job for a planned original and run its slices through the
 * same swarm runner. The original job record is never written; the new job
 * carries parentJobId (the original), its own run id and fresh per-slice
 * state, and cached succeeded slices are served from the slice cache without
 * invoking the runner. Planning errors throw before anything is created; the
 * job insert itself re-checks the parent and active children atomically.
 */
export function startSwarmRetryRun(
  planned: PlannedSwarmRetry,
  options: StartSwarmRetryRunOptions = {},
): SwarmRetryRunHandle {
  const workspace = planned.prepared.workspace
  const now = options.now ?? (() => new Date())
  const runId = options.runId ?? newRunId(now())
  const eventLog = new EventLog(join(workspace.registryDir, 'events.jsonl'))
  const cache = new SliceCache(join(workspace.cacheDir, DB_FILE))
  const jobs = new JobStore(join(workspace.cacheDir, DB_FILE))
  const runFolder = join(workspace.cacheDir, 'runs', runId)
  const validationOnly = options.validationOnly ?? isValidationWorkspace(workspace.registryDir)
  try {
    const live = startLiveSwarmJob({
      store: jobs,
      runId,
      task: planned.task,
      slices: planned.prepared.slices,
      runnerName: planned.runnerName,
      model: planned.model ?? undefined,
      advisor: planned.prepared.advisorScope,
      parentJobId: planned.original.id,
      startedBy: options.startedBy ?? 'cli',
      validationOnly,
      now,
    })
    const initialJob = jobs.get(live.jobId)
    if (initialJob === null) throw new Error(`The retry job ${live.jobId} was not stored`)
    let handle: RunHandle
    try {
      mkdirSync(runFolder, { recursive: true })
      handle = startRun({
        runId,
        task: planned.task,
        slices: planned.prepared.slices,
        createRunner: () => createRunner(planned.runnerName, { env: options.env ?? process.env }),
        concurrency: planned.concurrency,
        runFolder,
        cacheDir: workspace.cacheDir,
        cache,
        eventLog,
        runnerName: planned.runnerName,
        model: planned.model ?? undefined,
        pair: {
          sourceName: repositoryByRole(workspace.config, 'source').name,
          targetName: repositoryByRole(workspace.config, 'target').name,
        },
        excludedMinedEntries: planned.prepared.excludedMinedEntries,
        excludedMappingEntries: planned.prepared.excludedMappingEntries,
        cacheBustDigests: planned.prepared.cacheBustDigests,
        advisor: planned.prepared.advisorScope,
        validationOnly,
        onProgress: (progress) => {
          live.progress(progress)
          options.onProgress?.(progress)
        },
      })
    } catch (error) {
      live.fail(error)
      throw error
    }
    let externalStopHandled = false
    const onAbort = (): void => {
      if (externalStopHandled) return
      externalStopHandled = true
      handle.cancel()
    }
    if (options.signal?.aborted === true) handle.cancel()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    const cancelWatch = setInterval(() => {
      if (externalStopHandled) return
      const current = jobs.get(live.jobId)
      if (current === null) return
      const interrupted = current.state === 'failed' && current.error?.code === 'interrupted'
      if (current.state !== 'cancelled' && !interrupted) return
      externalStopHandled = true
      handle.cancel()
    }, CANCEL_POLL_MS)
    const cleanup = (): void => {
      clearInterval(cancelWatch)
      options.signal?.removeEventListener('abort', onAbort)
      jobs.close()
      cache.close()
    }
    type RetryOutcome =
      | { ok: true; result: RunResult; job: JobRecord }
      | { ok: false; error: unknown; job: JobRecord }
    const execution: Promise<RetryOutcome> = (async () => {
      try {
        const result = await handle.result
        const job = live.finish(result)
        return { ok: true, result, job }
      } catch (error) {
        const job = live.fail(error)
        return { ok: false, error, job }
      } finally {
        cleanup()
      }
    })()
    const done = execution.then((outcome) => outcome.job)
    const result = execution.then((outcome) => {
      if (!outcome.ok) throw outcome.error
      return outcome.result
    })
    // A server caller watches done, not result: keep an unhandled rejection
    // from a thrown run from becoming an unhandled promise rejection.
    void result.catch(() => undefined)
    return {
      job: initialJob,
      result,
      done,
      cancel: () => handle.cancel(),
    }
  } catch (error) {
    jobs.close()
    cache.close()
    throw error
  }
}
