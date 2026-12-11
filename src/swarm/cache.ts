import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { SliceState } from './rules.ts'
import { type SqliteDb, openDatabase } from '../core/graph/db.ts'
import { migrate } from '../core/graph/migrations.ts'

/** One row of the slices table, following the spec's Slice record. */
export interface SliceRecord {
  key: string
  task: string
  /** Digest of the slice's input; equal digests may reuse a succeeded result. */
  inputDigest: string
  state: SliceState
  tokensUsed: number
  /** The validated answer, as JSON text, or null. */
  result: string | null
}

interface SliceRow {
  key: string
  task: string
  input_digest: string
  state: string
  tokens_used: number
  result: string | null
}

function rowToRecord(row: SliceRow): SliceRecord {
  return {
    key: row.key,
    task: row.task,
    inputDigest: row.input_digest,
    state: row.state as SliceState,
    tokensUsed: row.tokens_used,
    result: row.result,
  }
}

/**
 * The slice cache: one table in the workspace database, keyed by slice key.
 * A rerun reuses a succeeded slice whose input digest matches, and reports it
 * as cached.
 */
export class SliceCache {
  private readonly db: SqliteDb

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = openDatabase(path)
    migrate(this.db)
  }

  close(): void {
    this.db.close()
  }

  get(key: string): SliceRecord | null {
    const row = this.db.prepare('SELECT * FROM slices WHERE key = ?').get(key) as
      | SliceRow
      | undefined
    return row === undefined ? null : rowToRecord(row)
  }

  /** A reusable result: a succeeded (or cached) slice with the same task and digest. */
  findByDigest(task: string, digest: string): SliceRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM slices
         WHERE task = ? AND input_digest = ? AND state IN ('succeeded', 'cached')
         ORDER BY updated_at DESC, key ASC LIMIT 1`,
      )
      .get(task, digest) as SliceRow | undefined
    return row === undefined ? null : rowToRecord(row)
  }

  save(record: SliceRecord): void {
    this.db
      .prepare(
        `INSERT INTO slices (key, task, input_digest, state, tokens_used, result, updated_at)
         VALUES (@key, @task, @inputDigest, @state, @tokensUsed, @result, @updatedAt)
         ON CONFLICT(key) DO UPDATE SET
           task = excluded.task,
           input_digest = excluded.input_digest,
           state = excluded.state,
           tokens_used = excluded.tokens_used,
           result = excluded.result,
           updated_at = excluded.updated_at`,
      )
      .run({ ...record, updatedAt: new Date().toISOString() })
  }
}
