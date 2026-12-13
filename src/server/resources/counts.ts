import type { Hono } from 'hono'
import { BOARD_COLUMNS, type BoardColumn } from '../../core/board/derive.ts'
import { loadWorkView, type WorkRow } from '../../core/board/view.ts'
import { loadChecklistView } from '../../core/checklist/store.ts'
import { criteriaGate } from '../../core/criteria/gate.ts'
import { JOB_STATES, type JobState } from '../../core/jobs/store.ts'
import { queueView } from '../../core/queue/store.ts'
import { loadPortItems } from '../../core/registry/items.ts'
import { countStatuses, isExceptedProof } from '../../core/status/engine.ts'
import type { PortItem } from '../../shared/contracts.ts'
import { STATUSES, type Status } from '../../shared/vocab.ts'
import type { ResourceContext } from '../context.ts'
import { openGraphStore } from '../graph-facts.ts'
import { loadReviewQueueCounts } from './review.ts'
import { loadSyncedLedger } from './tickets.ts'

/**
 * GET /api/counts
 * The rail's count slots, one key per destination:
 * { "counts": { overview, items, board, map, flows, checklist, tickets, review, runs } }
 * A number is shown only where it is real; null means unknown and stays empty.
 *
 * Ticket #103 extends this one route with the `overview` payload the
 * dashboard reads (the ticket states the data path: counts extended at
 * the rail count source instead of Overview calling each resource
 * directly; the per-screen resources stay the sources behind the linked
 * lists). Every overview slot is counted here from the same core builders
 * those resources read: the shared work view (lifecycle statuses, board
 * columns and the needs-you derivations), the queue view, the checklist
 * view, the job store, the synced ledger, and the review queue. Each
 * group carries its vocabulary in words, and a lifecycle count and a
 * board column count never share a slot (D29). Slots with no real source
 * stay null: flows, the overview rail slot, the graph before a build,
 * and synced tickets before the first sync (unknown, never a fake zero).
 */

type NeedsYouKind = 'blocked' | 'awaiting-confirmation' | 'advisor-note' | 'criteria-gate'

interface NeedsYouEntry {
  kind: NeedsYouKind
  itemId: string
  title: string
  detail: string
  noteId?: string
}

/**
 * What needs the owner, derived only from the shared work view rows and
 * the criteria gate those rows already carry (ticket #103): a blocked
 * board item, proof passing apart from owner confirmation, a pending
 * advisor note (the same pending notes the Review advisor index lists,
 * from `gate.pendingNotes`), or a recorded criteria gate that does not
 * pass. One primary action per item, in board order; an item with no
 * criteria recorded yet is waiting, not an owner action, so it is not
 * listed. No gate or proof rule is re-derived here.
 */
function needsYou(rows: readonly WorkRow[], byId: ReadonlyMap<string, PortItem>): NeedsYouEntry[] {
  const entries: NeedsYouEntry[] = []
  for (const row of rows) {
    const gate = criteriaGate(byId.get(row.itemId)?.criteria)
    if (row.column === 'blocked') {
      entries.push({
        kind: 'blocked',
        itemId: row.itemId,
        title: row.title,
        detail: row.blockers.join('; ') || row.columnReason,
      })
    } else if (row.column === 'being-checked') {
      entries.push({
        kind: 'awaiting-confirmation',
        itemId: row.itemId,
        title: row.title,
        detail: row.blockers.join('; ') || row.columnReason,
      })
    } else if (gate.pendingNotes.length > 0) {
      for (const noteId of gate.pendingNotes) {
        const blocker =
          gate.blockers.find((candidate) => candidate.includes(`"${noteId}"`)) ??
          `advisor note "${noteId}" is neither converted to a named check nor waived by the owner`
        entries.push({
          kind: 'advisor-note',
          itemId: row.itemId,
          title: row.title,
          detail: blocker,
          noteId,
        })
      }
    } else if (gate.present && !gate.passes) {
      entries.push({
        kind: 'criteria-gate',
        itemId: row.itemId,
        title: row.title,
        detail: gate.blockers.join('; '),
      })
    }
  }
  return entries
}

