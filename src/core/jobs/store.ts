import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import type { SqliteDb } from '../graph/db.ts'
import { openDatabase, openReadOnlyDatabase } from '../graph/db.ts'
import { migrate } from '../graph/migrations.ts'

/** The six states of the spec's Job contract; never renamed. */
export const JOB_STATES = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'partial',
  'cancelled',
] as const
export type JobState = (typeof JOB_STATES)[number]

/** Per-slice states a live swarm job records, in plain words. */
export const JOB_SLICE_STATES = [
  'pending',
  'running',
  'succeeded',
  'failed',
  'cached',
  'skipped',
] as const
export type JobSliceState = (typeof JOB_SLICE_STATES)[number]

/**
 * One slice of a swarm run, persisted on its job record beside the job
 * totals. It carries enough scope metadata for a run detail and a future
 * retry (key, canonical index, item and target scope, attempts, timestamps,
 * error code and reason, proposal pointer) and never carries the bundle,
 * answer text, environment, credentials or any token secret.
 */
export const jobSliceSchema = z.strictObject({
  key: z.string().min(1),
  /** Position in the planned slice list; the stored order is canonical by it. */
  index: z.number().int().nonnegative(),
  title: z.string().nullable(),
  phase: z.string(),
  state: z.enum(JOB_SLICE_STATES),
  /** The port item this slice is scoped to, when the task has one. */
  itemId: z.string().nullable(),
  /** The advisor module or criteria-draft module scope, when one applies. */
  module: z.string().nullable(),
  /** Mapping slices' target file paths relative to the export root. */
  targetFiles: z.array(z.string()),
  attempts: z.number().int().nonnegative(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().nonnegative().nullable(),
  errorCode: z.string().nullable(),
  reason: z.string().nullable(),
  proposalId: z.string().nullable(),
  originRunId: z.string().nullable(),
})
export type JobSlice = z.infer<typeof jobSliceSchema>

const jobSlicesSchema = z.array(jobSliceSchema)
const failedSlicesSchema = z.array(z.string())

/** The error anatomy a failed job carries, same fields as an AtlasError. */
export interface JobError {
  code: string
  message: string
  why?: string
  fix?: string
  preserved?: string
}

/**
 * One long action, persisted: the spec's Job row. `runner` and `model` name
 * the coding-agent CLI and model a swarm run used, when the job is one;
 * other jobs (builds, syncs) leave both null and the Runs screen says so.
 * `slices` carries the canonical per-slice state of a swarm run (empty for
 * other job kinds and for historical rows), and `failedSlices` names its
 * failed slice keys in slice order.
 */
export interface JobRecord {
  id: string
  name: string
  type: string
  state: JobState
  startedBy: string
  done: number
  total: number | null
  phase: string | null
  runner: string | null
  model: string | null
  /** The swarm task name (ontology, mining, mapping, advisor, criteria-draft), null for other jobs. */
  task: string | null
  /** The job this retry resumed, or null for a job that was not a retry. */
  parentJobId: string | null
  /** The run id a swarm job wrote its proposals under, when it has one. */
  runId: string | null
  createdAt: string
  startedAt: string | null
  endedAt: string | null
  error: JobError | null
  preserved: string | null
  slices: JobSlice[]
  failedSlices: string[]
  /** True when this job ran in an isolated validation-classified workspace simulation. */
  validationOnly?: boolean
}

export interface NewJob {
  name: string
  type: string
  startedBy: string
  /** The runner a swarm job runs under, when it has one. */
  runner?: string | null
  /** The model the run was configured with, when one was named. */
  model?: string | null
  /** The swarm task name, when the job is a swarm run. */
  task?: string | null
  /** The original job a retry resumes, when this job is one. */
  parentJobId?: string | null
  /** The run id a swarm run writes under, when it has one. */
  runId?: string | null
  /** True when a validation-classified workspace simulation started this job. */
  validationOnly?: boolean
}

export interface JobPatch {
  state?: JobState
  done?: number
  total?: number | null
  phase?: string | null
  runner?: string | null
  model?: string | null
  startedAt?: string | null
  endedAt?: string | null
  error?: JobError | null
  preserved?: string | null
  slices?: JobSlice[]
  failedSlices?: string[]
}

/** What creating a live swarm job records at the moment its run starts. */
export interface SwarmStart {
  phase: string
  total: number
  startedAt: string
  slices: JobSlice[]
}

/** A live progress update over a running swarm job: no terminal state fields. */
export interface SwarmProgressPatch {
  phase: string
  done: number
  total: number
  slices: JobSlice[]
}

/** The terminal snapshot a settled swarm run writes onto its job record. */
export interface SwarmFinish {
  state: 'succeeded' | 'failed' | 'partial' | 'cancelled'
  done: number
  total: number
  phase: string
  endedAt: string
  error: JobError | null
  preserved: string | null
  slices: JobSlice[]
}

/** What cancelling a job records; a swarm job also settles its running slice. */
export interface JobCancelInput {
  phase: string
  error: JobError
  preserved: string
  endedAt: string
  /** Error code on a running slice that was interrupted by the cancel. */
  sliceErrorCode?: string
}

interface JobRow {
  id: string
  name: string
  type: string
  state: string
  started_by: string
  done: number
  total: number | null
  phase: string | null
  runner: string | null
  model: string | null
  task: string | null
  parent_job_id: string | null
  run_id: string | null
  created_at: string
  started_at: string | null
  ended_at: string | null
  error: string | null
  preserved: string | null
  slices: string | null
  failed_slices: string | null
  validation_only?: number | null
}

/**
 * Parse a stored JSON column defensively: absent, malformed or schema-invalid
 * content reads as the empty fallback, so one corrupt historical row never
 * breaks the whole job list.
 */
function parseJson<T>(raw: string | null, schema: z.ZodType<T>, fallback: T): T {
  if (raw === null || raw === '') return fallback
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return fallback
  }
  const result = schema.safeParse(parsed)
  return result.success ? result.data : fallback
}

