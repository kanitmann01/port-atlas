import { useVirtualizer } from '@tanstack/react-virtual'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import { rollUpStatus } from '../../../src/core/status/engine.ts'
import {
  isLegacyExtractionGapException,
  isLegacyExtractionGapOutcome,
  type Status,
} from '../../../src/shared/vocab.ts'
import { ApiError as ApiErrorClass } from '../api/client.ts'
import type {
  BoardCard,
  BoardColumnId,
  ItemReadView,
  ItemsFeaturesSummary,
  QueueHandOff,
} from '../api/types.ts'
import { BOARD_COLUMN_LABELS } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { Chip } from '../kit/Chip.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { Icon } from '../kit/Icon.tsx'
import { Select } from '../kit/Select.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { StatusTag } from '../kit/StatusTag.tsx'
import { type TableColumn, TableHeader } from '../kit/TableHeader.tsx'
import { TextInput } from '../kit/TextInput.tsx'
import type { ScreenProps } from '../shell/screen-props.ts'
import { FirstRunScreen } from './FirstRunScreen.tsx'
import { noPortItemsSentence } from './no-items-empty.ts'

/**
 * The items work queue (tickets #98 and #16): the list and the tree are two
 * views of one ordering. The list is virtualised with the same TanStack
 * windowing the Port map list uses (already a project dependency, MIT), so
 * only the visible window is in the DOM. Filters cover lifecycle status,
 * board column, area, who, ticket, and link provenance, with a sort and a
 * shown-of-total toolbar. Selection is held by item id in a set across
 * sort and filter; `x` toggles the focused row and the bulk bar reads
 * "N selected of M". Row keys: `s` records a skip (its decision reference
 * is required), `A` sets who, `E` edits non-gate fields; every write is
 * optimistic with a pending dot and an inline rollback message at the row.
 * There is no status-override action and no parity badge: a stored legacy
 * override is shown labelled only, and a parent's tree roll-up is labelled
 * navigation-only display that never derives Done for any item. Criteria
 * stay read-only here (D32): the summary links to the proof detail, the
 * sole criteria writer. Gate writes keep their proof-digest guard on the
 * board routes; the writes on this screen are non-gate.
 */
