import { type ReactNode, useCallback, useEffect, useId, useState } from 'react'
import { ApiError as ApiErrorClass } from '../api/client.ts'
import {
  BOARD_COLUMN_IDS,
  BOARD_COLUMN_LABELS,
  LIFECYCLE_STATUSES,
  type NeedsYouEntry,
  type OverviewCounts,
} from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { Icon, type IconName } from '../kit/Icon.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { STATUS_LABELS } from '../kit/StatusTag.tsx'
import type { DestinationId } from '../shell/destination-ids.ts'
import type { ScreenProps } from '../shell/screen-props.ts'
import { OverviewCharts } from './OverviewCharts.tsx'
import { JOB_STATE_LABELS } from './RunsBrowser.tsx'

/**
 * The overview dashboard (ticket 103, Dashboard archetype): every number
 * comes from the extended counts route, never from calling each screen
 * resource here, and never derived locally. Each count group is labelled
 * with the vocabulary it counts, and a lifecycle count and a board column
 * count never share a slot (D29). Tiles link into the screen they count.
 * Counts with no real source (flows, tickets before the first sync, graph
 * nodes before a build) render an honest absence instead of a number.
 * Overview writes nothing and starts no work; its only actions are
 * navigation, the needs-you proof links, and refreshing the counts read.
 */

const NEEDS_YOU_LABELS: Record<NeedsYouEntry['kind'], string> = {
  blocked: 'Blocked',
  'awaiting-confirmation': 'Awaiting your confirmation',
  'advisor-note': 'Advisor note pending',
  'criteria-gate': 'Criteria gate blocked',
}

const NEEDS_YOU_ICONS: Record<NeedsYouEntry['kind'], IconName> = {
  blocked: 'alert',
  'awaiting-confirmation': 'clock',
  'advisor-note': 'shield',
  'criteria-gate': 'lock',
}

interface Tile {
  vocabulary: string
  word: string
  ariaLabel: string
  count: number | null
  note: string
  to: DestinationId
}

function TileButton({ tile, onNavigate }: { tile: Tile; onNavigate: (to: DestinationId) => void }) {
  return (
    <button
      type="button"
      aria-label={tile.ariaLabel}
      onClick={() => onNavigate(tile.to)}
      className="flex min-h-24 flex-col items-start gap-1 rounded-card border border-rule bg-surface px-3.5 py-3 text-left transition-colors duration-[var(--dur)] hover:border-rule-strong hover:bg-surface-2"
    >
      <span className="text-caption font-semibold text-muted">{tile.vocabulary}</span>
      <span className="text-body font-semibold text-text">{tile.word}</span>
      {tile.count === null ? (
        <span className="text-body font-semibold text-text-2">Not counted yet</span>
      ) : (
        <span className="text-display font-semibold text-text">{tile.count}</span>
      )}
      <span className="text-body-sm break-words text-muted">{tile.note}</span>
    </button>
  )
}

function CountSection({
  icon,
  title,
  note,
  tiles,
  onNavigate,
}: {
  icon: IconName
  title: string
  note: string
  tiles: Tile[]
  onNavigate: (to: DestinationId) => void
}) {
  const headingId = useId()
  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId} className="flex items-center gap-2 text-title font-semibold text-text">
        <Icon name={icon} />
        {title}
      </h2>
      <p className="mt-1 max-w-[72ch] text-body-sm text-muted">{note}</p>
      <div className="mt-2 grid grid-cols-[repeat(auto-fit,minmax(11rem,1fr))] gap-2">
        {tiles.map((tile) => (
          <TileButton key={tile.ariaLabel} tile={tile} onNavigate={onNavigate} />
        ))}
      </div>
    </section>
  )
}

function jobStateNote(overview: OverviewCounts): string {
  const parts = Object.entries(overview.jobs.byState)
    .filter(([, count]) => count > 0)
    .map(([state, count]) => `${JOB_STATE_LABELS[state as keyof typeof JOB_STATE_LABELS]} ${count}`)
  return parts.length === 0 ? 'No jobs recorded yet.' : `By job state: ${parts.join(', ')}.`
}