/** Parse a stored job error defensively without discarding a readable anatomy. */
function parseStoredError(raw: string | null): JobError | null {
  if (raw === null || raw === '') return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as { code?: unknown }).code === 'string' &&
      typeof (parsed as { message?: unknown }).message === 'string'
    ) {
      return parsed as JobError
    }
  } catch {
    // fall through to the coded unreadable error
  }
  return { code: 'ATLAS_INTERNAL', message: 'The stored job error is unreadable' }
}

function rowToJob(row: JobRow): JobRecord {
  const job: JobRecord = {
    id: row.id,
    name: row.name,
    type: row.type,
    state: row.state as JobState,
    startedBy: row.started_by,
    done: row.done,
    total: row.total,
    phase: row.phase,
    runner: row.runner,
    model: row.model,
    task: row.task ?? null,
    parentJobId: row.parent_job_id ?? null,
    runId: row.run_id ?? null,
    createdAt: row.created_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    error: parseStoredError(row.error),
    preserved: row.preserved,
    slices: parseJson(row.slices, jobSlicesSchema, []),
    failedSlices: parseJson(row.failed_slices, failedSlicesSchema, []),
    ...(row.validation_only === 1 ? { validationOnly: true } : {}),
  }
  return job
}

/** The stored slice list in canonical plan order, sorted by its index. */
export function canonicalSlices(slices: readonly JobSlice[]): JobSlice[] {
  return [...slices].sort((left, right) => left.index - right.index)
}

/** The keys of the failed slices, in canonical slice order. */
export function failedSliceKeys(slices: readonly JobSlice[]): string[] {
  return canonicalSlices(slices)
    .filter((slice) => slice.state === 'failed')
    .map((slice) => slice.key)
}

/** How many slices count as done: those that succeeded or came from the cache. */
export function completedSliceCount(slices: readonly JobSlice[]): number {
  return slices.filter((slice) => slice.state === 'succeeded' || slice.state === 'cached').length
}

/** Whether one slice is still to run on a retry: failed or never started. */
export function sliceNeedsRetry(slice: Pick<JobSlice, 'state'>): boolean {
  return slice.state !== 'succeeded' && slice.state !== 'cached'
}

