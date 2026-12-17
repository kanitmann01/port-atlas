import { join } from 'node:path'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { isValidationWorkspace } from '../identity/store.ts'
import { DB_FILE, type Workspace } from '../workspace/config.ts'
import type { JobError, JobRecord } from './store.ts'
import { JobStore } from './store.ts'

/** Progress a job reports: a named phase against a real total. */
export interface JobProgress {
  phase: string
  done: number
  total: number
}

/** What a finished build reports back to its job. */
export interface JobOutcome {
  nodes: number
  edges: number
}

/**
 * The work a build job runs. The CLI wires it (wrapping buildGraph), so core
 * never imports the extract module.
 */
export type JobBuildHandler = (
  onProgress: (progress: JobProgress) => void,
  signal: AbortSignal,
) => Promise<JobOutcome>

/** What a finished sync reports back to its job: records fetched and cached total. */
export interface JobSyncOutcome {
  fetched: number
  total: number
}

/**
 * The work a sync job runs (ticket #15): one read-only pass over the
 * configured target repository through gh. The server wires it wrapping
 * syncTickets, so core never imports the tracker module.
 */
export type JobSyncHandler = (
  onProgress: (progress: JobProgress) => void,
  signal: AbortSignal,
) => Promise<JobSyncOutcome>

/** The error a cancelled sync carries; a settling handler may refine it. */
export const SYNC_CANCELLED_ERROR: JobError = {
  code: ATLAS_CODES.runCancelled,
  message: 'The sync was cancelled',
  why: 'The sync was stopped before it finished',
  fix: 'Start the sync again when you are ready',
  preserved: 'the ticket cache keeps whatever the sync already stored',
}

/** The preserved line a cancelled build carries until its handler settles. */
export const CANCELLED_PRESERVED = 'no cancelled build becomes current'

/** The error a cancelled job carries; a settling handler may refine it. */
export const CANCELLED_ERROR: JobError = {
  code: ATLAS_CODES.buildCancelled,
  message: 'The build was cancelled',
  why: 'The build was stopped before it finished',
  fix: 'Start the build again when you are ready',
  preserved: CANCELLED_PRESERVED,
}

/** The error a cancelled swarm run carries, whether cancelled from the console or the CLI. */
export const SWARM_CANCELLED_ERROR: JobError = {
  code: ATLAS_CODES.runCancelled,
  message: 'The run was cancelled',
  why: 'Cancel starts no new slice and signals the running CLIs',
  fix: 'Run again, or retry the failed slices',
  preserved: 'completed slices stay in the slice cache and their proposals are written',
}

/** What a server-wired swarm retry starter receives from the job runner. */
export interface SwarmRetryStartInput {
  parentJobId: string
  startedBy: string
  signal: AbortSignal
}

/** The retry job a handler created, and the promise settling its final record. */
export interface SwarmRetryStartResult {
  job: JobRecord
  done: Promise<JobRecord>
}

/**
 * Starts a swarm retry job and runs it in the background. The server wires
 * the real swarm retry here; tests may inject a stub. Planning refusals throw
 * coded errors before any job is recorded.
 */
export type SwarmRetryHandler = (input: SwarmRetryStartInput) => SwarmRetryStartResult

export interface JobRunnerOptions {
  workspace: Workspace
  env?: NodeJS.ProcessEnv | undefined
  /** The build to run; without one a started build fails with a clear code. */
  runBuild?: JobBuildHandler | undefined
  /** The sync to run; without one a started sync fails with a clear code. */
  runSync?: JobSyncHandler | undefined
  /** The swarm retry starter; without one a retry is refused with a clear code. */
  runSwarmRetry?: SwarmRetryHandler | undefined
}

function jobError(error: unknown): JobError {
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
    why: 'An unexpected error escaped the build',
    fix: 'Check the console log, then try again',
  }
}

/**
 * Runs long actions as persisted jobs. One build at a time: starting a build
 * while one is queued or running returns that job. A runner made at server
 * start first marks jobs left over from an earlier process as interrupted.
 */
export class JobRunner {
  private readonly store: JobStore
  private readonly runBuildHandler: JobBuildHandler | undefined
  private readonly runSyncHandler: JobSyncHandler | undefined
  private readonly swarmRetryHandler: SwarmRetryHandler | undefined
  private readonly running = new Map<string, Promise<JobRecord>>()
  private readonly controllers = new Map<string, AbortController>()
  private readonly registryDir: string
  private closed = false

  constructor(options: JobRunnerOptions) {
    this.runBuildHandler = options.runBuild
    this.runSyncHandler = options.runSync
    this.swarmRetryHandler = options.runSwarmRetry
    this.store = new JobStore(join(options.workspace.cacheDir, DB_FILE))
    this.registryDir = options.workspace.registryDir
    this.store.interruptUnfinished()
  }

  private currentValidationOnly(): boolean {
    return isValidationWorkspace(this.registryDir)
  }

  private belongsToWorkspace(job: JobRecord): boolean {
    return (job.validationOnly === true) === this.currentValidationOnly()
  }

