import { z } from 'zod'
import type { SqliteDb } from '../core/graph/db.ts'
import { openDatabase } from '../core/graph/db.ts'
import { migrate } from '../core/graph/migrations.ts'
import { type TicketFacts, ticketFactsSchema, ticketKindSchema } from '../shared/contracts.ts'
import { itemIdSchema } from '../shared/ids.ts'

/**
 * The marker in an issue body: an HTML comment, one or more per body, exactly
 * `<!-- port-atlas: F-012 -->`. The id must be a valid item id.
 */
const MARKER_CANDIDATE = /<!-- port-atlas: (\S+) -->/g

/**
 * Drop fenced code blocks and quoted lines: a marker there is an example or
 * someone else's words, not a claim that this ticket belongs to the item.
 */
function withoutExamples(body: string): string {
  const kept: string[] = []
  let fence: string | null = null
  for (const line of body.split(/\r?\n/)) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fence !== null) {
      if (fenceMatch?.[1]?.startsWith(fence[0] ?? '')) fence = null
      continue
    }
    if (fenceMatch?.[1] !== undefined) {
      fence = fenceMatch[1]
      continue
    }
    if (/^\s*>/.test(line)) continue
    kept.push(line)
  }
  return kept.join('\n')
}

/** The marker an issue body carries for one item, exactly as {@link parseMarkers} reads it. */
export function portAtlasMarker(itemId: string): string {
  return `<!-- port-atlas: ${itemId} -->`
}

/** The item ids a body marks, in order of appearance, each once. */
export function parseMarkers(body: string): string[] {
  const ids: string[] = []
  for (const match of withoutExamples(body).matchAll(MARKER_CANDIDATE)) {
    const id = match[1]
    if (id === undefined || ids.includes(id)) continue
    if (!itemIdSchema.safeParse(id).success) continue
    ids.push(id)
  }
  return ids
}

export const ticketStateSchema = z.enum(['open', 'closed', 'merged'])
export type TicketState = z.infer<typeof ticketStateSchema>

/**
 * One cached issue or pull request. It is keyed by number and keeps the
 * updated-at time the watermark is computed from; the state fields mirror
 * `ticketFactsSchema` so the status engine can be fed from the cache.
 */
export const ticketRecordSchema = z
  .object({
    number: z.number().int().positive(),
    kind: ticketKindSchema,
    title: z.string(),
    state: ticketStateSchema,
    /** GitHub's raw close reason, kept as sent (completed, not_planned, reopened, ...). */
    stateReason: z.string().min(1).optional(),
    labels: z.array(z.string()),
    body: z.string(),
    url: z.string().min(1),
    createdAt: z.iso.datetime({ offset: true }),
    updatedAt: z.iso.datetime({ offset: true }),
    closedAt: z.iso.datetime({ offset: true }).optional(),
    mergedAt: z.iso.datetime({ offset: true }).optional(),
    /** The item ids the body marks, parsed from the port-atlas comment. */
    itemIds: z.array(itemIdSchema),
    fetchedAt: z.iso.datetime({ offset: true }),
  })
  .superRefine((ticket, ctx) => {
    if (ticket.state === 'merged' && ticket.kind !== 'pr') {
      ctx.addIssue({ code: 'custom', message: 'Only pull requests can be merged', path: ['state'] })
    }
  })
export type TicketRecord = z.infer<typeof ticketRecordSchema>

/** The close reasons the shared ticket contract knows; anything else is dropped. */
function contractStateReason(value: string | undefined): 'completed' | 'not_planned' | undefined {
  return value === 'completed' || value === 'not_planned' ? value : undefined
}

/**
 * The record as the shared ticket contract sees it. The relations of ticket
 * #17 (`closingIssues`, `blockedBy`) are left out: this sync does not read them.
 * The raw close reason stays on the record; the contract gets only its two.
 */