export function ItemsBrowser(props: ScreenProps) {
  const { api, status, job, startBuild, onNavigate, onOpenProof } = props
  const { keyHandler, onSummary, onChips, graphVersion } = props
  const { urlParams, onUrlParams, onFocusRecord, onRefreshCounts } = props
  const [rows, setRows] = useState<BoardCard[] | null>(null)
  const [error, setError] = useState<ApiErrorClass | null>(null)
  const [retrying, setRetrying] = useState(false)
  // URL state (ticket 21): seed search, area, and focus once from the link
  // this mounting opened with; the other #16 filters start at their defaults.
  const [search, setSearch] = useState(() => urlParams?.q ?? '')
  const [area, setArea] = useState(() => urlParams?.area ?? 'all')
  const [lifecycleFilter, setLifecycleFilter] = useState('all')
  const [columnFilter, setColumnFilter] = useState('all')
  const [whoFilter, setWhoFilter] = useState('all')
  const [ticketFilter, setTicketFilter] = useState('')
  const [provenanceFilter, setProvenanceFilter] = useState('all')
  const [sortKey, setSortKey] = useState('queue')
  const [viewMode, setViewMode] = useState<'list' | 'tree'>('list')
  const [selectedId, setSelectedId] = useState<string | null>(() => urlParams?.focus ?? null)
  const linkedFocusRef = useRef<string | null>(urlParams?.focus ?? null)
  const linkedCheckedRef = useRef(false)
  const [linkedNote, setLinkedNote] = useState<string | null>(null)
  const [checkedIds, setCheckedIds] = useState<ReadonlySet<string>>(new Set())
  const [pendingById, setPendingById] = useState<Readonly<Record<string, string>>>({})
  const [rollbackById, setRollbackById] = useState<Readonly<Record<string, string>>>({})
  const [whoNotice, setWhoNotice] = useState<string | null>(null)
  const gridMoveRef = useRef<((index: number) => void) | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [itemRead, setItemRead] = useState<ItemReadView | null>(null)
  const [itemReadError, setItemReadError] = useState<string | null>(null)
  const [seeding, setSeeding] = useState(false)
  const [seedNotice, setSeedNotice] = useState<string | null>(null)
  const [seedError, setSeedError] = useState<Refusal | null>(null)
  const [featuresSummary, setFeaturesSummary] = useState<ItemsFeaturesSummary | null>(null)

  const load = useCallback(async (): Promise<BoardCard[] | null> => {
    try {
      const view =
        typeof api.itemsView === 'function'
          ? await api.itemsView()
          : { items: await api.items(), features: null }
      setRows(view.items)
      setFeaturesSummary(view.features ?? null)
      setError(null)
      return view.items
    } catch (cause) {
      setError(cause instanceof ApiErrorClass ? cause : (cause as ApiErrorClass))
      return null
    }
  }, [api])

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

  // Seed from Tier 0 capabilities (ticket 120): the server writes one item
  // per source capability and reports skips; then reload so the new rows
  // show, keeping the created count as the notice over the table.
  const seedTier0 = useCallback(async (): Promise<void> => {
    setSeeding(true)
    setSeedError(null)
    try {
      const result = await api.seedTier0Items()
      const created = result.createdIds.length
      const covered = result.skipped.filter((skip) => skip.reason === 'already-covered').length
      const buckets = result.skipped.filter((skip) => skip.reason === 'unknown-bucket').length
      const parts: string[] = []
      if (covered > 0) {
        parts.push(
          `Skipped ${covered} ${covered === 1 ? 'capability' : 'capabilities'} already carrying an item.`,
        )
      }
      if (buckets > 0) {
        parts.push(
          `Skipped ${buckets} unknown-section bucket ${buckets === 1 ? 'capability' : 'capabilities'} with no section.`,
        )
      }
      setSeedNotice(
        `Created ${created} port item${created === 1 ? '' : 's'} from Tier 0 capabilities.` +
          (parts.length === 0 ? '' : ` ${parts.join(' ')}`),
      )
      await load()
      try {
        await onRefreshCounts?.()
      } catch {
        // The rail keeps its last counts; the created items stay on screen.
      }
    } catch (cause) {
      setSeedError(refusalOf(cause))
    } finally {
      setSeeding(false)
    }
  }, [api, load, onRefreshCounts])

  const areas = [...new Set((rows ?? []).map((row) => row.area))].sort()
  const provenances = [...new Set((rows ?? []).flatMap((row) => row.linkProvenances))].sort()
  const filtered = (rows ?? []).filter((row) => {
    if (area !== 'all' && row.area !== area) return false
    if (lifecycleFilter !== 'all' && row.status !== lifecycleFilter) return false
    if (columnFilter === 'none' && row.column !== null) return false
    if (columnFilter !== 'all' && columnFilter !== 'none' && row.column !== columnFilter)
      return false
    if (whoFilter === 'unset' && row.who !== null) return false
    if ((whoFilter === 'owner' || whoFilter === 'agent') && row.who !== whoFilter) return false
    if (provenanceFilter !== 'all' && !row.linkProvenances.includes(provenanceFilter)) return false
    const ticketNeedle = ticketFilter.trim().replace(/^#/, '')
    if (
      ticketNeedle !== '' &&
      !row.tickets.some((ticket) => String(ticket.number).includes(ticketNeedle))
    )
      return false
    if (search.trim() === '') return true
    const needle = search.trim().toLowerCase()
    return (
      row.itemId.toLowerCase().includes(needle) ||
      row.title.toLowerCase().includes(needle) ||
      row.area.toLowerCase().includes(needle)
    )
  })
  const ordered = [...filtered].sort((a, b) => {
    if (sortKey === 'id') return a.itemId.localeCompare(b.itemId)
    if (sortKey === 'title')
      return a.title.localeCompare(b.title) || a.itemId.localeCompare(b.itemId)
    if (sortKey === 'area') return a.area.localeCompare(b.area) || a.itemId.localeCompare(b.itemId)
    if (sortKey === 'lifecycle')
      return (
        LIFECYCLE_ORDER.indexOf(a.status) - LIFECYCLE_ORDER.indexOf(b.status) ||
        a.itemId.localeCompare(b.itemId)
      )
    return a.position - b.position
  })
  const displayRows = buildDisplayRows(ordered, viewMode)
  const selected = ordered.find((row) => row.itemId === selectedId) ?? ordered[0] ?? null
  const selectedRowId = selected?.itemId ?? null

  const toggleChecked = useCallback((itemId: string): void => {
    setCheckedIds((current) => {
      const next = new Set(current)
      if (next.has(itemId)) next.delete(itemId)
      else next.add(itemId)
      return next
    })
  }, [])

  // URL state (ticket 21): write filters and focus back as they change, report
  // the focused record to the shell palette, and note a stale linked focus
  // once the rows settle (falling back to the first matching row).
  useEffect(() => {
    onUrlParams?.({
      q: search === '' ? null : search,
      area: area === 'all' ? null : area,
      focus: selectedRowId,
    })
  }, [area, onUrlParams, search, selectedRowId])

  useEffect(() => {
    onFocusRecord?.(
      selected === null
        ? null
        : {
            kind: 'item',
            id: selected.itemId,
            label: selected.itemId,
            destination: 'items',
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
      rows === null ||
      rows.length === 0 ||
      filtered.length === 0
    ) {
      return
    }
    linkedCheckedRef.current = true
    if (!filtered.some((row) => row.itemId === linked)) {
      setLinkedNote(
        `The linked item ${linked} is not in this view, so the first matching item is selected instead.`,
      )
    }
  }, [filtered, rows])

  useEffect(() => {
    if (rows !== null) onSummary(`${filtered.length} of ${rows.length} items`)
  }, [filtered.length, onSummary, rows])

  useEffect(() => {
    const chips: Array<{ key: string; label: string; onRemove(): void }> = []
    if (search.trim() !== '') {
      chips.push({
        key: 'search',
        label: `Search: ${search.trim()}`,
        onRemove: () => setSearch(''),
      })
    }
    if (area !== 'all') {
      chips.push({ key: 'area', label: `Area: ${area}`, onRemove: () => setArea('all') })
    }
    if (lifecycleFilter !== 'all') {
      chips.push({
        key: 'lifecycle',
        label: `Status: ${lifecycleFilter}`,
        onRemove: () => setLifecycleFilter('all'),
      })
    }
    if (columnFilter !== 'all') {
      chips.push({
        key: 'column',
        label: `Board column: ${columnFilter}`,
        onRemove: () => setColumnFilter('all'),
      })
    }
    if (whoFilter !== 'all') {
      chips.push({ key: 'who', label: `Who: ${whoFilter}`, onRemove: () => setWhoFilter('all') })
    }
    if (ticketFilter.trim() !== '') {
      chips.push({
        key: 'ticket',
        label: `Ticket: ${ticketFilter.trim()}`,
        onRemove: () => setTicketFilter(''),
      })
    }
    if (provenanceFilter !== 'all') {
      chips.push({
        key: 'provenance',
        label: `Link provenance: ${provenanceFilter}`,
        onRemove: () => setProvenanceFilter('all'),
      })
    }
    onChips(chips)
  }, [
    area,
    columnFilter,
    lifecycleFilter,
    onChips,
    provenanceFilter,
    search,
    ticketFilter,
    whoFilter,
  ])

  const loadItemRead = useCallback(
    async (itemId: string): Promise<ItemReadView | null> => {
      try {
        const view = await api.item(itemId)
        setItemRead(view)
        setItemReadError(null)
        return view
      } catch (cause) {
        setItemRead(null)
        setItemReadError(
          cause instanceof ApiErrorClass
            ? `${cause.message} (${cause.code})`
            : 'The summary did not load',
        )
        return null
      }
    },
    [api],
  )

  useEffect(() => {
    if (selectedRowId === null) {
      setItemRead(null)
      return
    }
    let cancelled = false
    void (async () => {
      const view = await loadItemRead(selectedRowId)
      if (cancelled || view === null) return
      setItemRead(view)
    })()
    return () => {
      cancelled = true
    }
  }, [loadItemRead, selectedRowId])

  const focusRowByIndex = useCallback(
    (index: number): void => {
      const row = displayRows[index]
      if (row === undefined) return
      setSelectedId(row.row.itemId)
      if (gridMoveRef.current !== null) gridMoveRef.current(index)
      else document.querySelector<HTMLElement>(`[data-grid-row="${row.row.itemId}"]`)?.focus()
    },
    [displayRows],
  )

  // Optimistic writes (ticket #16): mutate the row at once with a pending
  // dot; on failure restore the snapshot and leave the rollback message at
  // the row. The server answer then replaces the optimistic row.
  const optimisticWrite = useCallback(
    async (
      itemId: string,
      label: string,
      mutate: (row: BoardCard) => BoardCard,
      write: () => Promise<BoardCard | null>,
    ): Promise<boolean> => {
      const snapshot = rows
      if (snapshot === null) return false
      setRollbackById((current) => ({ ...current, [itemId]: '' }))
      setPendingById((current) => ({ ...current, [itemId]: label }))
      setRows(snapshot.map((row) => (row.itemId === itemId ? mutate(row) : row)))
      try {
        const saved = await write()
        setPendingById((current) => ({ ...current, [itemId]: '' }))
        if (saved !== null) {
          setRows((current) =>
            current === null
              ? current
              : current.map((row) => (row.itemId === itemId ? saved : row)),
          )
        } else {
          await load()
        }
        try {
          await onRefreshCounts?.()
        } catch {
          // The rail keeps its last counts; the saved row stays on screen.
        }
        return true
      } catch (cause) {
        setRows(snapshot)
        setPendingById((current) => ({ ...current, [itemId]: '' }))
        const detail =
          cause instanceof ApiErrorClass ? `${cause.message} (${cause.code})` : 'the write failed'
        setRollbackById((current) => ({
          ...current,
          [itemId]: `Rolled back: ${label} was not saved (${detail}). The row is unchanged.`,
        }))
        return false
      }
    },
    [load, onRefreshCounts, rows],
  )

  const recordSkip = useCallback(
    async (itemId: string, decisionRef: string): Promise<boolean> =>
      optimisticWrite(
        itemId,
        'Skip',
        (row) => ({
          ...row,
          decisionRefs: row.decisionRefs.includes(decisionRef.trim())
            ? row.decisionRefs
            : [...row.decisionRefs, decisionRef.trim()],
          status: 'skipped',
          column: null,
        }),
        () => api.skipItem(itemId, { by: 'owner', decisionRef }),
      ),
    [api, optimisticWrite],
  )

  const setWho = useCallback(
    async (itemId: string, who: 'owner' | 'agent'): Promise<boolean> => {
      const ok = await optimisticWrite(
        itemId,
        'Who',
        (row) => ({ ...row, who }),
        async () => {
          const result = await api.setItemWho(itemId, { by: 'owner', who })
          setWhoNotice(
            `Who set to ${who} for ${itemId}. Offer: apply repository label ${result.labelOffer.label} (${result.labelOffer.note})`,
          )
          return result.card
        },
      )
      if (!ok) setWhoNotice(null)
      return ok
    },
    [api, optimisticWrite],
  )

  const editItem = useCallback(
    async (
      itemId: string,
      fields: { title?: string; area?: string; who?: 'owner' | 'agent' },
    ): Promise<boolean> =>
      optimisticWrite(
        itemId,
        'Edit',
        (row) => ({
          ...row,
          ...(fields.title === undefined ? {} : { title: fields.title }),
          ...(fields.area === undefined ? {} : { area: fields.area }),
          ...(fields.who === undefined ? {} : { who: fields.who }),
        }),
        () => api.editItem(itemId, { by: 'owner', ...fields }),
      ),
    [api, optimisticWrite],
  )

  useEffect(() => {
    keyHandler.current = {
      move: (delta) => {
        const current =
          selectedRowId === null
            ? -1
            : displayRows.findIndex((entry) => entry.row.itemId === selectedRowId)
        focusRowByIndex(
          current < 0 ? 0 : Math.min(displayRows.length - 1, Math.max(0, current + delta)),
        )
      },
      peek: () =>
        focusRowByIndex(
          selectedRowId === null
            ? 0
            : displayRows.findIndex((entry) => entry.row.itemId === selectedRowId),
        ),
      open: () => {
        if (selectedRowId !== null) onOpenProof(selectedRowId)
      },
    }
    return () => {
      keyHandler.current = null
    }
  }, [displayRows, focusRowByIndex, keyHandler, onOpenProof, selectedRowId])

  if (error !== null && rows === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <ErrorPanel
          error={error}
          onRetry={() => void retry()}
          retrying={retrying}
          title="This view did not load"
        />
      </div>
    )
  }

  if (rows === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <Skeleton rows={8} label="Loading items" />
      </div>
    )
  }

  if (rows.length === 0) {
    const builtSentence = noPortItemsSentence(status)
    if (builtSentence !== null) {
      return (
        <div className="flex flex-col gap-3 px-6 py-5 max-[1000px]:px-4">
          <section className="grid min-h-[min(40vh,320px)] content-center justify-items-center gap-2 rounded-card border border-dashed border-rule-strong p-8 text-center">
            <h2 className="text-title font-semibold text-text">No port items yet</h2>
            <p className="max-w-[52ch] text-body-sm text-muted">{builtSentence}</p>
            <p className="max-w-[52ch] text-body-sm text-muted">
              Create one item per Tier 0 capability of the source repository. Seeding is idempotent:
              a capability that already carries an item is skipped, never duplicated.
            </p>
            {featuresSummary === null ? null : (
              <p className="max-w-[52ch] text-body-sm text-muted">
                {featuresSummary.total === 0
                  ? 'No discovered features are recorded yet. Accepting a mined proposal in Review records a discovered feature and creates no port item.'
                  : `Discovered features: ${featuresSummary.total} recorded, ${featuresSummary.covered} covered, ${featuresSummary.partiallyCovered} partially covered, ${featuresSummary.uncovered} uncovered. Accepting a mined proposal in Review records a discovered feature and creates no port item; select a file on the Port Map to derive its migration unit.`}
              </p>
            )}
            <div className="mt-1 flex flex-wrap justify-center gap-2">
              <Button variant="primary" pending={seeding} onClick={() => void seedTier0()}>
                Create items from Tier 0 capabilities
              </Button>
              <Button onClick={() => onNavigate('map')}>Open Port Map to select a file</Button>
              <Button onClick={() => onNavigate('review')}>Open Review for mined proposals</Button>
            </div>
            {seedNotice === null ? null : (
              <p aria-live="polite" className="max-w-[52ch] text-body-sm text-text-2">
                {seedNotice}
              </p>
            )}
          </section>
          {seedError === null ? null : <RefusalPanel refusal={seedError} itemRead={null} />}
        </div>
      )
    }
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <FirstRunScreen
          screen="items"
          status={status}
          job={job}
          startBuild={startBuild}
          onNavigate={onNavigate}
        />
      </div>
    )
  }

  const clearFilters = (): void => {
    setSearch('')
    setArea('all')
    setLifecycleFilter('all')
    setColumnFilter('all')
    setWhoFilter('all')
    setTicketFilter('')
    setProvenanceFilter('all')
  }

  const reread = async (): Promise<void> => {
    const loaded = await load()
    if (loaded !== null && selectedRowId !== null) {
      await loadItemRead(selectedRowId)
    }
  }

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
      {status?.stale === true ? (
        <p className="flex flex-wrap items-center gap-2 rounded-card border border-rule-strong bg-surface-2 px-3 py-2 text-body-sm text-text-2">
          <Icon name="alert" className="text-text" />
          The graph is stale, so the table is from the last read and derived board columns may be
          out of date.
        </p>
      ) : null}
      {seedNotice === null ? null : (
        <p
          aria-live="polite"
          className="rounded-card border border-rule bg-surface px-3 py-2 text-body-sm text-text-2"
        >
          {seedNotice}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <div className="inline-flex gap-1">
          <Button
            variant="tab"
            aria-pressed={viewMode === 'list'}
            onClick={() => setViewMode('list')}
          >
            List view
          </Button>
          <Button
            variant="tab"
            aria-pressed={viewMode === 'tree'}
            onClick={() => setViewMode('tree')}
          >
            Tree view
          </Button>
        </div>
        <TextInput label="Search items" value={search} onChange={setSearch} icon="search" />
        <Select
          label="Status filter"
          value={lifecycleFilter}
          options={[
            { value: 'all', label: 'All statuses' },
            ...LIFECYCLE_ORDER.map((name) => ({ value: name, label: LIFECYCLE_LABELS[name] })),
          ]}
          onChange={setLifecycleFilter}
        />
        <Select
          label="Board column filter"
          value={columnFilter}
          options={[
            { value: 'all', label: 'All board columns' },
            { value: 'none', label: 'No board column' },
            ...Object.entries(BOARD_COLUMN_LABELS).map(([value, label]) => ({ value, label })),
          ]}
          onChange={setColumnFilter}
        />
        <Select
          label="Area filter"
          value={area}
          options={[
            { value: 'all', label: 'All areas' },
            ...areas.map((name) => ({ value: name, label: name })),
          ]}
          onChange={setArea}
        />
        <Select
          label="Who filter"
          value={whoFilter}
          options={[
            { value: 'all', label: 'Anyone' },
            { value: 'owner', label: 'Owner' },
            { value: 'agent', label: 'Agent' },
            { value: 'unset', label: 'Not set' },
          ]}
          onChange={setWhoFilter}
        />
        <TextInput label="Ticket filter" value={ticketFilter} onChange={setTicketFilter} />
        <Select
          label="Link provenance filter"
          value={provenanceFilter}
          options={[
            { value: 'all', label: 'Any provenance' },
            ...provenances.map((name) => ({ value: name, label: name })),
          ]}
          onChange={setProvenanceFilter}
        />
        <Select
          label="Sort items"
          value={sortKey}
          options={[
            { value: 'queue', label: 'Shared queue order' },
            { value: 'id', label: 'Item id' },
            { value: 'title', label: 'Title' },
            { value: 'area', label: 'Area' },
            { value: 'lifecycle', label: 'Lifecycle status' },
          ]}
          onChange={setSortKey}
        />
        <Button onClick={() => void reread()}>Re-read items</Button>
        <p className="text-body-sm text-text-2">
          {filtered.length} of {rows.length} items
        </p>
        <p className="max-w-[52ch] text-body-sm text-muted">
          The list and the tree are two views of one ordering (shared queue order by default:
          dependencies first, then Tier 0 area, then item id); cells truncate, with the full text on
          the cell and in the panel beside the table.
        </p>
      </div>
      {checkedIds.size === 0 ? null : (
        <p aria-live="polite" className="text-body-sm font-semibold text-text">
          {checkedIds.size} selected of {rows.length}
        </p>
      )}
      {whoNotice === null ? null : (
        <p aria-live="polite" className="text-body-sm text-text-2">
          {whoNotice}
        </p>
      )}
      {filtered.length === 0 ? (
        <section aria-label="No items match the current filters">
          <NoResultsText search={search} area={area} onClear={clearFilters} />
        </section>
      ) : (
        <div className="flex flex-col gap-4 min-[1400px]:flex-row">
          <div className="min-w-0 flex-1 overflow-x-auto">
            <div className="min-w-[1180px]">
              <TableHeader columns={COLUMNS} />
              <ItemsVirtualGrid
                label={viewMode === 'tree' ? 'Work queue items tree' : 'Work queue items'}
                displayRows={displayRows}
                columns={COLUMNS}
                density={props.density}
                scrollRef={scrollRef}
                moveRef={gridMoveRef}
                selectedId={selectedRowId ?? undefined}
                checkedIds={checkedIds}
                pendingById={pendingById}
                rollbackById={rollbackById}
                onSelect={setSelectedId}
                onToggleChecked={toggleChecked}
                onOpenProof={onOpenProof}
              />
            </div>
          </div>
          {selected === null ? null : (
            <ItemSidePanel
              api={api}
              preferredRunner={status?.runner}
              row={selected}
              itemRead={itemRead}
              itemReadError={itemReadError}
              onOpenProof={onOpenProof}
              onReread={reread}
              totalRows={rows.length}
              selectedCriteriaRevision={itemRead?.criteriaRevision ?? null}
              pendingLabel={pendingById[selected.itemId] ?? ''}
              rollbackMessage={rollbackById[selected.itemId] ?? ''}
              onRecordSkip={recordSkip}
              onSetWho={setWho}
              onEditItem={editItem}
              onRefreshCounts={onRefreshCounts}
            />
          )}
        </div>
      )}
      <p className="text-caption text-muted">
        Arrow keys, j and k, Home, End and PageUp and PageDown move between rows. Enter on a row
        selects it. x toggles the focused row in the selection, s records a skip with its decision
        reference, A sets who, and E edits non-gate fields. The derived board column is primary;
        queue state is queue state, never a lifecycle status.
      </p>
    </div>
  )
}