  get(id: string): JobRecord | null {
    const job = this.store.get(id)
    return job !== null && this.belongsToWorkspace(job) ? job : null
  }

  active(): JobRecord | null {
    const active = this.store.active()
    if (active !== null && this.belongsToWorkspace(active)) return active
    // A cancelled job whose handler has not settled yet is still the one
    // build in flight, so it stays reported until the handler lands.
    for (const id of this.running.keys()) {
      const job = this.store.get(id)
      if (job !== null && job.state === 'cancelled' && this.belongsToWorkspace(job)) return job
    }
    return null
  }

  /** Every stored job in this workspace classification, newest first. */
  list(): JobRecord[] {
    return this.store.list().filter((job) => this.belongsToWorkspace(job))
  }

  /** Start the build job, or return the one already queued or running. */
  startBuild(startedBy = 'console'): JobRecord {
    return this.startJob('Build graph', 'build', startedBy, (job, signal) =>
      this.runJob(
        job,
        signal,
        'Pinning repositories',
        {
          message: 'No build handler is wired into this server',
          why: 'The job runner was made without the build it should run',
          fix: 'Report this: atlas serve should always wire the build',
        },
        CANCELLED_ERROR,
        (onProgress) =>
          this.runBuildHandler === undefined
            ? null
            : this.runBuildHandler(onProgress, signal).then(
                (outcome) => `Built ${outcome.nodes} nodes and ${outcome.edges} edges`,
              ),
      ),
    )
  }

  /**
   * Start the ticket sync job, or return the job already queued or running.
   * One job at a time across both kinds: a sync never runs beside a build,
   * and a second sync request joins the running one instead of starting a
   * competing read (ticket #15 serialises syncs through this one slot).
   */
  startSync(startedBy = 'console'): JobRecord {
    return this.startJob('Sync GitHub tickets', 'sync', startedBy, (job, signal) =>
      this.runJob(
        job,
        signal,
        'Reading GitHub',
        {
          message: 'No sync handler is wired into this server',
          why: 'The job runner was made without the sync it should run',
          fix: 'Report this: atlas serve should always wire the sync',
        },
        SYNC_CANCELLED_ERROR,
        (onProgress) =>
          this.runSyncHandler === undefined
            ? null
            : this.runSyncHandler(onProgress, signal).then(
                (outcome) =>
                  `Synced ${outcome.total} ticket${outcome.total === 1 ? '' : 's'} (${outcome.fetched} fetched)`,
              ),
      ),
    )
  }

  /**
   * Record and start a retry of one failed, partial, interrupted or cancelled
   * swarm job. The handler plans and inserts the retry job (its own immediate
   * transaction re-checks the original and active retries), so a coded refusal
   * throws before anything is recorded. The returned job is running at once;
   * cancel and waitFor work on it like any other server-started job.
   */
  startSwarmRetry(parentJobId: string, startedBy = 'console'): JobRecord {
    if (this.swarmRetryHandler === undefined) {
      throw new AtlasError({
        code: 'ATLAS_INTERNAL',
        message: 'No swarm retry handler is wired into this server',
        why: 'The job runner was made without the swarm retry it should run',
        fix: 'Report this: atlas serve should always wire swarm retries',
        preserved: 'nothing was changed: the original job record is untouched',
      })
    }
    if (this.closed) {
      throw new AtlasError({
        code: 'ATLAS_INTERNAL',
        message: 'The server is shutting down',
        why: 'The job runner was closed before the retry was requested',
        fix: 'Restart atlas serve, then retry the job again',
        preserved: 'nothing was changed: the original job record is untouched',
      })
    }
    const controller = new AbortController()
    let started: SwarmRetryStartResult
    try {
      started = this.swarmRetryHandler({
        parentJobId,
        startedBy,
        signal: controller.signal,
      })
    } catch (error) {
      controller.abort()
      throw error
    }
    const { job, done } = started
    this.controllers.set(job.id, controller)
    this.running.set(job.id, done)
    const cleanup = (): void => {
      if (this.running.get(job.id) === done) this.running.delete(job.id)
      if (this.controllers.get(job.id) === controller) this.controllers.delete(job.id)
    }
    void done.then(cleanup, cleanup)
    return job
  }

  /** Create one job and run it, or return the active job instead of a second. */
  private startJob(
    name: string,
    type: string,
    startedBy: string,
    run: (job: JobRecord, signal: AbortSignal) => Promise<JobRecord>,
  ): JobRecord {
    const active = this.store.active()
    if (active !== null && this.belongsToWorkspace(active)) return active
    // A cancelled job whose handler is still settling is still in flight:
    // starting another job beside it would run two handlers at once.
    for (const id of this.running.keys()) {
      const job = this.store.get(id)
      if (job !== null && job.state === 'cancelled' && this.belongsToWorkspace(job)) return job
    }
    const job = this.store.create({
      name,
      type,
      startedBy,
      ...(this.currentValidationOnly() ? { validationOnly: true } : {}),
    })
    const controller = new AbortController()
    this.controllers.set(job.id, controller)
    const running = run(job, controller.signal)
    this.running.set(job.id, running)
    // The handler-less job settles before it is even registered here, so its
    // runJob finally cannot clean up: this registration always can.
    void running.then(() => {
      if (this.running.get(job.id) === running) this.running.delete(job.id)
      this.controllers.delete(job.id)
    })
    return job
  }