/** Whether a job is a retryable swarm job: terminal, with failed or unstarted slices. */
export function isRetryableSwarmJob(job: JobRecord): boolean {
  if (job.type !== 'swarm') return false
  if (job.state !== 'failed' && job.state !== 'partial' && job.state !== 'cancelled') return false
  if (job.slices.length === 0) return false
  return job.slices.some(sliceNeedsRetry)
}

function elapsedMs(startedAt: string | null, finishedAt: string | null): number | null {
  if (startedAt === null || finishedAt === null) return null
  const elapsed = Date.parse(finishedAt) - Date.parse(startedAt)
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null
}

/** The preserved note every interrupted job carries. */
export const INTERRUPTED_PRESERVED =
  'the previous build is still current; the interrupted job kept its progress record'

/** The preserved note an interrupted swarm job carries, naming its slices. */
export const INTERRUPTED_SWARM_PRESERVED =
  'the interrupted run kept its per-slice progress record; failed, succeeded and unstarted slices are kept for a retry'

/** The error a job gets when its server process ended before it finished. */
export const INTERRUPTED_ERROR: JobError = {
  code: 'interrupted',
  message: 'The server stopped while this job was unfinished',
  why: 'A queued or running job belongs to an earlier server process, which is gone',
  fix: 'Start the job again from the console',
  preserved: INTERRUPTED_PRESERVED,
}

/** Test seam for deterministic interruption interleaving inside the transaction. */
export interface InterruptUnfinishedOptions {
  beforeUpdate?: (job: JobRecord) => void
}

export interface JobStoreOptions {
  /**
   * Open an existing database without migrating: a dry run reads jobs and
   * writes nothing, even when the database predates a newer jobs column.
   */
  readonly?: boolean
}

/** Job records in the workspace database, beside the graph. */
export class JobStore {
  private readonly db: SqliteDb

  constructor(path: string, options: JobStoreOptions = {}) {
    if (options.readonly === true) {
      this.db = openReadOnlyDatabase(path)
      return
    }
    this.db = openDatabase(path)
    migrate(this.db)
  }

  close(): void {
    this.db.close()
  }

  create(job: NewJob): JobRecord {
    const id = randomUUID()
    const createdAt = new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO jobs
           (id, name, type, state, started_by, done, total, phase, runner, model, task, parent_job_id, run_id, created_at, validation_only)
         VALUES (?, ?, ?, 'queued', ?, 0, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        job.name,
        job.type,
        job.startedBy,
        job.runner ?? null,
        job.model ?? null,
        job.task ?? null,
        job.parentJobId ?? null,
        job.runId ?? null,
        createdAt,
        job.validationOnly === true ? 1 : 0,
      )
    const created = this.get(id)
    if (created === null) throw new Error(`The job ${id} was not stored`)
    return created
  }