export function countsResource(app: Hono, context: ResourceContext): void {
  app.get('/api/counts', (c) => {
    const workspace = context.workspace
    const registryDir = workspace.registryDir
    let map: number | null = null
    const store = openGraphStore(workspace)
    try {
      if (store !== null && store.currentBuild() !== null) map = store.stats().nodes.total
    } finally {
      store?.close()
    }

    const items = loadPortItems(registryDir)
    const byId = new Map(items.map((item) => [item.id, item]))
    const work = loadWorkView(registryDir)

    const byStatus = Object.fromEntries(STATUSES.map((status) => [status, 0])) as Record<
      Status,
      number
    >
    for (const row of work.rows) byStatus[row.status] += 1
    // Done counts follow the board derivation (complete proof plus owner
    // confirmation), never the raw lifecycle `verified` a status override
    // can set. The lifecycle byStatus tally below stays raw lifecycle
    // vocabulary, labelled as derived without ticket facts.
    const proofDone = (row: WorkRow): boolean => row.column === 'done'
    const excepted = (row: WorkRow): boolean =>
      proofDone(row) && isExceptedProof(byId.get(row.itemId)?.proof)
    const itemCounts = countStatuses(
      work.rows.map((row) => ({
        status: proofDone(row)
          ? ('verified' as const)
          : row.status === 'verified'
            ? ('inreview' as const)
            : row.status,
        excepted: excepted(row),
      })),
    )
    const proofDoneCount = work.rows.filter(proofDone).length

    const byColumn = Object.fromEntries(BOARD_COLUMNS.map((column) => [column, 0])) as Record<
      BoardColumn,
      number
    >
    for (const card of work.cards) {
      if (card.column !== null) byColumn[card.column] += 1
    }

    const queue = queueView(registryDir)
    const checklist = loadChecklistView(registryDir).progress

    const jobList = context.jobs.list()
    const byState = Object.fromEntries(JOB_STATES.map((state) => [state, 0])) as Record<
      JobState,
      number
    >
    for (const job of jobList) byState[job.state] += 1

    const ledger = loadSyncedLedger(workspace)
    const review = loadReviewQueueCounts(workspace.cacheDir, registryDir)

    const tickets = ledger.neverSynced
      ? {
          all: null,
          open: null,
          closed: null,
          merged: null,
          linked: null,
          notLinked: null,
        }
      : { ...ledger.counts }

    return c.json({
      counts: {
        overview: null,
        items: items.length,
        board: work.cards.length,
        map,
        flows: null,
        checklist: checklist.total,
        tickets: ledger.neverSynced ? null : ledger.counts.all,
        review: review.pending,
        runs: jobList.length,
      },
      itemCounts,
      overview: {
        asOf: new Date().toISOString(),
        mapNodes: map,
        lifecycle: {
          vocabulary: 'lifecycle-status',
          label: 'Lifecycle status, derived without ticket facts',
          total: work.rows.length,
          byStatus,
          done: proofDoneCount,
          exceptedDone: work.rows.filter(excepted).length,
        },
        board: {
          vocabulary: 'board-column',
          label: 'Board column',
          total: work.cards.length,
          byColumn,
        },
        queue: {
          vocabulary: 'queue-state',
          label: 'Queue state',
          total: queue.entries.length,
          waiting: queue.entries.filter((entry) => entry.state === 'waiting').length,
          assigned: queue.entries.filter((entry) => entry.state === 'assigned').length,
          ready: queue.entries.filter((entry) => entry.ready).length,
          notReady: queue.entries.filter((entry) => !entry.ready).length,
        },
        checklist: {
          vocabulary: 'checklist-entry-status',
          label: 'Checklist entry status',
          done: checklist.done,
          total: checklist.total,
          open: checklist.total - checklist.done,
        },
        jobs: {
          vocabulary: 'job-state',
          label: 'Job state',
          total: jobList.length,
          active: byState.queued + byState.running,
          byState,
        },
        tickets: {
          vocabulary: 'ticket-state',
          label: 'Synced ticket state',
          ...tickets,
          neverSynced: ledger.neverSynced,
          lastSyncAt: ledger.sync?.lastSyncAt ?? null,
        },
        review: {
          vocabulary: 'proposal-decision',
          label: 'Proposal decision',
          pending: review.pending,
          incomplete: review.incomplete,
          decided: review.decided,
        },
        flows: null,
        needsYou: needsYou(work.rows, byId),
      },
    })
  })
}
