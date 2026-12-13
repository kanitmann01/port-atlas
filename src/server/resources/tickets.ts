import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { AtlasError } from '../../core/errors.ts'
import { loadPortItems } from '../../core/registry/items.ts'
import { DB_FILE, type Workspace } from '../../core/workspace/config.ts'
import { openTrackerStore, repositoryKey } from '../../tracker/sync.ts'
import type { SyncState, TicketRecord, TrackerStore } from '../../tracker/tickets.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { failWithCode } from '../security.ts'

/**
 * The tickets resource (ticket #102, decision D24): a read-only ledger over
 * the workspace sync store, and nothing else.
 * - GET /api/tickets?tab=all|open|closed|not-linked&q=<text>
 *     { tickets, counts, sync, neverSynced, order }
 *     Ledger rows (number, title, kind, state, labels, linked items,
 *     timestamps) in the stated order, issue number ascending. `closed`
 *     counts closed and merged rows together, with `merged` also counted
 *     on its own; counts always describe the whole store, never the
 *     filtered rows. `sync` is the last sync time and its age in
 *     milliseconds, or null before any sync. Before the first sync the
 *     ledger answers empty with `neverSynced: true` (the sync step
 *     that fills it is named by the screen), and reading a missing
 *     database file never creates it.
 * - GET /api/tickets/:number
 *     { ticket, sync }: one synced record with its body. An unknown
 *     number is refused with CONSOLE_TICKET_NOT_FOUND.
 *
 * Linked items are already-stored linkage shown as stored, never new
 * linking logic: `markerItemIds` are the item ids the synced body marks,
 * and `portItemIds` are the registry items whose tickets claim this
 * number (the same linkage the board rows carry). `linkedItems` is their
 * sorted union. Creation stays deferred under D24, so this resource
 * registers no write route at all.
 */

const tabSchema = z.enum(['all', 'open', 'closed', 'not-linked'])
type TicketTab = z.infer<typeof tabSchema>

const TABS: readonly TicketTab[] = ['all', 'open', 'closed', 'not-linked']

interface TicketSyncView {
  repository: string
  lastSyncAt: string
  ageMs: number
  watermark: string | null
}

function syncView(state: SyncState | null, now: Date): TicketSyncView | null {
  if (state === null || state.lastSyncAt === null) return null
  return {
    repository: state.repository,
    lastSyncAt: state.lastSyncAt,
    ageMs: Math.max(0, now.getTime() - Date.parse(state.lastSyncAt)),
    watermark: state.watermark,
  }
}

/** Registry item ids claiming each ticket number, from the stored items. */
function portItemIdsByTicket(registryDir: string): Map<number, string[]> {
  const byTicket = new Map<number, string[]>()
  for (const item of loadPortItems(registryDir)) {
    for (const ticket of item.tickets) {
      const ids = byTicket.get(ticket.number) ?? []
      ids.push(item.id)
      byTicket.set(ticket.number, ids)
    }
  }
  return byTicket
}

function ledgerRow(record: TicketRecord, portItemIds: readonly string[]) {
  const markerItemIds = [...record.itemIds]
  const linkedItems = [...new Set([...markerItemIds, ...portItemIds])].sort()
  return {
    number: record.number,
    kind: record.kind,
    title: record.title,
    state: record.state,
    ...(record.stateReason === undefined ? {} : { stateReason: record.stateReason }),
    labels: [...record.labels],
    url: record.url,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.closedAt === undefined ? {} : { closedAt: record.closedAt }),
    ...(record.mergedAt === undefined ? {} : { mergedAt: record.mergedAt }),
    fetchedAt: record.fetchedAt,
    linkedItems,
    markerItemIds,
    portItemIds: [...portItemIds],
  }
}

function matchesTab(row: ReturnType<typeof ledgerRow>, tab: TicketTab): boolean {
  if (tab === 'all') return true
  if (tab === 'open') return row.state === 'open'
  // Closed in the ledger sense and in GitHub's: a merged pull request is a
  // closed pull request, and the row still says Merged in its state word.
  if (tab === 'closed') return row.state === 'closed' || row.state === 'merged'
  return row.linkedItems.length === 0
}

function matchesSearch(row: ReturnType<typeof ledgerRow>, query: string): boolean {
  if (query === '') return true
  const haystack = [
    String(row.number),
    row.title,
    row.kind,
    row.state,
    ...row.labels,
    ...row.linkedItems,
  ]
    .join(' ')
    .toLowerCase()
  return haystack.includes(query)
}

function badTab(c: Context, tab: string | undefined): Response {
  return failWithCode(c, {
    code: SERVER_CODES.badRequest,
    message: 'The tickets tab is not valid',
    why: `tab ${JSON.stringify(tab ?? '')} is not one of ${TABS.join(', ')}`,
    fix: 'Send tab as all, open, closed or not-linked',
  })
}

