import { randomUUID } from 'node:crypto'
import type { SqliteDb } from '../graph/db.ts'
import { openDatabase } from '../graph/db.ts'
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
  createdAt: string
  startedAt: string | null
  endedAt: string | null
  error: JobError | null
  preserved: string | null
}

export interface NewJob {
  name: string
  type: string
  startedBy: string
  /** The runner a swarm job runs under, when it has one. */
  runner?: string | null
  /** The model the run was configured with, when one was named. */
  model?: string | null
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
  created_at: string
  started_at: string | null
  ended_at: string | null
  error: string | null
  preserved: string | null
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
    createdAt: row.created_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    error: row.error === null ? null : (JSON.parse(row.error) as JobError),
    preserved: row.preserved,
  }
  return job
}

/** The preserved note every interrupted job carries. */
export const INTERRUPTED_PRESERVED =
  'the previous build is still current; the interrupted job kept its progress record'

/** The error a job gets when its server process ended before it finished. */
export const INTERRUPTED_ERROR: JobError = {
  code: 'interrupted',
  message: 'The server stopped while this job was unfinished',
  why: 'A queued or running job belongs to an earlier server process, which is gone',
  fix: 'Start the job again from the console',
  preserved: INTERRUPTED_PRESERVED,
}

/** Job records in the workspace database, beside the graph. */
export class JobStore {
  private readonly db: SqliteDb

  constructor(path: string) {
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
        `INSERT INTO jobs (id, name, type, state, started_by, done, total, phase, runner, model, created_at)
         VALUES (?, ?, ?, 'queued', ?, 0, NULL, NULL, ?, ?, ?)`,
      )
      .run(id, job.name, job.type, job.startedBy, job.runner ?? null, job.model ?? null, createdAt)
    const created = this.get(id)
    if (created === null) throw new Error(`The job ${id} was not stored`)
    return created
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
   * Mark every job left queued or running by an earlier process as failed with
   * the code `interrupted`. Returns the jobs it changed.
   */
  interruptUnfinished(): JobRecord[] {
    const unfinished = this.db
      .prepare(`SELECT * FROM jobs WHERE state IN ('queued', 'running') ORDER BY rowid ASC`)
      .all() as JobRow[]
    const endedAt = new Date().toISOString()
    const changed: JobRecord[] = []
    for (const row of unfinished) {
      changed.push(
        this.update(row.id, {
          state: 'failed',
          error: INTERRUPTED_ERROR,
          preserved: INTERRUPTED_PRESERVED,
          endedAt,
        }),
      )
    }
    return changed
  }
}
