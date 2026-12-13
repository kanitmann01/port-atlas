import { join } from 'node:path'
import { AtlasError } from '../errors.ts'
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
export type JobBuildHandler = (onProgress: (progress: JobProgress) => void) => Promise<JobOutcome>

export interface JobRunnerOptions {
  workspace: Workspace
  env?: NodeJS.ProcessEnv | undefined
  /** The build to run; without one a started build fails with a clear code. */
  runBuild?: JobBuildHandler | undefined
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
  private readonly running = new Map<string, Promise<JobRecord>>()
  private closed = false

  constructor(options: JobRunnerOptions) {
    this.runBuildHandler = options.runBuild
    this.store = new JobStore(join(options.workspace.cacheDir, DB_FILE))
    this.store.interruptUnfinished()
  }

  get(id: string): JobRecord | null {
    return this.store.get(id)
  }

  active(): JobRecord | null {
    return this.store.active()
  }

  /** Every stored job, newest first (the history the Runs list route pages). */
  list(): JobRecord[] {
    return this.store.list()
  }

  /** Start the build job, or return the one already queued or running. */
  startBuild(startedBy = 'console'): JobRecord {
    const active = this.store.active()
    if (active !== null) return active
    const job = this.store.create({ name: 'Build graph', type: 'build', startedBy })
    const run = this.runBuild(job)
    this.running.set(job.id, run)
    return job
  }

  /** Resolve when the job is terminal; a finished job resolves from the store. */
  waitFor(id: string): Promise<JobRecord> {
    const run = this.running.get(id)
    if (run !== undefined) return run
    const job = this.store.get(id)
    if (job === null) return Promise.reject(new Error(`Unknown job: ${id}`))
    return Promise.resolve(job)
  }

  close(): void {
    this.closed = true
    const pending = [...this.running.values()]
    if (pending.length === 0) {
      this.store.close()
      return
    }
    // A running build keeps the database until it settles; its later
    // progress writes are dropped, and the process may exit before it ends.
    void Promise.allSettled(pending).then(() => this.store.close())
  }

  private async runBuild(job: JobRecord): Promise<JobRecord> {
    this.store.update(job.id, {
      state: 'running',
      startedAt: new Date().toISOString(),
      phase: 'Pinning repositories',
    })
    const handler = this.runBuildHandler
    if (handler === undefined) {
      return this.store.update(job.id, {
        state: 'failed',
        error: {
          code: 'ATLAS_INTERNAL',
          message: 'No build handler is wired into this server',
          why: 'The job runner was made without the build it should run',
          fix: 'Report this: atlas serve should always wire the build',
        },
        endedAt: new Date().toISOString(),
      })
    }
    try {
      const outcome = await handler((progress) => {
        if (this.closed) return
        this.store.update(job.id, {
          phase: progress.phase,
          done: progress.done,
          total: progress.total,
        })
      })
      if (this.closed) return this.store.get(job.id) as JobRecord
      return this.store.update(job.id, {
        state: 'succeeded',
        phase: `Built ${outcome.nodes} nodes and ${outcome.edges} edges`,
        endedAt: new Date().toISOString(),
      })
    } catch (error) {
      const details = jobError(error)
      if (this.closed) return this.store.get(job.id) as JobRecord
      return this.store.update(job.id, {
        state: 'failed',
        error: details,
        preserved: details.preserved ?? null,
        endedAt: new Date().toISOString(),
      })
    } finally {
      this.running.delete(job.id)
    }
  }
}