export function ticketFactsOf(record: TicketRecord): TicketFacts {
  const stateReason = contractStateReason(record.stateReason)
  return ticketFactsSchema.parse({
    number: record.number,
    kind: record.kind,
    state: record.state,
    ...(stateReason === undefined ? {} : { stateReason }),
    labels: record.labels,
    ...(record.mergedAt === undefined ? {} : { mergedAt: record.mergedAt }),
  })
}

/** The watermark row for one repository: where the last sync ended. */
export const syncStateSchema = z.object({
  repository: z.string().min(1),
  /** The latest updated-at time GitHub returned, null before any record. */
  watermark: z.iso.datetime({ offset: true }).nullable(),
  lastSyncAt: z.iso.datetime({ offset: true }).nullable(),
  /** The first page's ETag, when GitHub sent one; an optimisation only. */
  etag: z.string().nullable(),
})
export type SyncState = z.infer<typeof syncStateSchema>

export interface TicketCounts {
  total: number
  open: number
  closed: number
  merged: number
}

interface TicketRow {
  number: number
  kind: string
  title: string
  state: string
  state_reason: string | null
  labels: string
  body: string
  url: string
  created_at: string
  updated_at: string
  closed_at: string | null
  merged_at: string | null
  item_ids: string
  fetched_at: string
}

const ISO_DATE = z.iso.datetime({ offset: true })

/** A stored timestamp, or null when it is missing or unreadable. */
function isoOrNull(value: string | null): string | null {
  return value !== null && ISO_DATE.safeParse(value).success ? value : null
}

function rowToRecord(row: TicketRow): TicketRecord {
  return ticketRecordSchema.parse({
    number: row.number,
    kind: row.kind,
    title: row.title,
    state: row.state,
    ...(row.state_reason === null ? {} : { stateReason: row.state_reason }),
    labels: JSON.parse(row.labels) as unknown,
    body: row.body,
    url: row.url,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.closed_at === null ? {} : { closedAt: row.closed_at }),
    ...(row.merged_at === null ? {} : { mergedAt: row.merged_at }),
    itemIds: JSON.parse(row.item_ids) as unknown,
    fetchedAt: row.fetched_at,
  })
}

/**
 * The ticket cache and the sync watermark, in the workspace database. Graph
 * facts stay in `GraphStore`; this store owns only its own two tables.
 */
export class TrackerStore {
  private readonly db: SqliteDb

  constructor(path: string) {
    this.db = openDatabase(path)
    try {
      migrate(this.db)
    } catch (error) {
      // A corrupt database must not leave the handle open (Windows locks it).
      this.db.close()
      throw error
    }
  }

  close(): void {
    this.db.close()
  }

  /**
   * The stored sync state, read leniently: a value that is not a timestamp
   * counts as absent instead of throwing, so a damaged row never fails a
   * command and the next sync simply re-reads from the beginning.
   */
  syncState(repository: string): SyncState | null {
    const row = this.db
      .prepare(
        'SELECT repository, watermark, last_sync_at, etag FROM sync_state WHERE repository = ?',
      )
      .get(repository) as
      | {
          repository: string
          watermark: string | null
          last_sync_at: string | null
          etag: string | null
        }
      | undefined
    if (row === undefined) return null
    return {
      repository: row.repository,
      watermark: isoOrNull(row.watermark),
      lastSyncAt: isoOrNull(row.last_sync_at),
      etag: row.etag,
    }
  }

  /** The stored watermark exactly as written, valid or not, for warnings and preserved notes. */
  storedWatermark(repository: string): string | null {
    const row = this.db
      .prepare('SELECT watermark FROM sync_state WHERE repository = ?')
      .get(repository) as { watermark: string | null } | undefined
    return row?.watermark ?? null
  }

