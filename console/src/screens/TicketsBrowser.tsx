import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError as ApiErrorClass } from '../api/client.ts'
import type {
  TicketDetailView,
  TicketLedgerRow,
  TicketsLedgerView,
  TicketTab,
} from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { GridBody } from '../kit/GridBody.tsx'
import { Icon } from '../kit/Icon.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { TableHeader } from '../kit/TableHeader.tsx'
import { TextInput } from '../kit/TextInput.tsx'
import type { ScreenProps } from '../shell/screen-props.ts'

/**
 * The tickets ledger (ticket 102, decision D24): one dense read-only
 * table over the sync store (GET /api/tickets), filterable by tab and
 * search, with the synced detail (GET /api/tickets/:number) beside it.
 * Rows stay in the stated order the resource serves (issue number
 * ascending) with no client re-sort; cells truncate with the full text
 * on the cell title and in the detail panel. Nothing is virtualised,
 * matching the board, checklist and items lists, and nothing writes:
 * ticket creation stays deferred (D24) and no sync is started from this
 * screen, so its empty states offer no action (D10, sync-only reason).
 * Linked items in the detail are already-stored linkage shown as
 * stored: port items whose tickets claim the number, and item ids the
 * synced body marks.
 */
export function TicketsBrowser(props: ScreenProps) {
  const { api, keyHandler, onSummary, onChips, graphVersion } = props
  const { urlParams, onUrlParams, onFocusRecord } = props
  const [ledger, setLedger] = useState<TicketsLedgerView | null>(null)
  const [error, setError] = useState<ApiErrorClass | null>(null)
  const [retrying, setRetrying] = useState(false)
  // URL state (ticket 21): seed once from the link this mounting opened with.
  const [tab, setTab] = useState<TicketTab>(() =>
    urlParams?.tab === 'open' || urlParams?.tab === 'closed' || urlParams?.tab === 'not-linked'
      ? urlParams.tab
      : 'all',
  )
  const [search, setSearch] = useState(() => urlParams?.q ?? '')
  const [selectedId, setSelectedId] = useState<string | null>(() => urlParams?.focus ?? null)
  const linkedFocusRef = useRef<string | null>(urlParams?.focus ?? null)
  const linkedCheckedRef = useRef(false)
  const [linkedNote, setLinkedNote] = useState<string | null>(null)
  const [detail, setDetail] = useState<TicketDetailView | null>(null)
  const [detailError, setDetailError] = useState<string | null>(null)

  const load = useCallback(async (): Promise<TicketsLedgerView | null> => {
    try {
      const loaded = await api.tickets({ tab, q: search })
      setLedger(loaded)
      setError(null)
      return loaded
    } catch (cause) {
      setError(cause instanceof ApiErrorClass ? cause : (cause as ApiErrorClass))
      return null
    }
  }, [api, search, tab])

  // biome-ignore lint/correctness/useExhaustiveDependencies: a finished job bumps graphVersion to refetch.
  useEffect(() => {
    void load()
  }, [load, graphVersion])

  const retry = useCallback(async (): Promise<void> => {
    setRetrying(true)
    try {
      await load()
    } finally {
      setRetrying(false)
    }
  }, [load])

  const rows = ledger?.tickets ?? []
  const selected = rows.find((row) => String(row.number) === selectedId) ?? rows[0] ?? null
  const selectedRowId = selected === null ? null : String(selected.number)

  // URL state (ticket 21): write tab, search and focus back as they change,
  // report the focused record, and note a stale linked focus once settled.
  useEffect(() => {
    onUrlParams?.({
      tab: tab === 'all' ? null : tab,
      q: search === '' ? null : search,
      focus: selectedRowId,
    })
  }, [onUrlParams, search, selectedRowId, tab])

  useEffect(() => {
    onFocusRecord?.(
      selected === null
        ? null
        : {
            kind: 'ticket',
            id: String(selected.number),
            label: `#${selected.number}`,
            destination: 'tickets',
          },
    )
  }, [onFocusRecord, selected])

  useEffect(() => {
    return () => onFocusRecord?.(null)
  }, [onFocusRecord])

  useEffect(() => {
    const linked = linkedFocusRef.current
    if (
      linked === null ||
      linkedCheckedRef.current ||
      ledger === null ||
      ledger.counts.all === 0 ||
      rows.length === 0
    ) {
      return
    }
    linkedCheckedRef.current = true
    if (!rows.some((row) => String(row.number) === linked)) {
      setLinkedNote(
        `The linked ticket #${linked} is not in this view, so the first matching ticket is selected instead.`,
      )
    }
  }, [ledger, rows])

  useEffect(() => {
    if (ledger !== null) onSummary(`${ledger.tickets.length} of ${ledger.counts.all} tickets`)
  }, [ledger, onSummary])

  useEffect(() => {
    const chips: Array<{ key: string; label: string; onRemove(): void }> = []
    if (search.trim() !== '') {
      chips.push({
        key: 'search',
        label: `Search: ${search.trim()}`,
        onRemove: () => setSearch(''),
      })
    }
    if (tab !== 'all') {
      chips.push({ key: 'tab', label: `Tab: ${tabLabel(tab)}`, onRemove: () => setTab('all') })
    }
    onChips(chips)
  }, [onChips, search, tab])

  const loadDetail = useCallback(
    async (number: number): Promise<TicketDetailView | null> => {
      try {
        const view = await api.ticket(number)
        setDetail(view)
        setDetailError(null)
        return view
      } catch (cause) {
        setDetail(null)
        setDetailError(
          cause instanceof ApiErrorClass
            ? `${cause.message} (${cause.code})`
            : 'The synced detail did not load',
        )
        return null
      }
    },
    [api],
  )

  useEffect(() => {
    if (selectedRowId === null) {
      setDetail(null)
      return
    }
    let cancelled = false
    void (async () => {
      const view = await loadDetail(Number(selectedRowId))
      if (cancelled || view === null) return
      setDetail(view)
    })()
    return () => {
      cancelled = true
    }
  }, [loadDetail, selectedRowId])

  const focusRowByIndex = useCallback(
    (index: number): void => {
      const row = rows[index]
      if (row === undefined) return
      setSelectedId(String(row.number))
      document.querySelector<HTMLElement>(`[data-grid-row="${row.number}"]`)?.focus()
    },
    [rows],
  )

  useEffect(() => {
    keyHandler.current = {
      move: (delta) => {
        const current =
          selectedRowId === null
            ? -1
            : rows.findIndex((row) => String(row.number) === selectedRowId)
        focusRowByIndex(current < 0 ? 0 : Math.min(rows.length - 1, Math.max(0, current + delta)))
      },
      peek: () =>
        focusRowByIndex(
          selectedRowId === null
            ? 0
            : rows.findIndex((row) => String(row.number) === selectedRowId),
        ),
      open: () => {
        if (selectedRowId !== null) setSelectedId(selectedRowId)
      },
    }
    return () => {
      keyHandler.current = null
    }
  }, [focusRowByIndex, keyHandler, rows, selectedRowId])

  if (error !== null && ledger === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <ErrorPanel
          error={error}
          onRetry={() => void retry()}
          retrying={retrying}
          title="The tickets ledger did not load"
        />
      </div>
    )
  }

  if (ledger === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <Skeleton rows={8} label="Loading tickets" />
      </div>
    )
  }

  if (ledger.counts.all === 0) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <section
          aria-label={emptyLabel(ledger)}
          className="grid min-h-[min(40vh,320px)] content-center justify-items-center gap-2 rounded-card border border-dashed border-rule-strong p-8 text-center"
        >
          <h2 className="text-title font-semibold text-text">No tickets synced yet</h2>
          <p className="max-w-[52ch] text-body-sm text-muted">{emptyBody(ledger)}</p>
        </section>
      </div>
    )
  }

  const clearFilters = (): void => {
    setSearch('')
    setTab('all')
  }

  const counts = ledger.counts
  const tabs: Array<{ id: TicketTab; label: string }> = [
    { id: 'all', label: `All (${counts.all})` },
    { id: 'open', label: `Open (${counts.open})` },
    { id: 'closed', label: `Closed (${counts.closed})` },
    { id: 'not-linked', label: `Not linked (${counts.notLinked})` },
  ]

  return (
    <div className="flex min-h-0 flex-col gap-3 px-6 py-5 max-[1000px]:px-4">
      {linkedNote === null ? null : (
        <p
          role="note"
          className="flex flex-wrap items-center gap-2 rounded-card border border-rule-strong bg-surface-2 px-3 py-2 text-body-sm text-text-2"
        >
          <span className="min-w-0 flex-1">{linkedNote}</span>
          <Button variant="quiet" onClick={() => setLinkedNote(null)}>
            Dismiss link note
          </Button>
        </p>
      )}
      <p className="flex flex-wrap items-center gap-2 text-body-sm text-text-2">
        <Icon name="alert" className="text-text" />
        {ledger.sync === null
          ? 'No sync is recorded for this ledger yet, so it may be out of date.'
          : `Last synced at ${ledger.sync.lastSyncAt} (${ageWords(ledger.sync.ageMs)} ago). This read-only ledger is from that sync and may be out of date.`}
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <fieldset className="flex flex-wrap gap-1.5" aria-label="Ticket tabs">
          {tabs.map((entry) => (
            <Button
              key={entry.id}
              aria-pressed={tab === entry.id}
              {...(tab === entry.id ? { variant: 'primary' as const } : {})}
              onClick={() => setTab(entry.id)}
            >
              {entry.label}
            </Button>
          ))}
        </fieldset>
        <TextInput label="Search tickets" value={search} onChange={setSearch} icon="search" />
        <Button onClick={() => void retry()}>Re-read tickets</Button>
        <p className="max-w-[52ch] text-body-sm text-muted">
          Rows stay in number ascending order; cells truncate, with the full text on the cell and in
          the detail panel beside the table. This ledger is read-only: ticket creation stays
          deferred (D24) and no sync is started from this screen.
        </p>
      </div>
      {rows.length === 0 ? (
        <section aria-label="No tickets match the current filters">
          <NoResultsText search={search} tab={tab} total={counts.all} onClear={clearFilters} />
        </section>
      ) : (
        <div className="flex flex-col gap-4 min-[1400px]:flex-row">
          <div className="min-w-0 flex-1 overflow-x-auto">
            <div className="min-w-[1080px]">
              <TableHeader columns={COLUMNS} />
              <GridBody
                label="Tickets ledger"
                columns={COLUMNS}
                rows={rows.map(toGridRow)}
                selectedId={selectedRowId ?? undefined}
                onSelect={setSelectedId}
                onOpen={setSelectedId}
              />
            </div>
          </div>
          {selected === null ? null : (
            <TicketDetailPanel row={selected} detail={detail} detailError={detailError} />
          )}
        </div>
      )}
      <p className="text-caption text-muted">
        Arrow keys, j and k, Home, End and PageUp and PageDown move between rows. Enter on a row
        opens its synced detail. Closed counts closed and merged rows together; a merged row still
        says Merged.
      </p>
    </div>
  )
}

