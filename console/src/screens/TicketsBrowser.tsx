import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError as ApiErrorClass } from '../api/client.ts'
import {
  isTerminal,
  type Job,
  type TicketDetailView,
  type TicketKindFilter,
  type TicketLedgerRow,
  type TicketLinkPreviewView,
  type TicketsLedgerView,
  type TicketTab,
} from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { GridBody } from '../kit/GridBody.tsx'
import { Icon } from '../kit/Icon.tsx'
import { Select } from '../kit/Select.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { TableHeader } from '../kit/TableHeader.tsx'
import { TextInput } from '../kit/TextInput.tsx'
import type { ScreenProps } from '../shell/screen-props.ts'
import { TicketMarkdown } from './ticket-markdown.tsx'

/**
 * The tickets ledger (ticket 102, decision D24): one dense read-only
 * table over the sync store (GET /api/tickets), filterable by tab and
 * search, with the synced detail (GET /api/tickets/:number) beside it.
 * Rows stay in the stated order the resource serves (issue number
 * ascending) with no client re-sort; cells truncate with the full text
 * on the cell title and in the detail panel. Nothing is virtualised,
 * matching the board, checklist and items lists, and ticket creation
 * stays deferred (D24): nothing here writes a ticket. The one action
 * is the sync (ticket #15): it starts the server sync job, which
 * re-reads the configured target repository through gh (read-only,
 * serialised, incremental) and, when it lands, this ledger re-reads so
 * the rows and the sync age are current. Ticket state, the tabs and
 * the link markers are navigation and traceability only: they never
 * feed Done or any other derivation, and the counts beside the tabs
 * say so where they show.
 * Linked items in the detail are already-stored linkage shown as
 * stored: port items whose tickets claim the number, and item ids the
 * synced body marks. The synced body renders as sanitised Markdown.
 */
