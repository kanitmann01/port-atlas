import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { openDatabase, openReadOnlyDatabase, type SqliteDb } from '../core/graph/db.ts'
import { migrate } from '../core/graph/migrations.ts'
import type { SliceState } from './rules.ts'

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
  /** When this row was last written (ticket #183): the cache generation a later Review rejection is compared against. */
  updatedAt?: string
}

interface SliceRow {
  key: string
  task: string
  input_digest: string
  state: string
  tokens_used: number
  result: string | null
  updated_at: string
}

function rowToRecord(row: SliceRow): SliceRecord {
  return {
    key: row.key,
    task: row.task,
    inputDigest: row.input_digest,
    state: row.state as SliceState,
    tokensUsed: row.tokens_used,
    result: row.result,
    updatedAt: row.updated_at,
  }
}

export interface SliceCacheOptions {
  /**
   * Read an existing database without migrating: a dry run counts cached
   * slices and writes nothing, even when the slice table is not there yet.
   */
  readonly?: boolean
}

/**
 * The slice cache: one table in the workspace database, keyed by slice key.
 * A rerun reuses a succeeded slice whose input digest matches, and reports it
 * as cached.
 */
export class SliceCache {
  private readonly db: SqliteDb

  constructor(path: string, options: SliceCacheOptions = {}) {
    if (options.readonly === true) {
      this.db = openReadOnlyDatabase(path)
      return
    }
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = openDatabase(path)
    migrate(this.db)
  }

  close(): void {
    this.db.close()
  }

  /** False in a read-only open of a database from before the slice cache. */
  private hasTable(): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'slices'")
        .get() !== undefined
    )
  }

  get(key: string): SliceRecord | null {
    if (!this.hasTable()) return null
    const row = this.db.prepare('SELECT * FROM slices WHERE key = ?').get(key) as
      | SliceRow
      | undefined
    return row === undefined ? null : rowToRecord(row)
  }

  /** A reusable result: a succeeded (or cached) slice with the same task and digest. */
  findByDigest(task: string, digest: string): SliceRecord | null {
    if (!this.hasTable()) return null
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