  /**
   * Stop a queued or running job: abort its signal and land it cancelled at
   * once, with endedAt set. The handler's later landing never overwrites the
   * cancelled record, so a handler that ignores the signal and succeeds
   * still ends cancelled, never succeeded. A terminal job comes back
   * unchanged. An unknown id comes back null.
   */
  cancel(id: string): JobRecord | null {
    const job = this.store.get(id)
    if (job === null || !this.belongsToWorkspace(job)) return null
    if (job.state !== 'queued' && job.state !== 'running') return job
    this.controllers.get(id)?.abort()
    const cancelledError =
      job.type === 'sync'
        ? SYNC_CANCELLED_ERROR
        : job.type === 'swarm'
          ? SWARM_CANCELLED_ERROR
          : CANCELLED_ERROR
    // A swarm run's cancel lands in its record, which is the signal its CLI
    // process watches; the record also settles any running slice it reports.
    return this.store.cancel(id, {
      phase: 'Cancelled',
      error: cancelledError,
      preserved: cancelledError.preserved ?? CANCELLED_PRESERVED,
      endedAt: new Date().toISOString(),
      sliceErrorCode: ATLAS_CODES.runCancelled,
    })
  }

  /** Resolve when the job is terminal; a finished job resolves from the store. */
  waitFor(id: string): Promise<JobRecord> {
    const run = this.running.get(id)
    if (run !== undefined) return run
    const job = this.get(id)
    if (job === null) return Promise.reject(new Error(`Unknown job: ${id}`))
    return Promise.resolve(job)
  }

  close(): void {
    this.closed = true
    for (const controller of this.controllers.values()) controller.abort()
    const pending = [...this.running.values()]
    if (pending.length === 0) {
      this.store.close()
      return
    }
    // A running build keeps the database until it settles; its later
    // progress writes are dropped, and the process may exit before it ends.
    void Promise.allSettled(pending).then(() => this.store.close())
  }

  /** Land a job cancelled whose cancel landed no record of its own. */
  private landCancelled(id: string, error: JobError): JobRecord {
    return this.store.update(id, {
      state: 'cancelled',
      phase: 'Cancelled',
      error,
      preserved: error.preserved ?? CANCELLED_PRESERVED,
      endedAt: new Date().toISOString(),
    })
  }

  /**
   * Run one job kind to a landing: the handler reports progress and settles
   * into the phase line a success carries, or null when no handler is wired.
   * Cancelled landings keep the kind's own error, so a cancelled sync never
   * reads as a cancelled build.
   */
  private async runJob(
    job: JobRecord,
    signal: AbortSignal,
    initialPhase: string,
    missing: Omit<JobError, 'code'>,
    cancelledError: JobError,
    execute: (onProgress: (progress: JobProgress) => void) => Promise<string> | null,
  ): Promise<JobRecord> {
    this.store.update(job.id, {
      state: 'running',
      startedAt: new Date().toISOString(),
      phase: initialPhase,
    })
    const running = execute((progress) => {
      if (this.closed || signal.aborted) return
      this.store.update(job.id, {
        phase: progress.phase,
        done: progress.done,
        total: progress.total,
      })
    })
    if (running === null) {
      this.controllers.delete(job.id)
      return this.store.update(job.id, {
        state: 'failed',
        error: { code: 'ATLAS_INTERNAL', ...missing },
        endedAt: new Date().toISOString(),
      })
    }
    try {
      const succeededPhase = await running
      if (this.closed) return this.store.get(job.id) as JobRecord
      const current = this.store.get(job.id) as JobRecord
      if (signal.aborted || current.state === 'cancelled') {
        return current.state === 'cancelled' ? current : this.landCancelled(job.id, cancelledError)
      }
      return this.store.update(job.id, {
        state: 'succeeded',
        phase: succeededPhase,
        endedAt: new Date().toISOString(),
      })
    } catch (error) {
      const details = jobError(error)
      if (this.closed) return this.store.get(job.id) as JobRecord
      const current = this.store.get(job.id) as JobRecord
      if (signal.aborted || details.code === ATLAS_CODES.buildCancelled) {
        // Cancel already landed the record; the handler's own error only
        // refines it, above all with the build's precise preserved line.
        if (current.state === 'cancelled') {
          return this.store.update(job.id, {
            error: details,
            preserved: details.preserved ?? current.preserved,
          })
        }
        return this.landCancelled(job.id, details)
      }
      return this.store.update(job.id, {
        state: 'failed',
        error: details,
        preserved: details.preserved ?? null,
        endedAt: new Date().toISOString(),
      })
    } finally {
      this.running.delete(job.id)
      this.controllers.delete(job.id)
    }
  }
}