export function OverviewBrowser(props: ScreenProps) {
  const { api, status, onNavigate, onOpenProof, onSummary, onChips, graphVersion } = props
  const [overview, setOverview] = useState<OverviewCounts | null>(null)
  const [loadError, setLoadError] = useState<ApiErrorClass | null>(null)
  const [retrying, setRetrying] = useState(false)
  const [refreshTick, setRefreshTick] = useState(0)
  const needsYouId = useId()

  const load = useCallback(async (): Promise<void> => {
    try {
      const body = await api.counts()
      if (body.overview === undefined || body.overview === null) {
        throw new ApiErrorClass({
          code: 'CONSOLE_OVERVIEW_MISSING',
          message: 'The overview counts did not load',
          why: 'The counts response carried no overview payload',
          fix: 'Check that atlas serve is running the current version, then retry loading',
          preserved: 'nothing was changed',
          status: 200,
        })
      }
      setOverview(body.overview)
      setLoadError(null)
    } catch (cause) {
      setLoadError(cause instanceof ApiErrorClass ? cause : (cause as ApiErrorClass))
    }
  }, [api])

  // biome-ignore lint/correctness/useExhaustiveDependencies: a finished job bumps graphVersion to re-read.
  useEffect(() => {
    void load()
  }, [load, graphVersion, refreshTick])

  useEffect(() => {
    if (overview !== null) {
      onSummary(`${overview.needsYou.length} needs you, ${overview.lifecycle.total} items`)
    }
  }, [onSummary, overview])

  useEffect(() => {
    onChips([])
  }, [onChips])

  const retry = useCallback(async (): Promise<void> => {
    setRetrying(true)
    try {
      await load()
    } finally {
      setRetrying(false)
    }
  }, [load])

  const refresh = useCallback((): void => {
    setRefreshTick((tick) => tick + 1)
  }, [])

  if (loadError !== null && overview === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <ErrorPanel
          error={loadError}
          onRetry={() => void retry()}
          retrying={retrying}
          title="The overview counts did not load"
        />
      </div>
    )
  }

  if (overview === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <Skeleton rows={8} label="Loading overview counts" />
      </div>
    )
  }

  const lifecycleTiles: Tile[] = LIFECYCLE_STATUSES.map((statusId) => {
    const count = overview.lifecycle.byStatus[statusId] ?? 0
    return {
      vocabulary: 'Lifecycle status',
      word: STATUS_LABELS[statusId],
      ariaLabel: `${STATUS_LABELS[statusId]} items, lifecycle status, count ${count}`,
      count,
      note:
        statusId === 'verified'
          ? `Lifecycle status, derived without ticket facts. Proof-verified done: ${overview.lifecycle.done}. Excepted-but-done: ${overview.lifecycle.exceptedDone} stays visible beside the done count.`
          : 'Engine-derived lifecycle status, derived without ticket facts, counted over every registry item.',
      to: 'items',
    }
  })

  const boardTiles: Tile[] = BOARD_COLUMN_IDS.map((columnId) => {
    const count = overview.board.byColumn[columnId] ?? 0
    return {
      vocabulary: 'Board column',
      word: BOARD_COLUMN_LABELS[columnId],
      ariaLabel: `${BOARD_COLUMN_LABELS[columnId]} cards, board column, count ${count}`,
      count,
      note: 'Derived board column, never stored.',
      to: 'board',
    }
  })

  const queueTiles: Tile[] = [
    { label: 'Waiting entries', value: overview.queue.waiting },
    { label: 'Assigned entries', value: overview.queue.assigned },
    { label: 'Ready entries', value: overview.queue.ready },
    { label: 'Not ready entries', value: overview.queue.notReady },
  ].map(({ label, value }) => ({
    vocabulary: 'Queue state',
    word: label,
    ariaLabel: `${label}, queue state, count ${value}`,
    count: value,
    note: 'Queue state, counted over queued entries.',
    to: 'items' as const,
  }))

  const checklistTiles: Tile[] = [
    { label: 'Done entries', value: overview.checklist.done },
    { label: 'Open entries', value: overview.checklist.open },
  ].map(({ label, value }) => ({
    vocabulary: 'Checklist entry status',
    word: label,
    ariaLabel: `${label}, checklist entry status, count ${value}`,
    count: value,
    note: 'Checklist entry status, counted over every entry.',
    to: 'checklist' as const,
  }))

  const ticketTiles: Tile[] =
    overview.tickets.neverSynced || overview.tickets.all === null
      ? [
          {
            vocabulary: 'Synced ticket state',
            word: 'Synced tickets',
            ariaLabel: 'Synced tickets, not synced yet',
            count: null,
            note: 'No sync has filled the ticket store yet, so no ticket number is shown. Run atlas sync, then the Tickets screen names it.',
            to: 'tickets',
          },
        ]
      : (
          [
            { label: 'All synced tickets', value: overview.tickets.all },
            { label: 'Open tickets', value: overview.tickets.open ?? 0 },
            { label: 'Closed tickets', value: overview.tickets.closed ?? 0 },
            { label: 'Not linked tickets', value: overview.tickets.notLinked ?? 0 },
          ] as Array<{ label: string; value: number }>
        ).map(({ label, value }) => ({
          vocabulary: 'Synced ticket state',
          word: label,
          ariaLabel: `${label}, ticket state, count ${value}`,
          count: value,
          note: 'Synced ticket state, counted over the whole sync store.',
          to: 'tickets' as const,
        }))

  const graphTiles: Tile[] = [
    overview.mapNodes === null
      ? {
          vocabulary: 'Graph nodes',
          word: 'Graph nodes',
          ariaLabel: 'Graph nodes, not built yet',
          count: null,
          note: 'No graph build exists yet, so no node count is shown.',
          to: 'map' as const,
        }
      : {
          vocabulary: 'Graph nodes',
          word: 'Graph nodes',
          ariaLabel: `Graph nodes, count ${overview.mapNodes}`,
          count: overview.mapNodes,
          note: 'Nodes in the current graph build.',
          to: 'map' as const,
        },
    {
      vocabulary: 'Flows',
      word: 'Flows',
      ariaLabel: 'Flows, not counted yet',
      count: null,
      note: 'No count source yet: flows are not counted in /api/counts, so no number is shown rather than a borrowed one.',
      to: 'flows',
    },
  ]

  const needsYouPanel: ReactNode = (
    <section
      aria-labelledby={needsYouId}
      className="rounded-card border border-rule bg-surface p-4"
    >
      <h2 id={needsYouId} className="flex items-center gap-2 text-title font-semibold text-text">
        <Icon name="alert" />
        Needs you{overview.needsYou.length === 0 ? '' : ` (${overview.needsYou.length})`}
      </h2>
      {overview.needsYou.length === 0 ? (
        <p className="mt-1 max-w-[72ch] text-body-sm text-muted">
          Nothing needs you right now. Blocked items, proof awaiting your confirmation, pending
          advisor notes and failing criteria gates appear here.
        </p>
      ) : (
        <ul className="mt-2 flex flex-col">
          {overview.needsYou.map((entry) => (
            <li key={`${entry.kind}-${entry.itemId}-${entry.noteId ?? ''}`}>
              <button
                type="button"
                aria-label={`${NEEDS_YOU_LABELS[entry.kind]}: ${entry.title} (${entry.itemId})`}
                onClick={() => onOpenProof(entry.itemId)}
                className="flex w-full flex-wrap items-baseline gap-x-2 gap-y-0.5 rounded-control px-2 py-2 text-left transition-colors duration-[var(--dur)] hover:bg-surface-2"
              >
                <Icon name={NEEDS_YOU_ICONS[entry.kind]} className="translate-y-0.5" />
                <span className="text-body-sm font-semibold text-text">
                  {NEEDS_YOU_LABELS[entry.kind]}:
                </span>
                <span className="text-body-sm text-text">
                  {entry.title} ({entry.itemId})
                </span>
                <span className="w-full text-body-sm break-words text-muted">{entry.detail}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )

  return (
    <div className="flex min-h-0 flex-col gap-4 px-6 py-5 max-[1000px]:px-4">
      {status?.stale === true ? (
        <section
          aria-label="Counts may be stale"
          className="flex flex-wrap items-start gap-3 rounded-card border border-rule-strong bg-surface-2 px-3.5 py-2"
        >
          <Icon name="alert" className="mt-1 text-text" />
          <p className="min-w-[16rem] flex-1 text-body-sm text-text-2">
            Counts are from the last read at {overview.asOf}. The graph is stale, so counts that
            depend on the build may be out of date.
          </p>
          <Button onClick={refresh}>
            <Icon name="refresh" />
            Refresh counts
          </Button>
        </section>
      ) : null}
      {loadError !== null ? (
        <p className="flex flex-wrap items-center gap-2 text-body-sm text-muted" role="alert">
          {loadError.message}. Showing the last read from {overview.asOf}.
          <Button onClick={refresh}>Refresh counts</Button>
        </p>
      ) : null}

      {needsYouPanel}

      <OverviewCharts
        api={api}
        stale={status?.stale === true}
        graphVersion={graphVersion}
        onNavigate={onNavigate}
      />

      <CountSection
        icon="items"
        title="Lifecycle status"
        note="Lifecycle status (engine-derived), derived without ticket facts and counted over every registry item. A lifecycle count never shares a slot with a board column."
        tiles={lifecycleTiles}
        onNavigate={onNavigate}
      />
      <CountSection
        icon="board"
        title="Board column"
        note="Board column (derived): a projection of lifecycle status, proof, criteria gate and queue facts. Columns are never stored, and no board count renames a lifecycle status."
        tiles={boardTiles}
        onNavigate={onNavigate}
      />
      <CountSection
        icon="items"
        title="Queue state"
        note="Queue state, counted over queued entries by state and readiness. Preview, assign and release live in the queue forms on Items, so these tiles open Items."
        tiles={queueTiles}
        onNavigate={onNavigate}
      />
      <CountSection
        icon="checklist"
        title="Checklist entry status"
        note={`Checklist entry status: ${overview.checklist.done} of ${overview.checklist.total} entries are done.`}
        tiles={checklistTiles}
        onNavigate={onNavigate}
      />
      <CountSection
        icon="tickets"
        title="Synced ticket state"
        note={
          overview.tickets.neverSynced
            ? 'Synced ticket state fills only after atlas sync; until then the ticket slot stays honestly absent.'
            : `Synced ticket state over the whole sync store, last synced at ${overview.tickets.lastSyncAt}. ${overview.tickets.merged ?? 0} merged tickets are included in the closed count.`
        }
        tiles={ticketTiles}
        onNavigate={onNavigate}
      />
      <CountSection
        icon="review"
        title="Proposal decision"
        note={`Proposal decision: pending proposals, with incomplete decisions: ${overview.review.incomplete}. Decided proposals: ${overview.review.decided}.`}
        tiles={[
          {
            vocabulary: 'Proposal decision',
            word: 'Pending proposals',
            ariaLabel: `Pending proposals, proposal decision, count ${overview.review.pending}`,
            count: overview.review.pending,
            note: 'Proposals still awaiting your decision.',
            to: 'review',
          },
        ]}
        onNavigate={onNavigate}
      />
      <CountSection
        icon="runs"
        title="Job state"
        note={`Job state, counted over every stored job. ${jobStateNote(overview)}`}
        tiles={[
          {
            vocabulary: 'Job state',
            word: 'Active jobs',
            ariaLabel: `Active jobs, job state, count ${overview.jobs.active}`,
            count: overview.jobs.active,
            note: 'Jobs queued or running right now.',
            to: 'runs',
          },
          {
            vocabulary: 'Job state',
            word: 'Jobs in total',
            ariaLabel: `Jobs in total, job state, count ${overview.jobs.total}`,
            count: overview.jobs.total,
            note: 'Every stored job in the run history.',
            to: 'runs',
          },
        ]}
        onNavigate={onNavigate}
      />
      <CountSection
        icon="map"
        title="Graph nodes and flows"
        note="Graph nodes count the current build. Flows have no count source in /api/counts yet, so that tile stays absent rather than borrowing the node total."
        tiles={graphTiles}
        onNavigate={onNavigate}
      />

      <p className="text-body-sm text-muted">
        Counts read at {overview.asOf} from /api/counts. Refresh counts re-reads them instead of
        deriving them locally.
      </p>
    </div>
  )
}