const COLUMNS = [
  { key: 'item', label: 'Item', width: 'w-72 flex-none' },
  { key: 'column', label: 'Board column', width: 'w-56 flex-none' },
  { key: 'area', label: 'Tier 0 area' },
  { key: 'proof', label: 'Conformance and proof', width: 'w-56 flex-none' },
  { key: 'queue', label: 'Queue state', width: 'w-40 flex-none' },
  { key: 'who', label: 'Who' },
  { key: 'criteria', label: 'Criteria' },
  { key: 'tickets', label: 'Tickets' },
]

const QUEUE_STATE_LABELS = {
  waiting: 'Waiting',
  assigned: 'Assigned',
  'not-queued': 'Not queued',
} as const

const LIFECYCLE_ORDER: readonly Status[] = [
  'unassessed',
  'missing',
  'planned',
  'inport',
  'inreview',
  'ported',
  'verified',
  'skipped',
]

const LIFECYCLE_LABELS: Record<Status, string> = {
  unassessed: 'Unassessed',
  missing: 'Missing',
  planned: 'Planned',
  inport: 'In port',
  inreview: 'In review',
  ported: 'Ported',
  verified: 'Verified',
  skipped: 'Skipped',
}

const VIRTUAL_ROW_HEIGHT = 56

function columnLabel(column: BoardColumnId | null): string {
  return column === null ? 'No board column' : BOARD_COLUMN_LABELS[column]
}