  /**
   * Create a running swarm job in one transaction with its initial canonical
   * slice list, total and phase, so watchers never see a half-started record.
   * A retry job (one carrying parentJobId) re-checks in the same immediate
   * transaction that its original job is still retryable and that no retry of
   * it is already active, so two concurrent retries never both start.
   */
  createSwarmJob(job: NewJob, start: SwarmStart): JobRecord {
    const insert = (): JobRecord => {
      const id = randomUUID()
      const createdAt = new Date().toISOString()
      const slices = canonicalSlices(start.slices)
      this.db
        .prepare(
          `INSERT INTO jobs
             (id, name, type, state, started_by, done, total, phase, runner, model, task, parent_job_id, run_id,
              created_at, started_at, slices, failed_slices, validation_only)
           VALUES (?, ?, ?, 'running', ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          job.name,
          job.type,
          job.startedBy,
          start.total,
          start.phase,
          job.runner ?? null,
          job.model ?? null,
          job.task ?? null,
          job.parentJobId ?? null,
          job.runId ?? null,
          createdAt,
          start.startedAt,
          JSON.stringify(slices),
          JSON.stringify(failedSliceKeys(slices)),
          job.validationOnly === true ? 1 : 0,
        )
      const created = this.get(id)
      if (created === null) throw new Error(`The job ${id} was not stored`)
      return created
    }
    if (job.parentJobId === undefined || job.parentJobId === null) return insert()
    const parentJobId = job.parentJobId
    const run = this.db.transaction((): JobRecord => {
      const parent = this.get(parentJobId)
      if (parent === null) {
        throw new AtlasError({
          code: ATLAS_CODES.jobNotFound,
          message: `No job ${parentJobId}`,
          why: 'The job id is not in this workspace database',
          fix: 'List the jobs from the Runs screen, then retry the one you meant',
          preserved: 'nothing was changed: no retry job was recorded',
        })
      }
      if (parent.state === 'queued' || parent.state === 'running') {
        throw new AtlasError({
          code: ATLAS_CODES.jobRetryActive,
          message: `Job ${parentJobId} is still ${parent.state}`,
          why: 'An active job cannot be retried; wait for it to finish or cancel it first',
          fix: 'Wait for the job to end or stop it, then retry it if it failed',
          preserved: 'nothing was changed: the active job and its history are untouched',
        })
      }
      if (!isRetryableSwarmJob(parent)) {
        throw new AtlasError({
          code: ATLAS_CODES.jobNotRetryable,
          message: `Job ${parentJobId} is not a retryable swarm job`,
          why:
            parent.type !== 'swarm'
              ? `the job type is ${parent.type}, and only swarm jobs record retryable slices`
              : parent.state === 'succeeded'
                ? 'the job succeeded, and a terminal succeeded job has nothing to retry'
                : parent.slices.length === 0
                  ? 'the job has no per-slice record, so there is nothing to resume'
                  : 'no failed or unstarted slice remains to retry',
          fix: 'Start a fresh run when you need one; only failed, interrupted or cancelled swarm jobs with failed or unstarted slices can be retried',
          preserved: 'nothing was changed: the original job record is untouched',
        })
      }
      const activeChild = this.db
        .prepare(
          `SELECT id FROM jobs WHERE parent_job_id = ? AND state IN ('queued', 'running') LIMIT 1`,
        )
        .get(parentJobId) as { id: string } | undefined
      if (activeChild !== undefined) {
        throw new AtlasError({
          code: ATLAS_CODES.jobRetryInProgress,
          message: `A retry of job ${parentJobId} is already running`,
          why: `job ${activeChild.id} is still active for this original job`,
          fix: 'Wait for the running retry to finish, or stop it before starting another',
          preserved: 'nothing was changed: the original job record is untouched',
        })
      }
      return insert()
    })
    return run.immediate()
  }

  get(id: string): JobRecord | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined
    return row === undefined ? null : rowToJob(row)
  }

  /** The newest job that is queued or running, or null. */
  active(): JobRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM jobs WHERE state IN ('queued', 'running')
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get() as JobRow | undefined
    return row === undefined ? null : rowToJob(row)
  }

  /** Every job, newest first. */
  list(): JobRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM jobs ORDER BY created_at DESC, rowid DESC')
      .all() as JobRow[]
    return rows.map(rowToJob)
  }

  update(id: string, patch: JobPatch): JobRecord {
    const sets: string[] = []
    const params: unknown[] = []
    const set = (column: string, value: unknown): void => {
      sets.push(`${column} = ?`)
      params.push(value)
    }
    if (patch.state !== undefined) set('state', patch.state)
    if (patch.done !== undefined) set('done', patch.done)
    if (patch.total !== undefined) set('total', patch.total)
    if (patch.phase !== undefined) set('phase', patch.phase)
    if (patch.runner !== undefined) set('runner', patch.runner)
    if (patch.model !== undefined) set('model', patch.model)
    if (patch.startedAt !== undefined) set('started_at', patch.startedAt)
    if (patch.endedAt !== undefined) set('ended_at', patch.endedAt)
    if (patch.error !== undefined)
      set('error', patch.error === null ? null : JSON.stringify(patch.error))
    if (patch.preserved !== undefined) set('preserved', patch.preserved)
    if (patch.slices !== undefined) {
      const slices = canonicalSlices(patch.slices)
      set('slices', JSON.stringify(slices))
      set('failed_slices', JSON.stringify(patch.failedSlices ?? failedSliceKeys(slices)))
    } else if (patch.failedSlices !== undefined) {
      set('failed_slices', JSON.stringify(patch.failedSlices))
    }
    if (sets.length > 0) {
      const result = this.db
        .prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`)
        .run(...params, id)
      if (result.changes === 0) throw new Error(`Unknown job: ${id}`)
    }
    const updated = this.get(id)
    if (updated === null) throw new Error(`Unknown job: ${id}`)
    return updated
  }