export function TicketsBrowser(props: ScreenProps) {
  const { api, job, startSync, keyHandler, onSummary, onChips, graphVersion } = props
  const { urlParams, onUrlParams, onFocusRecord } = props
  const [ledger, setLedger] = useState<TicketsLedgerView | null>(null)
  const [error, setError] = useState<ApiErrorClass | null>(null)
  const [retrying, setRetrying] = useState(false)
  // URL state (ticket 21): seed tab, search, and focus once from the link
  // this mounting opened with; the #15 kind/label filters start at defaults.
  const [tab, setTab] = useState<TicketTab>(() =>
    urlParams?.tab === 'open' || urlParams?.tab === 'closed' || urlParams?.tab === 'not-linked'
      ? urlParams.tab
      : 'all',
  )
  const [search, setSearch] = useState(() => urlParams?.q ?? '')
  const [kindFilter, setKindFilter] = useState<TicketKindFilter>('all')
  const [labelFilter, setLabelFilter] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(() => urlParams?.focus ?? null)
  const linkedFocusRef = useRef<string | null>(urlParams?.focus ?? null)
  const linkedCheckedRef = useRef(false)
  const [linkedNote, setLinkedNote] = useState<string | null>(null)
  const [detail, setDetail] = useState<TicketDetailView | null>(null)
  const [detailError, setDetailError] = useState<string | null>(null)

  const load = useCallback(async (): Promise<TicketsLedgerView | null> => {
    try {
      const loaded = await api.tickets({ tab, q: search, kind: kindFilter, label: labelFilter })
      setLedger(loaded)
      setError(null)
      return loaded
    } catch (cause) {
      setError(cause instanceof ApiErrorClass ? cause : (cause as ApiErrorClass))
      return null
    }
  }, [api, search, tab, kindFilter, labelFilter])

  // biome-ignore lint/correctness/useExhaustiveDependencies: a finished job bumps graphVersion to refetch.
  useEffect(() => {
    void load()
  }, [load, graphVersion])

  // A landed sync re-reads the ledger even where the shell's graphVersion
  // bump is not in play (the screen under test, a reattached job): once per
  // sync job, when it succeeds. A failed sync shows its notice instead.
  const syncLandedFor = useRef<string | null>(null)
  const syncJob = job?.type === 'sync' ? job : null
  useEffect(() => {
    if (syncJob === null || syncJob.state !== 'succeeded') return
    if (syncLandedFor.current === syncJob.id) return
    syncLandedFor.current = syncJob.id
    void load()
  }, [load, syncJob])
  const syncRunning = syncJob !== null && !isTerminal(syncJob.state)
  const syncFailed = syncJob?.state === 'failed' ? syncJob : null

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
    if (kindFilter !== 'all') {
      chips.push({
        key: 'kind',
        label: `Kind: ${kindFilter === 'pr' ? 'Pull request' : 'Issue'}`,
        onRemove: () => setKindFilter('all'),
      })
    }
    if (labelFilter !== '') {
      chips.push({
        key: 'label',
        label: `Label: ${labelFilter}`,
        onRemove: () => setLabelFilter(''),
      })
    }
    onChips(chips)
  }, [onChips, search, tab, kindFilter, labelFilter])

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
      <div className="flex flex-col gap-3 px-6 py-5 max-[1000px]:px-4">
        <ErrorPanel
          error={error}
          onRetry={() => void retry()}
          retrying={retrying}
          title="The tickets ledger did not load"
        />
        <div className="flex justify-center">
          <Button variant="primary" pending={syncRunning} onClick={startSync}>
            Retry sync
          </Button>
        </div>
        <SyncJobNotice job={syncFailed} onRetry={startSync} />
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
      <div className="flex flex-col gap-3 px-6 py-5 max-[1000px]:px-4">
        <section
          aria-label={emptyLabel(ledger)}
          className="grid min-h-[min(40vh,320px)] content-center justify-items-center gap-2 rounded-card border border-dashed border-rule-strong p-8 text-center"
        >
          <h2 className="text-title font-semibold text-text">No tickets synced yet</h2>
          <p className="max-w-[52ch] text-body-sm text-muted">{emptyBody(ledger)}</p>
          <div className="mt-1">
            <Button variant="primary" pending={syncRunning} onClick={startSync}>
              Sync GitHub
            </Button>
          </div>
          <SyncJobNotice job={syncFailed} onRetry={startSync} />
        </section>
      </div>
    )
  }

  const clearFilters = (): void => {
    setSearch('')
    setTab('all')
    setKindFilter('all')
    setLabelFilter('')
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
        <Select
          label="Kind"
          value={kindFilter}
          options={[
            { value: 'all', label: `All kinds (${counts.all})` },
            {
              value: 'issue',
              label: `Issue (${kindCount(ledger, 'issue')})`,
            },
            {
              value: 'pr',
              label: `Pull request (${kindCount(ledger, 'pr')})`,
            },
          ]}
          onChange={(value) => setKindFilter(value === 'issue' || value === 'pr' ? value : 'all')}
        />
        <Select
          label="Label"
          value={labelFilter}
          options={[
            { value: '', label: `All labels (${counts.all})` },
            ...(ledger.facets?.labels ?? []).map((entry) => ({
              value: entry.label,
              label: `${entry.label} (${entry.count})`,
            })),
          ]}
          onChange={setLabelFilter}
        />
        <Button variant="primary" pending={syncRunning} onClick={startSync}>
          Sync GitHub
        </Button>
        <Button onClick={() => void retry()}>Re-read tickets</Button>
        <p className="max-w-[52ch] text-body-sm text-muted">
          Rows stay in number ascending order; cells truncate, with the full text on the cell and in
          the detail panel beside the table. This ledger is read-only (ticket creation stays
          deferred, D24). Ticket state, the tabs and the link markers are navigation and
          traceability only: they never feed Done or any other derivation. The counts describe the
          whole sync store, whatever the filters show.
        </p>
      </div>
      <SyncJobNotice job={syncFailed} onRetry={startSync} />
      {rows.length === 0 ? (
        <section aria-label="No tickets match the current filters">
          <NoResultsText
            search={search}
            tab={tab}
            kind={kindFilter}
            label={labelFilter}
            total={counts.all}
            onClear={clearFilters}
          />
        </section>
      ) : (
        <div className="flex flex-col gap-4 min-[1400px]:flex-row">
          <div className="min-w-0 flex-1 overflow-x-auto">
            <div className="min-w-[1240px]">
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
            <TicketDetailPanel
              key={selected.number}
              row={selected}
              detail={detail}
              detailError={detailError}
              api={api}
            />
          )}
        </div>
      )}
      <p className="text-caption text-muted">
        Arrow keys, j and k, Home, End and PageUp and PageDown move between rows. Space peeks at the
        selected row and Enter opens its synced detail. Closed counts closed and merged rows
        together; a merged row still says Merged. Ticket state and link markers never feed Done.
      </p>
    </div>
  )
}