interface DisplayRow {
  row: BoardCard
  depth: number
  /** Labelled navigation-only roll-up for a tree parent (ticket #16). */
  rollup: string | null
}

/**
 * The two views of one ordering (ticket #16): the list is the ordered rows
 * flat; the tree walks parents before children in that same order. A
 * parent's roll-up is computed from its children's derived statuses and is
 * labelled navigation-only: it is never the parent item's own status, it
 * never derives Done for any item, and it moves no board column.
 */
function buildDisplayRows(ordered: readonly BoardCard[], viewMode: 'list' | 'tree'): DisplayRow[] {
  if (viewMode === 'list') return ordered.map((row) => ({ row, depth: 0, rollup: null }))
  const byId = new Map(ordered.map((row) => [row.itemId, row]))
  const childrenOf = new Map<string, BoardCard[]>()
  const roots: BoardCard[] = []
  for (const row of ordered) {
    if (row.parentId !== null && byId.has(row.parentId)) {
      const siblings = childrenOf.get(row.parentId) ?? []
      siblings.push(row)
      childrenOf.set(row.parentId, siblings)
    } else {
      roots.push(row)
    }
  }
  const out: DisplayRow[] = []
  const walk = (row: BoardCard, depth: number, seen: ReadonlySet<string>): void => {
    if (seen.has(row.itemId)) return
    const children = childrenOf.get(row.itemId) ?? []
    let rollup: string | null = null
    if (children.length > 0) {
      const rolled = rollUpStatus(children.map((child) => child.status as Status))
      rollup =
        rolled === undefined
          ? null
          : `Roll-up (navigation only): ${LIFECYCLE_LABELS[rolled]} from ${children.length} children`
    }
    out.push({ row, depth, rollup })
    const nextSeen = new Set(seen)
    nextSeen.add(row.itemId)
    for (const child of children) walk(child, depth + 1, nextSeen)
  }
  for (const root of roots) walk(root, 0, new Set())
  return out
}

function tierSummary(row: BoardCard): string {
  if (!row.hasProof) return row.tiers.length === 0 ? 'No proof recorded' : 'No proof recorded'
  const parts = row.tiers.map((tier) => {
    const legacy = isLegacyExtractionGapOutcome(tier.outcome, tier.tier, row.exceptions)
    return `${tier.tier} ${tier.outcome}${legacy ? ' (legacy extraction gap)' : ''}`
  })
  return parts.length === 0 ? 'Proof recorded' : parts.join(', ')
}

interface ItemsVirtualGridProps {
  label: string
  displayRows: readonly DisplayRow[]
  columns: readonly TableColumn[]
  density: ScreenProps['density']
  scrollRef: RefObject<HTMLDivElement | null>
  moveRef: RefObject<((index: number) => void) | null>
  selectedId?: string | undefined
  checkedIds: ReadonlySet<string>
  pendingById: Readonly<Record<string, string>>
  rollbackById: Readonly<Record<string, string>>
  onSelect(id: string): void
  onToggleChecked(id: string): void
  onOpenProof(itemId: string): void
}

/**
 * The virtualised work-queue grid (ticket #16): TanStack windowing over the
 * one ordering, the same pattern as the Port map list. Only the visible
 * window is in the DOM. Rows keep the dense-grid keyboard model (arrows,
 * j/k, Home, End, PageUp/PageDown, Enter) and add `x` (toggle in the
 * id-held selection) and the `s`/`A`/`E` focuses for skip, who, and edit.
 */