  /**
   * Update a live swarm job's phase, progress and canonical slices, but only
   * while it is still queued or running: a cancel or an interrupt landing
   * first wins atomically, and this returns the record as it now stands.
   */
  updateSwarmProgress(id: string, patch: SwarmProgressPatch): JobRecord | null {
    const slices = canonicalSlices(patch.slices)
    this.db
      .prepare(
        `UPDATE jobs
         SET phase = ?, done = ?, total = ?, slices = ?, failed_slices = ?
         WHERE id = ? AND state IN ('queued', 'running')`,
      )
      .run(
        patch.phase,
        patch.done,
        patch.total,
        JSON.stringify(slices),
        JSON.stringify(failedSliceKeys(slices)),
        id,
      )
    return this.get(id)
  }

  /**
   * Land a settled swarm run's terminal state, progress and slices. A cancel
   * that landed first keeps the job cancelled (its state, error and preserved
   * note) while still recording the final slice snapshot; an interrupt that
   * landed first keeps the interrupted record untouched.
   */
  finishSwarmJob(id: string, finish: SwarmFinish): JobRecord {
    const slices = canonicalSlices(finish.slices)
    const failed = failedSliceKeys(slices)
    const normal = this.db
      .prepare(
        `UPDATE jobs
         SET state = ?, done = ?, total = ?, phase = ?, ended_at = ?,
             error = ?, preserved = ?, slices = ?, failed_slices = ?
         WHERE id = ? AND state IN ('queued', 'running')`,
      )
      .run(
        finish.state,
        finish.done,
        finish.total,
        finish.phase,
        finish.endedAt,
        finish.error === null ? null : JSON.stringify(finish.error),
        finish.preserved,
        JSON.stringify(slices),
        JSON.stringify(failed),
        id,
      )
    if (normal.changes === 1) {
      const updated = this.get(id)
      if (updated === null) throw new Error(`Unknown job: ${id}`)
      return updated
    }
    const current = this.get(id)
    if (current === null) throw new Error(`Unknown job: ${id}`)
    if (current.state === 'cancelled') {
      this.db
        .prepare(
          `UPDATE jobs
           SET done = ?, total = ?, phase = 'Cancelled', slices = ?, failed_slices = ?
           WHERE id = ? AND state = 'cancelled'`,
        )
        .run(finish.done, finish.total, JSON.stringify(slices), JSON.stringify(failed), id)
      return this.get(id) as JobRecord
    }
    return current
  }

  /**
   * Cancel a queued or running job atomically: a job already terminal comes
   * back unchanged. For a swarm job the running slice is settled failed with
   * the cancel code so the record reads honestly even if its process is gone;
   * unstarted slices stay pending for retry.
   */
  cancel(id: string, input: JobCancelInput): JobRecord | null {
    // An immediate transaction takes the write lock before reading, so a
    // concurrent progress write either commits first (and is seen in the
    // snapshot settled here) or waits and then fails its running predicate.
    const run = this.db.transaction((): JobRecord | null => {
      const current = this.get(id)
      if (current === null) return null
      if (current.state !== 'queued' && current.state !== 'running') return current
      const hasSlices = current.slices.length > 0
      const cancelledCode = input.sliceErrorCode ?? input.error.code
      const slices = hasSlices
        ? current.slices.map((slice) => {
            if (slice.state === 'running') {
              return {
                ...slice,
                state: 'failed' as const,
                phase: 'Cancelled',
                errorCode: cancelledCode,
                reason: 'cancelled',
                finishedAt: input.endedAt,
                durationMs: elapsedMs(slice.startedAt, input.endedAt),
              }
            }
            if (slice.state === 'pending') {
              return {
                ...slice,
                state: 'skipped' as const,
                phase: 'Skipped',
                errorCode: cancelledCode,
                reason: 'not started: run cancelled',
                finishedAt: input.endedAt,
                durationMs: null,
              }
            }
            return slice
          })
        : current.slices
      const failed = failedSliceKeys(slices)
      const result = hasSlices
        ? this.db
            .prepare(
              `UPDATE jobs
               SET state = 'cancelled', phase = ?, error = ?, preserved = ?, ended_at = ?,
                   slices = ?, failed_slices = ?
               WHERE id = ? AND state IN ('queued', 'running')`,
            )
            .run(
              input.phase,
              JSON.stringify(input.error),
              input.preserved,
              input.endedAt,
              JSON.stringify(canonicalSlices(slices)),
              JSON.stringify(failed),
              id,
            )
        : this.db
            .prepare(
              `UPDATE jobs
               SET state = 'cancelled', phase = ?, error = ?, preserved = ?, ended_at = ?
               WHERE id = ? AND state IN ('queued', 'running')`,
            )
            .run(input.phase, JSON.stringify(input.error), input.preserved, input.endedAt, id)
      if (result.changes === 0) return this.get(id)
      return this.get(id)
    })
    return run.immediate()
  }