function failFromError(c: Context, error: unknown): Response {
  if (error instanceof AtlasError) {
    return failWithCode(c, {
      code: error.code,
      message: error.message,
      why: error.why,
      fix: error.fix,
      preserved: error.preserved,
    })
  }
  throw error
}

/**
 * Whether any sync has been recorded for this repository. The workspace
 * database file can exist (the job runner opens the same file, and every
 * store migrates the shared schema into it) without a sync ever having
 * run, so "missing" here means no sync_state row: the ledger is empty
 * because nothing has filled it, and the screen names the sync step.
 */

export interface SyncedLedger {
  rows: Array<ReturnType<typeof ledgerRow>>
  counts: {
    all: number
    open: number
    closed: number
    merged: number
    linked: number
    notLinked: number
  }
  sync: TicketSyncView | null
  neverSynced: boolean
}

/**
 * The whole synced ledger and its whole-store counts, read without creating
 * the database file (ticket #103): the tickets resource and the counts
 * route read this one builder, so an overview ticket count can never
 * disagree with the ledger screen behind its link. Before the first sync
 * the counts are the store zeroes with `neverSynced: true`; callers that
 * must show unknown rather than zero (the rail slot, the overview) read
 * that flag and show no number.
 */
export function loadSyncedLedger(workspace: Workspace): SyncedLedger {
  const dbPath = join(workspace.cacheDir, DB_FILE)
  const repository = repositoryKey(workspace)
  const empty: SyncedLedger = {
    rows: [],
    counts: { all: 0, open: 0, closed: 0, merged: 0, linked: 0, notLinked: 0 },
    sync: null,
    neverSynced: true,
  }
  if (!existsSync(dbPath)) return empty
  const store = openTrackerStore(workspace)
  try {
    const byTicket = portItemIdsByTicket(workspace.registryDir)
    const rows = store
      .listTickets(repository)
      .map((record) => ledgerRow(record, byTicket.get(record.number) ?? []))
    const sync = syncView(store.syncState(repository), new Date())
    const stored = store.ticketCounts(repository)
    const linked = rows.filter((row) => row.linkedItems.length > 0).length
    return {
      rows,
      counts: {
        all: stored.total,
        open: stored.open,
        closed: stored.closed + stored.merged,
        merged: stored.merged,
        linked,
        notLinked: stored.total - linked,
      },
      sync,
      neverSynced: sync === null,
    }
  } finally {
    store.close()
  }
}

export function ticketsResource(app: Hono, context: ResourceContext): void {
  const workspace = context.workspace
  const dbPath = join(workspace.cacheDir, DB_FILE)
  const repository = repositoryKey(workspace)

  const readStore = (run: (store: TrackerStore | null) => Response): Response => {
    if (!existsSync(dbPath)) return run(null)
    const store = openTrackerStore(workspace)
    try {
      return run(store)
    } finally {
      store.close()
    }
  }

  app.get('/api/tickets', (c) => {
    const tabRaw = c.req.query('tab')
    const tab = tabSchema.safeParse(tabRaw ?? 'all')
    if (!tab.success) return badTab(c, tabRaw)
    const query = (c.req.query('q') ?? '').trim().toLowerCase()
    try {
      const ledger = loadSyncedLedger(workspace)
      const visible = ledger.rows.filter(
        (row) => matchesTab(row, tab.data) && matchesSearch(row, query),
      )
      return c.json({
        tickets: visible,
        counts: ledger.counts,
        sync: ledger.sync,
        neverSynced: ledger.neverSynced,
        order: 'number ascending',
      })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.get('/api/tickets/:number', (c) => {
    const raw = c.req.param('number')
    if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
      return failWithCode(c, {
        code: SERVER_CODES.badRequest,
        message: 'The ticket number is not valid',
        why: `${JSON.stringify(raw)} is not a positive ticket number`,
        fix: 'Pick a ticket number from the ledger, then retry',
      })
    }
    const number = Number(raw)
    try {
      return readStore((store) => {
        const record = store?.getTicket(repository, number) ?? null
        if (record === null) {
          return failWithCode(c, {
            code: SERVER_CODES.ticketNotFound,
            message: `No synced ticket #${number}`,
            why:
              store === null
                ? 'No sync has been recorded yet, so no ticket has been synced'
                : `Ticket ${number} is not in the sync store for ${repository}`,
            fix: 'Run atlas sync to fill the sync store, then pick a ticket from the ledger',
            preserved: 'the sync store was not changed',
          })
        }
        const byTicket = portItemIdsByTicket(workspace.registryDir)
        return c.json({
          ticket: {
            ...ledgerRow(record, byTicket.get(record.number) ?? []),
            body: record.body,
          },
          sync: syncView(store?.syncState(repository) ?? null, new Date()),
        })
      })
    } catch (error) {
      return failFromError(c, error)
    }
  })
}