function ItemsVirtualGrid(props: ItemsVirtualGridProps) {
  const { displayRows, scrollRef, moveRef, density } = props
  const virtualizer = useVirtualizer({
    count: displayRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => VIRTUAL_ROW_HEIGHT,
    overscan: 8,
    initialRect: { width: 1200, height: 600 },
  })
  // biome-ignore lint/correctness/useExhaustiveDependencies: the row height follows the fixed estimate; density kept for parity with the Port map list.
  useEffect(() => {
    virtualizer.measure()
  }, [density, virtualizer])

  const focusIndex = useCallback(
    (index: number): void => {
      const entry = displayRows[index]
      if (entry === undefined) return
      props.onSelect(entry.row.itemId)
      virtualizer.scrollToIndex(index, { align: 'auto' })
      requestAnimationFrame(() => {
        document.querySelector<HTMLElement>(`[data-grid-row="${entry.row.itemId}"]`)?.focus()
      })
    },
    [displayRows, props, virtualizer],
  )

  useEffect(() => {
    moveRef.current = focusIndex
    return () => {
      moveRef.current = null
    }
  }, [focusIndex, moveRef])

  const onRowKeyDown = (event: ReactKeyboardEvent<HTMLElement>, index: number): void => {
    const entry = displayRows[index]
    if (entry === undefined) return
    const key = event.key
    if (key === 'ArrowDown' || key === 'j') {
      event.preventDefault()
      focusIndex(Math.min(displayRows.length - 1, index + 1))
    } else if (key === 'ArrowUp' || key === 'k') {
      event.preventDefault()
      focusIndex(Math.max(0, index - 1))
    } else if (key === 'Home') {
      event.preventDefault()
      focusIndex(0)
    } else if (key === 'End') {
      event.preventDefault()
      focusIndex(displayRows.length - 1)
    } else if (key === 'PageDown') {
      event.preventDefault()
      focusIndex(Math.min(displayRows.length - 1, index + 10))
    } else if (key === 'PageUp') {
      event.preventDefault()
      focusIndex(Math.max(0, index - 10))
    } else if (key === 'Enter' || key === ' ') {
      event.preventDefault()
      props.onSelect(entry.row.itemId)
    } else if (key === 'x') {
      event.preventDefault()
      props.onToggleChecked(entry.row.itemId)
    } else if (key === 's') {
      event.preventDefault()
      document.querySelector<HTMLElement>('[aria-label="Skip decision reference"]')?.focus()
    } else if (key === 'A') {
      event.preventDefault()
      document.querySelector<HTMLElement>('[aria-label="Who works this item"]')?.focus()
    } else if (key === 'E') {
      event.preventDefault()
      document.querySelector<HTMLElement>('[aria-label="Edit title"]')?.focus()
    }
  }

  const tabStopId =
    props.selectedId !== undefined &&
    displayRows.some((entry) => entry.row.itemId === props.selectedId)
      ? props.selectedId
      : (displayRows[0]?.row.itemId ?? '')

  return (
    // biome-ignore lint/a11y/useSemanticElements: a row-mode grid, not a document table; rows carry selection and focus the table element cannot express here.
    <div
      role="grid"
      aria-label={props.label}
      aria-rowcount={displayRows.length}
      aria-colcount={props.columns.length}
    >
      <div ref={scrollRef} className="max-h-[560px] overflow-auto">
        <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((virtualItem) => {
            const entry = displayRows[virtualItem.index]
            if (entry === undefined) return null
            const { row } = entry
            const selected = row.itemId === props.selectedId
            const checked = props.checkedIds.has(row.itemId)
            const pending = pendingByIdText(props.pendingById, row.itemId)
            const rollback = props.rollbackById[row.itemId] ?? ''
            const cells = rowCells(row, entry, checked, pending !== '', rollback, props.onOpenProof)
            return (
              // biome-ignore lint/a11y/useSemanticElements: a row-mode grid row; the focusable, selectable row has no native table equivalent.
              <div
                key={row.itemId}
                role="row"
                data-grid-row={row.itemId}
                aria-selected={selected}
                aria-label={rowAriaLabel(row, entry)}
                tabIndex={row.itemId === tabStopId ? 0 : -1}
                onClick={() => props.onSelect(row.itemId)}
                onKeyDown={(event) => onRowKeyDown(event, virtualItem.index)}
                className={`absolute left-0 top-0 flex w-full items-center gap-3 border-b border-rule px-[var(--cell-x)] text-body-sm text-text-2 focus-visible:outline-2 focus-visible:outline-offset-[-2px] ${
                  selected ? 'bg-surface-3 text-text' : 'hover:bg-surface-2'
                }`}
                style={{
                  height: virtualItem.size,
                  transform: `translateY(${virtualItem.start}px)`,
                }}
              >
                {cells.map((cell, cellIndex) => {
                  const column = props.columns[cellIndex]
                  return (
                    // biome-ignore lint/a11y/useSemanticElements: a cell of the row-mode grid above; its row owns focus and selection.
                    // biome-ignore lint/a11y/useFocusableInteractive: row-mode grid; focus rests on the row, never on a cell.
                    <span
                      key={column?.key ?? cellIndex}
                      role="gridcell"
                      aria-colindex={cellIndex + 1}
                      className={`min-w-0 overflow-hidden ${
                        column?.grow === true ? 'flex-1' : (column?.width ?? 'w-24')
                      }`}
                    >
                      {cell}
                    </span>
                  )
                })}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

function pendingByIdText(pendingById: Readonly<Record<string, string>>, itemId: string): string {
  return pendingById[itemId] ?? ''
}

function rowAriaLabel(row: BoardCard, entry: DisplayRow): string {
  const parts = [
    `${row.itemId}: ${row.title}`,
    `board column ${columnLabel(row.column)}`,
    `queue state ${QUEUE_STATE_LABELS[row.queueState]}`,
    `who ${row.who ?? 'not set'}`,
    tierSummary(row),
  ]
  if (row.unitKey != null) parts.push(`migration unit ${row.unitKey}`)
  if (entry.rollup !== null) parts.push(entry.rollup)
  if (row.legacyOverride !== null)
    parts.push(
      `legacy stored override ${row.legacyOverride.status} by ${row.legacyOverride.by} (display only)`,
    )
  return parts.join(', ')
}

function rowCells(
  row: BoardCard,
  entry: DisplayRow,
  checked: boolean,
  pending: boolean,
  rollback: string,
  onOpenProof: (itemId: string) => void,
) {
  const blockers = row.blockers.length === 0 ? '' : ` Blockers: ${row.blockers.join('; ')}.`
  const columnTitle = `${row.column === null ? 'Skipped items carry no board column.' : row.columnReason}${blockers}`
  return [
    <span key="item" className="flex min-w-0 flex-col gap-0.5">
      <span className="flex min-w-0 items-baseline gap-2">
        {checked ? (
          <span role="img" aria-label="Selected" className="flex-none text-accent">
            <Icon name="check" />
          </span>
        ) : null}
        {pending ? (
          <span
            role="img"
            aria-label="Save pending"
            title="Save pending"
            data-testid="pending-dot"
            className="inline-block h-1.5 w-1.5 flex-none rounded-full bg-text-2 motion-safe:animate-pulse"
          />
        ) : null}
        <span className="font-mono text-caption text-muted">{row.itemId}</span>
        {row.unitKey == null ? null : (
          <span className="flex-none" title={row.unitKey}>
            <Chip>{row.unitKey}</Chip>
          </span>
        )}
        <span
          className="truncate text-text"
          title={row.title}
          style={{ paddingLeft: entry.depth * 16 }}
        >
          {row.title}
        </span>
        <Button
          variant="link"
          aria-label={`Open proof detail for ${row.itemId}`}
          onClick={(event) => {
            event.stopPropagation()
            onOpenProof(row.itemId)
          }}
        >
          Proof detail
        </Button>
      </span>
      {rollback === '' ? null : (
        <span className="truncate text-caption text-bad" title={rollback}>
          {rollback}
        </span>
      )}
    </span>,
    <span key="column" className="flex min-w-0 flex-col" title={columnTitle}>
      <span className="truncate text-text">
        {row.column === null
          ? 'No board column (skipped item)'
          : `Board column: ${BOARD_COLUMN_LABELS[row.column]}`}
      </span>
      <span className="flex min-w-0 items-center gap-1 truncate text-caption text-muted">
        <span className="truncate">{row.columnReason}</span>
        {row.status === 'skipped' ? (
          <span className="flex flex-none items-center gap-1">
            {'Lifecycle status (secondary): '}
            <StatusTag status="skipped" />
          </span>
        ) : null}
        {entry.rollup === null ? null : <span className="flex-none">{entry.rollup}</span>}
        {row.legacyOverride === null ? null : (
          <span className="flex-none" title={row.legacyOverride.reason}>
            Legacy override (display only): {row.legacyOverride.status}
          </span>
        )}
      </span>
    </span>,
    <span key="area" className="truncate" title={row.area}>
      {row.area}
    </span>,
    <span key="proof" className="flex min-w-0 flex-col" title={tierSummary(row)}>
      <span className="truncate text-text">
        {row.hasProof
          ? `Proof recorded, ${row.exceptionCount} exception${row.exceptionCount === 1 ? '' : 's'} (${row.unapprovedExceptionCount} unapproved)`
          : 'No proof recorded'}
      </span>
      <span className="truncate text-caption text-muted">{tierSummary(row)}</span>
      {row.absorption === null || row.absorption === undefined ? null : (
        <span className="truncate text-caption text-muted">
          Absorbed by {row.absorption.absorbingItemId}: {row.absorption.coveredCount} covered,{' '}
          {row.absorption.unresolvedCount} unresolved
        </span>
      )}
    </span>,
    <span key="queue" className="truncate" title={row.assignee ?? undefined}>
      Queue state: {row.validationOnly === true ? 'Validation-only simulation, ' : ''}
      {QUEUE_STATE_LABELS[row.queueState]}
      {row.assignee === null ? '' : ` (holder ${row.assignee})`}
    </span>,
    <span key="who" className="truncate">
      {row.who === null ? 'Not set' : row.who === 'owner' ? 'Owner' : 'Agent'}
    </span>,
    <span
      key="criteria"
      className="truncate"
      title={
        row.criteriaRevision === null
          ? 'No criteria recorded'
          : `Criteria revision ${row.criteriaRevision}`
      }
    >
      {row.criteriaRevision === null
        ? 'No criteria'
        : `Revision ${row.criteriaRevision}, advisor ${row.advisorPendingCount} pending, ${row.advisorConvertedCount} converted, ${row.advisorWaivedCount} waived`}
    </span>,
    <span
      key="tickets"
      className="truncate"
      title={row.tickets.map((ticket) => `#${ticket.number}`).join(', ')}
    >
      {row.tickets.length === 0
        ? 'None'
        : row.tickets.map((ticket) => `#${ticket.number}`).join(', ')}
    </span>,
  ]
}

function NoResultsText({
  search,
  area,
  onClear,
}: {
  search: string
  area: string
  onClear(): void
}) {
  const filters = [
    search.trim() === '' ? null : `search "${search.trim()}"`,
    area === 'all' ? null : `area ${area}`,
  ]
    .filter((part) => part !== null)
    .join(' and ')
  return (
    <div className="grid min-h-[min(40vh,320px)] content-center justify-items-center gap-2 rounded-card border border-dashed border-rule-strong p-8 text-center">
      <h2 className="text-title font-semibold text-text">No items match these filters</h2>
      <p className="max-w-[52ch] text-body-sm text-muted">
        Nothing matches {filters || 'the current filters'}. Items exist without these filters; clear
        them to see every item again.
      </p>
      <div className="mt-1 flex flex-wrap justify-center gap-2">
        <Button onClick={onClear}>Clear filters</Button>
      </div>
    </div>
  )
}

interface Refusal {
  code: string
  message: string
  why?: string | undefined
  fix?: string | undefined
  preserved?: string | undefined
}

function refusalOf(cause: unknown): Refusal {
  if (cause instanceof ApiErrorClass) {
    return {
      code: cause.code,
      message: cause.message,
      why: cause.why,
      fix: cause.fix,
      preserved: cause.preserved,
    }
  }
  return {
    code: 'LOCAL_VALIDATION',
    message: 'The queue action did not run. Check the fields, then retry.',
  }
}

function RefusalPanel({ refusal, itemRead }: { refusal: Refusal; itemRead: ItemReadView | null }) {
  const blockerKinds =
    refusal.code === 'ATLAS_QUEUE_NOT_READY' &&
    itemRead !== null &&
    itemRead.queue.blockers.length > 0
      ? itemRead.queue.blockers.map(
          (blocker) =>
            `${blocker.kind === 'criteria-gate' ? 'criteria gate' : 'dependency'}: ${blocker.message}`,
        )
      : refusal.code === 'ATLAS_CRITERIA_GATE_BLOCKED' &&
          itemRead !== null &&
          itemRead.gate.blockers.length > 0
        ? itemRead.gate.blockers.map((blocker) => `criteria gate: ${blocker}`)
        : []
  return (
    <section
      aria-label="Queue request refused"
      className="flex flex-col gap-1 rounded-card border border-bad px-3 py-2"
    >
      <h3 className="text-body-sm font-semibold text-text">Refused: {refusal.message}</h3>
      {refusal.why === undefined ? null : (
        <p className="text-body-sm break-words text-text-2">Why: {refusal.why}</p>
      )}
      {blockerKinds.map((line) => (
        <p key={line} className="text-body-sm break-words text-text-2">
          Blocker: {line}
        </p>
      ))}
      {refusal.fix === undefined ? null : (
        <p className="text-body-sm break-words text-muted">What to do: {refusal.fix}</p>
      )}
      {refusal.preserved === undefined ? null : (
        <p className="text-body-sm break-words text-muted">Preserved: {refusal.preserved}</p>
      )}
      <p className="font-mono text-caption text-text">{refusal.code}</p>
    </section>
  )
}

interface PreviewState {
  itemId: string
  criteriaRevision: number | null
  handOff: QueueHandOff
}

/**
 * The runners that can run a porting execution in a confined worktree
 * (ticket 166 confined opencode): every other known runner (hermes, pi)
 * is refused porting by name before anything is created.
 */
const PORTING_RUNNERS = ['opencode', 'claude', 'codex']

function ItemSidePanel({
  api,
  preferredRunner,
  row,
  itemRead,
  itemReadError,
  onOpenProof,
  onReread,
  totalRows,
  selectedCriteriaRevision,
  pendingLabel,
  rollbackMessage,
  onRecordSkip,
  onSetWho,
  onEditItem,
  onRefreshCounts,
}: {
  api: ScreenProps['api']
  /** The workspace preferred runner from settings, when the status read carried it. */
  preferredRunner?: string | undefined
  row: BoardCard
  itemRead: ItemReadView | null
  itemReadError: string | null
  onOpenProof(itemId: string): void
  onReread(): Promise<void>
  totalRows: number
  selectedCriteriaRevision: number | null
  pendingLabel: string
  rollbackMessage: string
  onRecordSkip(itemId: string, decisionRef: string): Promise<boolean>
  onSetWho(itemId: string, who: 'owner' | 'agent'): Promise<boolean>
  onEditItem(
    itemId: string,
    fields: { title?: string; area?: string; who?: 'owner' | 'agent' },
  ): Promise<boolean>
  onRefreshCounts?: (() => Promise<void> | void) | undefined
}) {
  const [agentId, setAgentId] = useState('')
  const [targetPath, setTargetPath] = useState('')
  const [limitText, setLimitText] = useState('')
  const [fieldErrors, setFieldErrors] = useState<{
    agentId?: string | undefined
    limit?: string | undefined
  }>({})
  const [refusal, setRefusal] = useState<Refusal | null>(null)
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [previewStale, setPreviewStale] = useState(false)
  const [pending, setPending] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const itemId = row.itemId
  const panelRef = useRef(itemId)
  // A preview belongs to the item it was taken for; selecting another item
  // drops it silently (its inputs stay, only the sheet goes).
  useEffect(() => {
    if (panelRef.current !== itemId) {
      panelRef.current = itemId
      setPreview(null)
      setPreviewStale(false)
      setNotice(null)
    }
  }, [itemId])

  // Client-side stale marking only: when a re-read shows a different
  // criteria revision than the preview was taken at, the previewed sheet
  // is stale in this form. Assign carries no sheet revision and the
  // server has no stale-sheet refusal, so none is claimed here.
  useEffect(() => {
    if (preview !== null && preview.itemId === itemId && selectedCriteriaRevision !== null) {
      if (preview.criteriaRevision !== selectedCriteriaRevision) setPreviewStale(true)
    }
  }, [itemId, preview, selectedCriteriaRevision])

  const parseLimit = (): number | undefined | 'invalid' => {
    const text = limitText.trim()
    if (text === '') return undefined
    if (!/^\d+$/.test(text)) return 'invalid'
    const value = Number(text)
    return value > 0 ? value : 'invalid'
  }

  const formInput = (): {
    agentId: string
    targetPath?: string
    concurrencyLimit?: number
  } | null => {
    const agentError =
      agentId.trim() === ''
        ? 'Agent id is required: name the agent that will receive the job sheet.'
        : undefined
    const limit = parseLimit()
    const limitError =
      limit === 'invalid'
        ? 'Concurrency limit must be a positive whole number, for example 2.'
        : undefined
    setFieldErrors({
      ...(agentError === undefined ? {} : { agentId: agentError }),
      ...(limitError === undefined ? {} : { limit: limitError }),
    })
    if (agentError !== undefined || limitError !== undefined || limit === 'invalid') {
      setRefusal(null)
      return null
    }
    return {
      agentId: agentId.trim(),
      ...(targetPath.trim() === '' ? {} : { targetPath: targetPath.trim() }),
      ...(limit === undefined ? {} : { concurrencyLimit: limit }),
    }
  }

  const run = async (key: string, action: () => Promise<void>): Promise<void> => {
    setPending(key)
    setNotice(null)
    try {
      await action()
    } catch (cause) {
      setRefusal(refusalOf(cause))
    } finally {
      setPending(null)
    }
  }

  const afterWrite = async (message: string): Promise<void> => {
    setRefusal(null)
    setPreview(null)
    setPreviewStale(false)
    setNotice(message)
    await onReread()
    try {
      await onRefreshCounts?.()
    } catch {
      // The rail keeps its last counts; the write notice stays on screen.
    }
  }

  const onPreview = (): void => {
    const input = formInput()
    if (input === null) return
    void run('preview', async () => {
      const handOff = await api.previewQueueHandOff(itemId, input)
      setPreview({ itemId, criteriaRevision: selectedCriteriaRevision, handOff })
      setPreviewStale(false)
      setRefusal(null)
      setNotice(`Previewed the hand-off for ${itemId}. Nothing was written.`)
    })
  }

  const onAssign = (): void => {
    const input = formInput()
    if (input === null) return
    if (preview !== null && preview.itemId === itemId && previewStale) {
      setRefusal({
        code: 'CLIENT_PREVIEW_STALE',
        message: `The preview is stale for ${itemId}: criteria changed after the preview.`,
        why: 'the preview was taken at an earlier criteria revision than the one now on the item',
        fix: 'Take a fresh preview with Preview hand-off, then assign again',
        preserved: 'the typed queue form input is preserved and nothing was assigned',
      })
      return
    }
    void run('assign', async () => {
      await api.assignQueuedItem(itemId, input)
      await afterWrite(`Assigned ${itemId} to ${input.agentId}.`)
    })
  }

  const queuePosition = itemRead?.queue.position ?? row.position
  const dependencyLines =
    itemRead === null || itemRead.queue.blockers.length === 0
      ? ['No dependency blockers: every dependency is done or absent.']
      : itemRead.queue.blockers.map(
          (blocker) =>
            `${blocker.kind === 'criteria-gate' ? 'criteria gate' : 'dependency'}: ${blocker.message}`,
        )

  return (
    <aside
      className="flex w-full flex-none flex-col gap-3 min-[1400px]:w-80"
      aria-label={`Selected item ${itemId}`}
    >
      <section
        aria-label={`Evidence for ${itemId}`}
        className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3"
      >
        <h2 className="text-body font-semibold text-text">Evidence and tiers</h2>
        {row.sourceNodeIds.length === 0 && row.evidence.length === 0 ? (
          <p className="text-body-sm text-muted">
            No mining evidence is recorded for {itemId} yet.
          </p>
        ) : (
          <>
            {row.unitKey == null ? null : (
              <p className="text-body-sm break-words text-text-2">
                <span className="font-semibold">Migration unit:</span>{' '}
                <span className="font-mono text-caption">{row.unitKey}</span>
              </p>
            )}
            {row.sourceNodeIds.length === 0 ? null : (
              <p className="text-body-sm break-words text-text-2">
                <span className="font-semibold">Source nodes:</span> {row.sourceNodeIds.join(', ')}
              </p>
            )}
            {row.tierPointers.map((pointer) => (
              <p
                key={`${pointer.tier}:${pointer.pointer}`}
                className="text-body-sm break-words text-text-2"
              >
                <span className="font-mono text-caption text-muted">{pointer.tier}</span>{' '}
                {pointer.pointer}
                {pointer.sourceNodeId === undefined ? '' : ` (${pointer.sourceNodeId})`}
              </p>
            ))}
            {row.evidence.map((pointer) => (
              <p key={pointer} className="text-body-sm break-words text-text-2">
                {pointer}
              </p>
            ))}
          </>
        )}
        {row.tiers.length === 0 ? null : (
          <ul className="flex list-none flex-col gap-1 p-0">
            {row.tiers.map((tier) => {
              const legacy = isLegacyExtractionGapOutcome(tier.outcome, tier.tier, row.exceptions)
              return (
                <li key={tier.tier} className="text-body-sm break-words text-text-2">
                  <span className="font-mono text-caption text-muted">{tier.tier}</span>{' '}
                  {tier.outcome}: {tier.sourcePointer}
                  {tier.targetPointer === undefined ? '' : ` -> ${tier.targetPointer}`}
                  {tier.rationale === undefined ? null : ` (rationale: ${tier.rationale})`}
                  {legacy
                    ? ' Legacy outcome: stored excepted for an extraction gap, not reclassified.'
                    : null}
                </li>
              )
            })}
          </ul>
        )}
        {row.behaviourChecks.length === 0 ? null : (
          <ul className="flex list-none flex-col gap-1 p-0">
            {row.behaviourChecks.map((check) => (
              <li
                key={`${check.kind}:${check.name}`}
                className="text-body-sm break-words text-text-2"
              >
                Check {check.name} ({check.kind}): {check.result}, evidence {check.evidence}
              </li>
            ))}
          </ul>
        )}
        {row.exceptions.length === 0 ? null : (
          <p className="text-body-sm text-text-2">
            {row.exceptionCount} exception{row.exceptionCount === 1 ? '' : 's'} recorded (
            {row.unapprovedExceptionCount} unapproved).
            {row.exceptions.some(isLegacyExtractionGapException)
              ? ' Legacy extraction-gap exception records are labelled as legacy, not reclassified, and do not pass as approved exceptions.'
              : null}
          </p>
        )}
      </section>
      <section
        aria-label={`Criteria summary for ${itemId} (read-only)`}
        className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3"
      >
        <h2 className="text-body font-semibold text-text">Criteria summary (read-only)</h2>
        <p className="text-body-sm text-muted">
          {itemId}: {row.title}. This panel writes nothing: criteria are edited only in the proof
          detail criteria section.
        </p>
        {itemReadError !== null ? (
          <p className="text-body-sm break-words text-bad">Summary did not load: {itemReadError}</p>
        ) : itemRead === null ? (
          <p className="text-body-sm text-muted">Loading criteria summary...</p>
        ) : itemRead.criteria === null ? (
          <p className="text-body-sm text-text-2">
            No criteria are recorded for {itemId} yet, so the criteria gate does not pass
            {itemRead.gate.blockers.length === 0 ? '.' : `: ${itemRead.gate.blockers.join('; ')}.`}
          </p>
        ) : (
          <>
            <p className="text-body-sm text-text-2">
              Criteria revision {itemRead.criteria.revision}
              {itemRead.gate.passes
                ? ': the criteria gate passes.'
                : ': the criteria gate does not pass.'}
            </p>
            {itemRead.gate.blockers.length === 0 ? null : (
              <ul className="flex list-none flex-col gap-1 p-0">
                {itemRead.gate.blockers.map((blocker) => (
                  <li key={blocker} className="text-body-sm break-words text-bad">
                    {blocker}
                  </li>
                ))}
              </ul>
            )}
            <ul className="flex list-none flex-col gap-1 p-0">
              {itemRead.criteria.entries.map((entry) => (
                <li key={entry.id} className="text-body-sm break-words text-text-2">
                  <span className="font-mono text-caption text-muted">{entry.id}</span> {entry.tier}
                  : {entry.currentBehaviour} -&gt; {entry.expectedBehaviour}
                </li>
              ))}
            </ul>
            <p className="text-caption text-muted">
              {itemRead.criteria.approval === undefined
                ? 'Not approved yet.'
                : `Approved by ${itemRead.criteria.approval.by} at ${itemRead.criteria.approval.at} for revision ${itemRead.criteria.approval.revision}.`}
              {` ${itemRead.gate.pendingNotes.length} advisor note(s) still pending disposition.`}
            </p>
          </>
        )}
        <div className="flex flex-wrap gap-1.5">
          <Button
            aria-label={`Open proof detail criteria section for ${itemId}`}
            onClick={() => onOpenProof(itemId)}
          >
            <Icon name="shield" />
            Open proof detail criteria section
          </Button>
        </div>
      </section>

      <WorkQueueActions
        key={itemId}
        row={row}
        pendingLabel={pendingLabel}
        rollbackMessage={rollbackMessage}
        onRecordSkip={onRecordSkip}
        onSetWho={onSetWho}
        onEditItem={onEditItem}
      />

      <section
        aria-label={`Queue forms for ${itemId}`}
        className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3"
      >
        <h2 className="text-body font-semibold text-text">Queue forms</h2>
        <p className="text-body-sm text-muted">
          Queue state: {row.validationOnly === true ? 'Validation-only simulation, ' : ''}
          {QUEUE_STATE_LABELS[row.queueState]}
          {row.assignee === null ? '' : `, assigned to ${row.assignee}`}. Preview writes nothing and
          shows exactly what a helper would receive.
        </p>
        <p className="text-body-sm text-text-2">
          Before you assign: assigning only records who holds the job sheet. Porting runs from the
          command line with{' '}
          <span className="font-mono text-caption">atlas run port --item {itemId}</span>, and only
          the opencode, claude and codex runners can run it, because only they can be confined to
          the porting worktree. hermes and pi refuse porting by name before anything is created.
          {preferredRunner === undefined
            ? ''
            : PORTING_RUNNERS.includes(preferredRunner)
              ? ` This workspace preferred runner is ${preferredRunner}, which can port: pass --runner ${preferredRunner} or rely on the preference, then prove with atlas run prove --item ${itemId} and promote with atlas run promote --item ${itemId}.`
              : ` This workspace preferred runner is ${preferredRunner}, which cannot port, so a plain atlas run port would be refused after the assignment paperwork. Pass --runner opencode, --runner claude or --runner codex to port, then prove with atlas run prove --item ${itemId} and promote with atlas run promote --item ${itemId}.`}
        </p>
        {row.queueState === 'not-queued' ? (
          <div className="flex flex-wrap gap-1.5">
            <Button
              onClick={() =>
                void run('enqueue', async () => {
                  await api.enqueueItem(itemId)
                  await afterWrite(`Enqueued ${itemId} with a fresh job sheet.`)
                })
              }
              pending={pending === 'enqueue'}
            >
              Enqueue {itemId}
            </Button>
          </div>
        ) : null}
        <span className="text-caption text-muted">Agent id (required)</span>
        <TextInput
          label="Agent id"
          value={agentId}
          onChange={(value) => {
            setAgentId(value)
            setFieldErrors((current) => ({ ...current, agentId: undefined }))
          }}
          invalid={fieldErrors.agentId !== undefined}
          {...(fieldErrors.agentId === undefined ? {} : { error: fieldErrors.agentId })}
        />
        <span className="text-caption text-muted">Target path (optional)</span>
        <TextInput label="Target path (optional)" value={targetPath} onChange={setTargetPath} />
        <p className="text-caption text-muted">
          Leave blank to use the configured target repository. A path given here must not resolve
          inside the source repository, and for porting it must be the target git worktree root
          itself, never a folder inside it.
        </p>
        <span className="text-caption text-muted">Concurrency limit (optional)</span>
        <TextInput
          label="Concurrency limit (optional)"
          value={limitText}
          onChange={(value) => {
            setLimitText(value)
            setFieldErrors((current) => ({ ...current, limit: undefined }))
          }}
          invalid={fieldErrors.limit !== undefined}
          {...(fieldErrors.limit === undefined ? {} : { error: fieldErrors.limit })}
        />
        <div className="flex flex-wrap gap-1.5">
          <Button onClick={onPreview} pending={pending === 'preview'}>
            Preview hand-off
          </Button>
          <Button variant="primary" onClick={onAssign} pending={pending === 'assign'}>
            Assign {itemId}
          </Button>
          {row.queueState === 'assigned' ? (
            <Button
              onClick={() =>
                void run('release', async () => {
                  await api.releaseQueuedItem(itemId)
                  await afterWrite(`Released ${itemId} back to the queue.`)
                })
              }
              pending={pending === 'release'}
            >
              Release {itemId}
            </Button>
          ) : null}
        </div>
        {notice === null ? null : (
          <p aria-live="polite" className="text-body-sm text-text-2">
            {notice}
          </p>
        )}
        {preview !== null && preview.itemId === itemId ? (
          <section
            aria-label={`Previewed hand-off for ${itemId}`}
            className="flex flex-col gap-1 rounded-control border border-rule-strong bg-surface-2 px-3 py-2"
          >
            <h3 className="text-body-sm font-semibold text-text">
              Previewed hand-off (writes nothing)
            </h3>
            {previewStale ? (
              <p className="text-body-sm font-semibold text-bad">
                This previewed sheet is stale: criteria changed after the preview. Take a fresh
                preview before assigning.
              </p>
            ) : null}
            <p className="text-body-sm break-words text-text-2">
              Agent {preview.handOff.agentId} receives job sheet revision{' '}
              {preview.handOff.jobSheet.revision} for {preview.handOff.jobSheet.title} at{' '}
              {preview.handOff.targetPath} (source {preview.handOff.sourcePath},{' '}
              {preview.handOff.sourceAccess}).
            </p>
            <p className="text-body-sm text-text-2">
              Queue position {queuePosition + 1} of {totalRows} in shared queue order.
            </p>
            <p className="text-body-sm text-muted">Dependency order:</p>
            <ul className="flex list-none flex-col gap-1 p-0">
              {dependencyLines.map((line) => (
                <li key={line} className="text-body-sm break-words text-text-2">
                  {line}
                </li>
              ))}
            </ul>
            <p className="text-caption text-muted">Job sheet contents:</p>
            <ul className="flex list-none flex-col gap-1 p-0">
              {preview.handOff.jobSheet.behaviourToPreserve.map((behaviour) => (
                <li key={behaviour.criterionId} className="text-body-sm break-words text-text-2">
                  <span className="font-mono text-caption text-muted">{behaviour.criterionId}</span>{' '}
                  {behaviour.tier}: {behaviour.currentBehaviour} -&gt; {behaviour.expectedBehaviour}
                </li>
              ))}
            </ul>
            {preview.handOff.jobSheet.doneMeaning.length === 0 ? null : (
              <p className="text-body-sm break-words text-text-2">
                Done means: {preview.handOff.jobSheet.doneMeaning.join('; ')}.
              </p>
            )}
          </section>
        ) : null}
        {refusal === null ? null : <RefusalPanel refusal={refusal} itemRead={itemRead} />}
      </section>
    </aside>
  )
}

/**
 * The work-queue actions (ticket #16): `s` skip with a required decision
 * reference, `A` who (with the honest repository-label offer), and `E` edit
 * of non-gate fields only. Writes are optimistic through the parent: the
 * row shows a pending dot while saving and the rollback message when the
 * write fails. No action here sets a status override, and no field here
 * touches proof or criteria (gate fields keep their sole writers).
 */
function WorkQueueActions({
  row,
  pendingLabel,
  rollbackMessage,
  onRecordSkip,
  onSetWho,
  onEditItem,
}: {
  row: BoardCard
  pendingLabel: string
  rollbackMessage: string
  onRecordSkip(itemId: string, decisionRef: string): Promise<boolean>
  onSetWho(itemId: string, who: 'owner' | 'agent'): Promise<boolean>
  onEditItem(
    itemId: string,
    fields: { title?: string; area?: string; who?: 'owner' | 'agent' },
  ): Promise<boolean>
  onRefreshCounts?: (() => Promise<void> | void) | undefined
}) {
  const itemId = row.itemId
  const [decisionRef, setDecisionRef] = useState('')
  const [decisionError, setDecisionError] = useState<string | undefined>(undefined)
  const [whoValue, setWhoValue] = useState<'owner' | 'agent'>(row.who ?? 'agent')
  const [editTitle, setEditTitle] = useState(row.title)
  const [editArea, setEditArea] = useState(row.area)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setDecisionRef('')
    setDecisionError(undefined)
    setWhoValue(row.who ?? 'agent')
    setEditTitle(row.title)
    setEditArea(row.area)
  }, [row.area, row.title, row.who])

  const runSkip = async (): Promise<void> => {
    if (decisionRef.trim() === '') {
      setDecisionError(
        'A decision reference is required: name the decision this skip rests on, then retry.',
      )
      return
    }
    setDecisionError(undefined)
    setBusy(true)
    try {
      await onRecordSkip(itemId, decisionRef.trim())
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      aria-label={`Work queue actions for ${itemId}`}
      className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3"
    >
      <h2 className="text-body font-semibold text-text">Work queue actions</h2>
      {pendingLabel === '' ? null : (
        <p className="flex items-center gap-2 text-body-sm text-text-2">
          <span
            role="img"
            aria-label="Save pending"
            data-testid="pending-dot"
            className="inline-block h-1.5 w-1.5 flex-none rounded-full bg-text-2 motion-safe:animate-pulse"
          />
          Saving {pendingLabel} for {itemId}...
        </p>
      )}
      {rollbackMessage === '' ? null : (
        <p className="text-body-sm break-words text-bad">{rollbackMessage}</p>
      )}
      {row.legacyOverride === null ? null : (
        <p className="text-body-sm text-text-2">
          Legacy stored override (display only): {row.legacyOverride.status} by{' '}
          {row.legacyOverride.by}: {row.legacyOverride.reason}. It derives no status and moves no
          board column.
        </p>
      )}
      <p className="text-body-sm text-muted">
        Who: {row.who === null ? 'not set' : row.who}. Parent:{' '}
        {row.parentId === null ? 'none' : row.parentId}. Decisions:{' '}
        {row.decisionRefs.length === 0 ? 'none' : row.decisionRefs.join(', ')}.
      </p>
      <span className="text-caption text-muted">Skip decision reference (required)</span>
      <TextInput
        label="Skip decision reference"
        value={decisionRef}
        onChange={(value) => {
          setDecisionRef(value)
          setDecisionError(undefined)
        }}
        invalid={decisionError !== undefined}
        {...(decisionError === undefined ? {} : { error: decisionError })}
      />
      <div className="flex flex-wrap gap-1.5">
        <Button onClick={() => void runSkip()} pending={busy}>
          Record skip for {itemId}
        </Button>
      </div>
      <Select
        label="Who works this item"
        value={whoValue}
        options={[
          { value: 'owner', label: 'Owner' },
          { value: 'agent', label: 'Agent' },
        ]}
        onChange={(value) => setWhoValue(value === 'owner' ? 'owner' : 'agent')}
      />
      <div className="flex flex-wrap gap-1.5">
        <Button
          pending={busy}
          onClick={() =>
            void (async () => {
              setBusy(true)
              try {
                await onSetWho(itemId, whoValue)
              } finally {
                setBusy(false)
              }
            })()
          }
        >
          Set who for {itemId}
        </Button>
      </div>
      <TextInput label="Edit title" value={editTitle} onChange={setEditTitle} />
      <TextInput label="Edit area" value={editArea} onChange={setEditArea} />
      <div className="flex flex-wrap gap-1.5">
        <Button
          variant="primary"
          pending={busy}
          onClick={() =>
            void (async () => {
              setBusy(true)
              try {
                await onEditItem(itemId, {
                  title: editTitle.trim(),
                  area: editArea.trim(),
                })
              } finally {
                setBusy(false)
              }
            })()
          }
        >
          Save non-gate edits for {itemId}
        </Button>
      </div>
      <p className="text-caption text-muted">
        Repository label apply is not available in this build: after setting who, apply{' '}
        {whoValue === 'owner' ? 'ready-for-human' : 'ready-for-agent'} on the linked ticket in
        GitHub.
      </p>
    </section>
  )
}