  /**
   * Mark every job left queued or running by an earlier process as failed with
   * the code `interrupted`. Returns the jobs it changed. The read and every
   * conditional update run in one immediate transaction, so a concurrent
   * finish or cancel that landed first keeps its terminal snapshot and slices
   * are never overwritten. A swarm job keeps its per-slice record: succeeded,
   * failed, cached and unstarted slices keep their states, and only a slice
   * still marked running becomes failed with code `interrupted`, so a retry
   * can identify every slice.
   */
  interruptUnfinished(options: InterruptUnfinishedOptions = {}): JobRecord[] {
    const endedAt = new Date().toISOString()
    const run = this.db.transaction((): JobRecord[] => {
      const unfinished = this.db
        .prepare(`SELECT id FROM jobs WHERE state IN ('queued', 'running') ORDER BY rowid ASC`)
        .all() as Array<{ id: string }>
      const changed: JobRecord[] = []
      for (const row of unfinished) {
        const snapshot = this.get(row.id)
        if (snapshot === null) continue
        if (snapshot.state !== 'queued' && snapshot.state !== 'running') continue
        options.beforeUpdate?.(snapshot)
        const job = this.get(row.id)
        if (job === null) continue
        if (job.state !== 'queued' && job.state !== 'running') continue
        const isSwarm = job.type === 'swarm'
        const error = isSwarm
          ? { ...INTERRUPTED_ERROR, preserved: INTERRUPTED_SWARM_PRESERVED }
          : INTERRUPTED_ERROR
        const preserved = isSwarm ? INTERRUPTED_SWARM_PRESERVED : INTERRUPTED_PRESERVED
        const hasSlices = job.slices.length > 0
        const slices = hasSlices
          ? job.slices.map((slice) =>
              slice.state === 'running'
                ? {
                    ...slice,
                    state: 'failed' as const,
                    phase: 'Interrupted',
                    errorCode: 'interrupted',
                    reason: INTERRUPTED_ERROR.message,
                    finishedAt: endedAt,
                    durationMs: elapsedMs(slice.startedAt, endedAt),
                  }
                : slice,
            )
          : job.slices
        const result = hasSlices
          ? this.db
              .prepare(
                `UPDATE jobs
                 SET state = 'failed', error = ?, preserved = ?, ended_at = ?,
                     slices = ?, failed_slices = ?
                 WHERE id = ? AND state IN ('queued', 'running')`,
              )
              .run(
                JSON.stringify(error),
                preserved,
                endedAt,
                JSON.stringify(canonicalSlices(slices)),
                JSON.stringify(failedSliceKeys(slices)),
                job.id,
              )
          : this.db
              .prepare(
                `UPDATE jobs
                 SET state = 'failed', error = ?, preserved = ?, ended_at = ?
                 WHERE id = ? AND state IN ('queued', 'running')`,
              )
              .run(JSON.stringify(error), preserved, endedAt, job.id)
        if (result.changes === 0) continue
        const updated = this.get(job.id)
        if (updated !== null) changed.push(updated)
      }
      return changed
    })
    return run.immediate()
  }
}