  saveSyncState(state: SyncState): void {
    const parsed = syncStateSchema.parse(state)
    this.db
      .prepare(
        `INSERT INTO sync_state (repository, watermark, last_sync_at, etag) VALUES (?, ?, ?, ?)
         ON CONFLICT(repository) DO UPDATE SET
           watermark = excluded.watermark,
           last_sync_at = excluded.last_sync_at,
           etag = excluded.etag`,
      )
      .run(parsed.repository, parsed.watermark, parsed.lastSyncAt, parsed.etag)
  }

  /** Insert or replace records in one transaction; a rerun is harmless. */
  upsertTickets(repository: string, records: readonly TicketRecord[]): void {
    const parsed = records.map((record) => ticketRecordSchema.parse(record))
    const write = this.db.transaction(() => {
      const statement = this.db.prepare(
        `INSERT INTO tickets (
           repository, number, kind, title, state, state_reason, labels, body, url,
           created_at, updated_at, closed_at, merged_at, item_ids, fetched_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(repository, number) DO UPDATE SET
           kind = excluded.kind,
           title = excluded.title,
           state = excluded.state,
           state_reason = excluded.state_reason,
           labels = excluded.labels,
           body = excluded.body,
           url = excluded.url,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           closed_at = excluded.closed_at,
           merged_at = excluded.merged_at,
           item_ids = excluded.item_ids,
           fetched_at = CASE
             WHEN tickets.updated_at = excluded.updated_at THEN tickets.fetched_at
             ELSE excluded.fetched_at
           END`,
      )
      for (const record of parsed) {
        statement.run(
          repository,
          record.number,
          record.kind,
          record.title,
          record.state,
          record.stateReason ?? null,
          JSON.stringify(record.labels),
          record.body,
          record.url,
          record.createdAt,
          record.updatedAt,
          record.closedAt ?? null,
          record.mergedAt ?? null,
          JSON.stringify(record.itemIds),
          record.fetchedAt,
        )
      }
    })
    write()
  }

  /**
   * Delete the repository's tickets whose numbers are not in `keep`, one
   * transaction; returns how many were deleted. A full read uses it to drop
   * tickets GitHub no longer has.
   */
  deleteTicketsNotIn(repository: string, keep: readonly number[]): number {
    const write = this.db.transaction(() => {
      this.db.exec('CREATE TEMP TABLE IF NOT EXISTS kept_ticket (number INTEGER PRIMARY KEY)')
      this.db.exec('DELETE FROM kept_ticket')
      const insert = this.db.prepare('INSERT OR IGNORE INTO kept_ticket (number) VALUES (?)')
      for (const number of keep) insert.run(number)
      return this.db
        .prepare(
          'DELETE FROM tickets WHERE repository = ? AND number NOT IN (SELECT number FROM kept_ticket)',
        )
        .run(repository).changes
    })
    return write()
  }

  getTicket(repository: string, number: number): TicketRecord | null {
    const row = this.db
      .prepare('SELECT * FROM tickets WHERE repository = ? AND number = ?')
      .get(repository, number) as TicketRow | undefined
    return row === undefined ? null : rowToRecord(row)
  }

  /** Every cached ticket of the repository, in issue number order. */
  listTickets(repository: string): TicketRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM tickets WHERE repository = ? ORDER BY number ASC')
      .all(repository) as TicketRow[]
    return rows.map(rowToRecord)
  }

  ticketCounts(repository: string): TicketCounts {
    const rows = this.db
      .prepare('SELECT state, COUNT(*) AS n FROM tickets WHERE repository = ? GROUP BY state')
      .all(repository) as Array<{ state: string; n: number }>
    const counts: TicketCounts = { total: 0, open: 0, closed: 0, merged: 0 }
    for (const row of rows) {
      counts.total += row.n
      if (row.state === 'open' || row.state === 'closed' || row.state === 'merged') {
        counts[row.state] = row.n
      }
    }
    return counts
  }

  /** Tickets whose body marks at least one item (item ids are stored as JSON). */
  linkedCount(repository: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM tickets WHERE repository = ? AND item_ids <> '[]'")
      .get(repository) as { n: number }
    return row.n
  }
}