const COLUMNS = [
  { key: 'number', label: 'Number', width: 'w-20 flex-none' },
  { key: 'title', label: 'Title', grow: true },
  { key: 'kind', label: 'Kind', width: 'w-28 flex-none' },
  { key: 'state', label: 'State', width: 'w-24 flex-none' },
  { key: 'reason', label: 'Close reason', width: 'w-36 flex-none' },
  { key: 'labels', label: 'Labels', width: 'w-44 flex-none' },
  { key: 'linked', label: 'Linked items', width: 'w-44 flex-none' },
  { key: 'updated', label: 'Updated', width: 'w-36 flex-none' },
]

function kindCount(ledger: TicketsLedgerView, kind: 'issue' | 'pr'): number {
  return ledger.facets?.kinds.find((entry) => entry.kind === kind)?.count ?? 0
}

/** The reason a row closed, as GitHub sent it; open rows say Open. */
function reasonWord(row: TicketLedgerRow): string {
  if (row.stateReason !== undefined) return row.stateReason
  return row.state === 'open' ? 'Open' : 'Not recorded'
}

/** A failed sync job, named with its error and a Retry sync (ticket #15). */
function SyncJobNotice({ job, onRetry }: { job: Job | null; onRetry(): void }) {
  if (job === null || job.state !== 'failed') return null
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-2 rounded-card border border-bad px-3 py-2 text-body-sm text-text-2"
    >
      <Icon name="alert" className="text-bad" />
      <span className="break-words">
        The sync did not finish: {job.error?.message ?? 'the sync job failed'}.
        {job.error?.why === undefined ? '' : ` Why: ${job.error.why}`}
        {job.preserved === null ? '' : ` Preserved: ${job.preserved}`}
      </span>
      <Button onClick={onRetry}>Retry sync</Button>
    </div>
  )
}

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
    return 'The sync store has no sync recorded yet, so this ledger has nothing to show. Sync GitHub to read the configured target repository through gh and fill it.'
  }
  return `The last sync at ${ledger.sync?.lastSyncAt ?? 'an unknown time'} brought no tickets, so this ledger is empty. Sync GitHub to fill it again.`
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
    ariaLabel: `#${row.number}: ${row.title}, ${kindWord(row.kind).toLowerCase()}, ${stateWord(row).toLowerCase()}, close reason ${reasonWord(row)}, ${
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
      <span key="reason" className="truncate" title={reasonWord(row)}>
        {reasonWord(row)}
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
  kind,
  label,
  total,
  onClear,
}: {
  search: string
  tab: TicketTab
  kind: TicketKindFilter
  label: string
  total: number
  onClear(): void
}) {
  const filters = [
    search.trim() === '' ? null : `search "${search.trim()}"`,
    tab === 'all' ? null : `tab ${tabLabel(tab)}`,
    kind === 'all' ? null : `kind ${kind === 'pr' ? 'pull request' : 'issue'}`,
    label === '' ? null : `label "${label}"`,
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
  api,
}: {
  row: TicketLedgerRow
  detail: TicketDetailView | null
  detailError: string | null
  api: ScreenProps['api']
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
            <h3 className="text-body-sm font-semibold text-text">
              Synced body (sanitised Markdown)
            </h3>
            {ticket.body === '' ? (
              <p className="text-body-sm text-text-2">The synced record has no body.</p>
            ) : (
              <div className="max-h-80 overflow-y-auto">
                <TicketMarkdown body={ticket.body} />
              </div>
            )}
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

      <LinkDryRunSection api={api} ticketNumber={row.number} />
    </aside>
  )
}

/**
 * The Link item dry run (ticket #27): naming an item and asking for the
 * preview opens the server-owned GET link-preview preview (a read) and
 * shows its marker, gate blockers, body after injection, and would-run
 * argv. Applying stays deferred, so this section never writes a ticket,
 * never makes the item planned or Done, and says so where it states its
 * result.
 */
function LinkDryRunSection({
  api,
  ticketNumber,
}: {
  api: ScreenProps['api']
  ticketNumber: number
}) {
  const [itemId, setItemId] = useState('')
  const [preview, setPreview] = useState<TicketLinkPreviewView | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const runPreview = useCallback(async (): Promise<void> => {
    const trimmed = itemId.trim()
    if (trimmed === '') {
      setPreview(null)
      setPreviewError('Name a port item id first, then preview the link dry run.')
      return
    }
    setBusy(true)
    try {
      const view = await api.ticketLinkPreview(ticketNumber, trimmed)
      setPreview(view)
      setPreviewError(null)
    } catch (cause) {
      setPreview(null)
      setPreviewError(
        cause instanceof ApiErrorClass
          ? `${cause.message} (${cause.code})`
          : 'The link preview did not load',
      )
    } finally {
      setBusy(false)
    }
  }, [api, itemId, ticketNumber])

  return (
    <section
      aria-label={`Link item dry run for ticket ${ticketNumber}`}
      className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3"
    >
      <h2 className="text-body font-semibold text-text">Link item (dry run)</h2>
      <p className="text-body-sm text-text-2">
        Preview writing the port-atlas marker for an item into this ticket. The preview creates
        nothing and edits nothing: applying stays deferred until the owner decision after the live
        trial (#76), and linking never makes an item planned or Done.
      </p>
      <div className="flex flex-wrap items-start gap-2">
        <TextInput label="Link item id" value={itemId} onChange={setItemId} />
        <Button pending={busy} onClick={() => void runPreview()}>
          Preview link dry run
        </Button>
      </div>
      {previewError !== null ? (
        <p role="alert" className="text-body-sm break-words text-bad">
          {previewError}
        </p>
      ) : null}
      {preview !== null ? (
        <div className="flex flex-col gap-1 text-body-sm text-text-2">
          <p className="break-words">
            Marker <span className="font-mono text-caption text-muted">{preview.marker}</span> for
            item <span className="font-mono text-caption text-muted">{preview.itemId}</span> in{' '}
            {preview.repository}:{' '}
            {preview.alreadyMarked
              ? 'already marked in the synced body, so nothing would run.'
              : 'not marked yet.'}{' '}
            {preview.ready
              ? 'The criteria gate passes.'
              : 'The criteria gate does not pass yet, so creation would refuse.'}
          </p>
          {preview.gateBlockers.length > 0 ? (
            <ul className="flex list-disc flex-col gap-1 pl-5">
              {preview.gateBlockers.map((blocker) => (
                <li key={blocker} className="break-words">
                  {blocker}
                </li>
              ))}
            </ul>
          ) : null}
          <p className="break-words">
            Would-run gh (not executed):{' '}
            {preview.wouldRunGhArgv.length === 0
              ? '(none: already marked)'
              : preview.wouldRunGhArgv.join(' ')}
          </p>
          <p className="text-caption text-muted">
            Criteria revision {preview.criteriaRevision ?? '(none recorded)'}. Nothing was created
            or linked: linked count {preview.linked}. Board state still derives from the queue, the
            criteria gate, and the proof record.
          </p>
        </div>
      ) : null}
    </section>
  )
}