const COLUMNS = [
  { key: 'number', label: 'Number', width: 'w-20 flex-none' },
  { key: 'title', label: 'Title', grow: true },
  { key: 'kind', label: 'Kind', width: 'w-28 flex-none' },
  { key: 'state', label: 'State', width: 'w-24 flex-none' },
  { key: 'labels', label: 'Labels', width: 'w-44 flex-none' },
  { key: 'linked', label: 'Linked items', width: 'w-44 flex-none' },
  { key: 'updated', label: 'Updated', width: 'w-36 flex-none' },
]

function tabLabel(tab: TicketTab): string {
  if (tab === 'open') return 'Open'
  if (tab === 'closed') return 'Closed'
  if (tab === 'not-linked') return 'Not linked'
  return 'All'
}

function emptyLabel(ledger: TicketsLedgerView): string {
  return ledger.neverSynced ? 'No tickets synced (never synced)' : 'No tickets synced yet'
}

function emptyBody(ledger: TicketsLedgerView): string {
  if (ledger.neverSynced) {
    return 'The sync store has no sync recorded yet, so this ledger has nothing to show. Run atlas sync to fill it; this screen does not start a sync, so it offers no action here.'
  }
  return `The last sync at ${ledger.sync?.lastSyncAt ?? 'an unknown time'} brought no tickets, so this ledger is empty. Run atlas sync to fill it again; this screen does not start a sync, so it offers no action here.`
}

/** A short age in words: 42s, 3m, 5h, 2d, as the status line reads it. */
function ageWords(ageMs: number): string {
  const seconds = Math.max(0, Math.floor(ageMs / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

function kindWord(kind: TicketLedgerRow['kind']): string {
  return kind === 'pr' ? 'Pull request' : 'Issue'
}

function stateWord(row: TicketLedgerRow): string {
  if (row.state === 'open') return 'Open'
  if (row.state === 'merged') return 'Merged'
  return 'Closed'
}

function linkedText(row: TicketLedgerRow): string {
  return row.linkedItems.length === 0 ? 'Not linked' : row.linkedItems.join(', ')
}

function toGridRow(row: TicketLedgerRow) {
  return {
    id: String(row.number),
    ariaLabel: `#${row.number}: ${row.title}, ${kindWord(row.kind).toLowerCase()}, ${stateWord(row).toLowerCase()}, ${
      row.linkedItems.length === 0
        ? 'not linked to any port item'
        : `linked items ${row.linkedItems.join(', ')}`
    }`,
    cells: [
      <span key="number" className="font-mono text-caption text-muted">
        #{row.number}
      </span>,
      <span key="title" className="truncate text-text" title={row.title}>
        {row.title}
      </span>,
      <span key="kind" className="truncate">
        {kindWord(row.kind)}
      </span>,
      <span key="state" className="truncate" title={row.stateReason ?? stateWord(row)}>
        {stateWord(row)}
      </span>,
      <span
        key="labels"
        className="truncate"
        title={row.labels.length === 0 ? 'No labels' : row.labels.join(', ')}
      >
        {row.labels.length === 0 ? 'No labels' : row.labels.join(', ')}
      </span>,
      <span
        key="linked"
        className="truncate"
        title={row.linkedItems.length === 0 ? 'Not linked to any port item' : linkedText(row)}
      >
        {linkedText(row)}
      </span>,
      <span key="updated" className="truncate" title={row.updatedAt}>
        {row.updatedAt}
      </span>,
    ],
  }
}

function NoResultsText({
  search,
  tab,
  total,
  onClear,
}: {
  search: string
  tab: TicketTab
  total: number
  onClear(): void
}) {
  const filters = [
    search.trim() === '' ? null : `search "${search.trim()}"`,
    tab === 'all' ? null : `tab ${tabLabel(tab)}`,
  ]
    .filter((part) => part !== null)
    .join(' and ')
  return (
    <div className="grid min-h-[min(40vh,320px)] content-center justify-items-center gap-2 rounded-card border border-dashed border-rule-strong p-8 text-center">
      <h2 className="text-title font-semibold text-text">No tickets match these filters</h2>
      <p className="max-w-[52ch] text-body-sm text-muted">
        Nothing matches {filters || 'the current filters'}. {total} tickets exist without these
        filters; clear them to see every ticket again.
      </p>
      <div className="mt-1 flex flex-wrap justify-center gap-2">
        <Button onClick={onClear}>Clear filters</Button>
      </div>
    </div>
  )
}

function TicketDetailPanel({
  row,
  detail,
  detailError,
}: {
  row: TicketLedgerRow
  detail: TicketDetailView | null
  detailError: string | null
}) {
  const ticket = detail?.ticket ?? null
  const shown = ticket === null ? row : ticket
  return (
    <aside
      className="flex w-full flex-none flex-col gap-3 min-[1400px]:w-80"
      aria-label={`Ticket ${row.number} detail`}
    >
      <section
        aria-label={`Ticket ${row.number} detail (read-only)`}
        className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3"
      >
        <h2 className="text-body font-semibold break-words text-text">
          #{shown.number}: {shown.title}
        </h2>
        <p className="text-body-sm text-text-2">
          {kindWord(shown.kind)} · State: {stateWord(shown)}
          {shown.stateReason === undefined ? '' : ` (${shown.stateReason})`}
        </p>
        <p className="text-body-sm break-words text-text-2">
          Labels: {shown.labels.length === 0 ? 'No labels' : shown.labels.join(', ')}
        </p>
        <p className="text-body-sm break-words">
          <a
            href={shown.url}
            target="_blank"
            rel="noreferrer"
            className="text-accent-text underline"
          >
            {shown.url}
          </a>
        </p>
        <dl className="flex flex-col gap-1 text-body-sm text-text-2">
          <div className="flex gap-2">
            <dt className="flex-none text-muted">Created</dt>
            <dd className="break-words">{shown.createdAt}</dd>
          </div>
          <div className="flex gap-2">
            <dt className="flex-none text-muted">Updated</dt>
            <dd className="break-words">{shown.updatedAt}</dd>
          </div>
          {shown.closedAt === undefined ? null : (
            <div className="flex gap-2">
              <dt className="flex-none text-muted">Closed</dt>
              <dd className="break-words">{shown.closedAt}</dd>
            </div>
          )}
          {shown.mergedAt === undefined ? null : (
            <div className="flex gap-2">
              <dt className="flex-none text-muted">Merged</dt>
              <dd className="break-words">{shown.mergedAt}</dd>
            </div>
          )}
          <div className="flex gap-2">
            <dt className="flex-none text-muted">Fetched</dt>
            <dd className="break-words">{shown.fetchedAt}</dd>
          </div>
        </dl>
        {detailError !== null ? (
          <p className="text-body-sm break-words text-bad">
            The synced detail did not load: {detailError}
          </p>
        ) : ticket === null ? (
          <p className="text-body-sm text-muted">Loading the synced detail...</p>
        ) : (
          <div className="flex flex-col gap-2">
            <h3 className="text-body-sm font-semibold text-text">Synced body</h3>
            <p className="max-h-80 overflow-y-auto text-body-sm break-words whitespace-pre-wrap text-text-2">
              {ticket.body === '' ? 'The synced record has no body.' : ticket.body}
            </p>
          </div>
        )}
      </section>

      <section
        aria-label={`Linked port items for ticket ${row.number}`}
        className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3"
      >
        <h2 className="text-body font-semibold text-text">Linked port items</h2>
        {shown.linkedItems.length === 0 ? (
          <p className="text-body-sm text-text-2">
            Not linked to any port item: no port item claims this ticket and its synced body marks
            none.
          </p>
        ) : (
          <ul className="flex list-none flex-col gap-1 p-0">
            {shown.linkedItems.map((itemId) => {
              const sources = [
                shown.portItemIds.includes(itemId) ? 'a port item claims this ticket' : null,
                shown.markerItemIds.includes(itemId) ? 'the synced body marks this item' : null,
              ].filter((part) => part !== null)
              return (
                <li key={itemId} className="text-body-sm break-words text-text-2">
                  <span className="font-mono text-caption text-muted">{itemId}</span> (linked item):{' '}
                  {sources.join('; ')}.
                </li>
              )
            })}
          </ul>
        )}
        <p className="text-caption text-muted">
          Shown from linkage already stored, never written from this screen: this ledger is
          read-only.
        </p>
      </section>
    </aside>
  )
}
