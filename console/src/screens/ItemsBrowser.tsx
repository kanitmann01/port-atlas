import { useCallback, useEffect, useRef, useState } from 'react'
import type { Parity } from '../../../src/shared/contracts.ts'
import { ApiError as ApiErrorClass } from '../api/client.ts'
import type { BoardCard, BoardColumnId, ItemReadView, QueueHandOff } from '../api/types.ts'
import { BOARD_COLUMN_LABELS } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { GridBody } from '../kit/GridBody.tsx'
import { Icon } from '../kit/Icon.tsx'
import { ParityBadge } from '../kit/ParityBadge.tsx'
import { Select } from '../kit/Select.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { StatusTag } from '../kit/StatusTag.tsx'
import { TableHeader } from '../kit/TableHeader.tsx'
import { TextInput } from '../kit/TextInput.tsx'
import type { ScreenProps } from '../shell/screen-props.ts'
import { FirstRunScreen } from './FirstRunScreen.tsx'
import { noPortItemsSentence } from './no-items-empty.ts'

/**
 * The items work queue (ticket #98): one dense table over the shared work
 * view (GET /api/items, the same builder and queue order the Board reads),
 * a read-only criteria summary beside it, and the queue forms over the
 * queue resource. The derived board column and its blockers are primary;
 * queue state is labelled as queue state and never as a lifecycle status;
 * the lifecycle status appears only as a labelled secondary for skipped
 * items, which carry no board column. Criteria here are read-only (D32):
 * the summary links to the proof detail criteria section, the sole writer.
 * There is no client re-sort: rows stay in the shared queue order
 * (dependencies first, then Tier 0 area, then item id), cells truncate
 * with the full text on the cell title and in the panel beside the table,
 * and nothing is virtualised, matching the board and checklist lists.
 */
export function ItemsBrowser(props: ScreenProps) {
  const { api, status, job, startBuild, onNavigate, onOpenProof } = props
  const { keyHandler, onSummary, onChips, graphVersion } = props
  const [rows, setRows] = useState<BoardCard[] | null>(null)
  const [error, setError] = useState<ApiErrorClass | null>(null)
  const [retrying, setRetrying] = useState(false)
  const [search, setSearch] = useState('')
  const [area, setArea] = useState('all')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [itemRead, setItemRead] = useState<ItemReadView | null>(null)
  const [itemReadError, setItemReadError] = useState<string | null>(null)
  const [seeding, setSeeding] = useState(false)
  const [seedNotice, setSeedNotice] = useState<string | null>(null)
  const [seedError, setSeedError] = useState<Refusal | null>(null)

  const load = useCallback(async (): Promise<BoardCard[] | null> => {
    try {
      const loaded = await api.items()
      setRows(loaded)
      setError(null)
      return loaded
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
    } catch (cause) {
      setSeedError(refusalOf(cause))
    } finally {
      setSeeding(false)
    }
  }, [api, load])

  const areas = [...new Set((rows ?? []).map((row) => row.area))].sort()
  const filtered = (rows ?? []).filter((row) => {
    if (area !== 'all' && row.area !== area) return false
    if (search.trim() === '') return true
    const needle = search.trim().toLowerCase()
    return (
      row.itemId.toLowerCase().includes(needle) ||
      row.title.toLowerCase().includes(needle) ||
      row.area.toLowerCase().includes(needle)
    )
  })
  const selected = filtered.find((row) => row.itemId === selectedId) ?? filtered[0] ?? null
  const selectedRowId = selected?.itemId ?? null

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
    onChips(chips)
  }, [area, onChips, search])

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
      const row = filtered[index]
      if (row === undefined) return
      setSelectedId(row.itemId)
      document.querySelector<HTMLElement>(`[data-grid-row="${row.itemId}"]`)?.focus()
    },
    [filtered],
  )

  useEffect(() => {
    keyHandler.current = {
      move: (delta) => {
        const current =
          selectedRowId === null ? -1 : filtered.findIndex((row) => row.itemId === selectedRowId)
        focusRowByIndex(
          current < 0 ? 0 : Math.min(filtered.length - 1, Math.max(0, current + delta)),
        )
      },
      peek: () =>
        focusRowByIndex(
          selectedRowId === null ? 0 : filtered.findIndex((row) => row.itemId === selectedRowId),
        ),
      open: () => {
        if (selectedRowId !== null) onOpenProof(selectedRowId)
      },
    }
    return () => {
      keyHandler.current = null
    }
  }, [filtered, focusRowByIndex, keyHandler, onOpenProof, selectedRowId])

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
            <div className="mt-1 flex flex-wrap justify-center gap-2">
              <Button variant="primary" pending={seeding} onClick={() => void seedTier0()}>
                Create items from Tier 0 capabilities
              </Button>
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
  }

  const reread = async (): Promise<void> => {
    const loaded = await load()
    if (loaded !== null && selectedRowId !== null) {
      await loadItemRead(selectedRowId)
    }
  }

  return (
    <div className="flex min-h-0 flex-col gap-3 px-6 py-5 max-[1000px]:px-4">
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
        <TextInput label="Search items" value={search} onChange={setSearch} icon="search" />
        <Select
          label="Area filter"
          value={area}
          options={[
            { value: 'all', label: 'All areas' },
            ...areas.map((name) => ({ value: name, label: name })),
          ]}
          onChange={setArea}
        />
        <Button onClick={() => void reread()}>Re-read items</Button>
        <p className="max-w-[52ch] text-body-sm text-muted">
          Rows stay in shared queue order (dependencies first, then Tier 0 area, then item id);
          cells truncate, with the full text on the cell and in the panel beside the table.
        </p>
      </div>
      {filtered.length === 0 ? (
        <section aria-label="No items match the current filters">
          <NoResultsText search={search} area={area} onClear={clearFilters} />
        </section>
      ) : (
        <div className="flex flex-col gap-4 min-[1400px]:flex-row">
          <div className="min-w-0 flex-1 overflow-x-auto">
            <div className="min-w-[1180px]">
              <TableHeader columns={COLUMNS} />
              <GridBody
                label="Work queue items"
                columns={COLUMNS}
                rows={filtered.map((row) => toGridRow(row, onOpenProof))}
                selectedId={selectedRowId ?? undefined}
                onSelect={setSelectedId}
                onOpen={setSelectedId}
              />
            </div>
          </div>
          {selected === null ? null : (
            <ItemSidePanel
              api={api}
              row={selected}
              itemRead={itemRead}
              itemReadError={itemReadError}
              onOpenProof={onOpenProof}
              onReread={reread}
              totalRows={rows.length}
              selectedCriteriaRevision={itemRead?.criteriaRevision ?? null}
            />
          )}
        </div>
      )}
      <p className="text-caption text-muted">
        Arrow keys, j and k, Home, End and PageUp and PageDown move between rows. Enter on a row
        selects it. The derived board column is primary; queue state is queue state, never a
        lifecycle status.
      </p>
    </div>
  )
}

const COLUMNS = [
  { key: 'item', label: 'Item', width: 'w-72 flex-none' },
  { key: 'column', label: 'Board column', width: 'w-56 flex-none' },
  { key: 'area', label: 'Tier 0 area' },
  { key: 'proof', label: 'Parity and proof', width: 'w-44 flex-none' },
  { key: 'queue', label: 'Queue state', width: 'w-40 flex-none' },
  { key: 'assignee', label: 'Assignee' },
  { key: 'tickets', label: 'Tickets' },
]

const QUEUE_STATE_LABELS = {
  waiting: 'Waiting',
  assigned: 'Assigned',
  'not-queued': 'Not queued',
} as const

function columnLabel(column: BoardColumnId | null): string {
  return column === null ? 'No board column' : BOARD_COLUMN_LABELS[column]
}

function toGridRow(row: BoardCard, onOpenProof: (itemId: string) => void) {
  const blockers = row.blockers.length === 0 ? '' : ` Blockers: ${row.blockers.join('; ')}.`
  const columnTitle = `${row.column === null ? 'Skipped items carry no board column.' : row.columnReason}${blockers}`
  return {
    id: row.itemId,
    ariaLabel: `${row.itemId}: ${row.title}, board column ${columnLabel(row.column)}, queue state ${QUEUE_STATE_LABELS[row.queueState]}`,
    cells: [
      <span key="item" className="flex min-w-0 items-baseline gap-2">
        <span className="font-mono text-caption text-muted">{row.itemId}</span>
        <span className="truncate text-text" title={row.title}>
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
      </span>,
      <span key="column" className="flex min-w-0 flex-col" title={columnTitle}>
        <span className="truncate text-text">
          {row.column === null
            ? 'No board column (skipped item)'
            : `Board column: ${BOARD_COLUMN_LABELS[row.column]}`}
        </span>
        <span className="flex min-w-0 items-center gap-1 truncate text-caption text-muted">
          <span className="truncate">
            {row.column === null ? row.columnReason : row.columnReason}
          </span>
          {row.status === 'skipped' ? (
            <span className="flex flex-none items-center gap-1">
              {'Lifecycle status (secondary): '}
              <StatusTag status="skipped" />
            </span>
          ) : null}
        </span>
      </span>,
      <span key="area" className="truncate" title={row.area}>
        {row.area}
      </span>,
      <span
        key="proof"
        className="flex min-w-0 items-center gap-1.5"
        title="Parity and proof summary"
      >
        <ParityBadge parity={row.parity as Parity} />
        <span className="truncate">
          {row.hasProof
            ? `Proof recorded, ${row.exceptionCount} exception${row.exceptionCount === 1 ? '' : 's'} (${row.unapprovedExceptionCount} unapproved)`
            : 'No proof recorded'}
        </span>
      </span>,
      <span key="queue" className="truncate">
        Queue state: {QUEUE_STATE_LABELS[row.queueState]}
      </span>,
      <span key="assignee" className="truncate" title={row.assignee ?? 'Not assigned'}>
        {row.assignee ?? 'Not assigned'}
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
    ],
  }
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

function ItemSidePanel({
  api,
  row,
  itemRead,
  itemReadError,
  onOpenProof,
  onReread,
  totalRows,
  selectedCriteriaRevision,
}: {
  api: ScreenProps['api']
  row: BoardCard
  itemRead: ItemReadView | null
  itemReadError: string | null
  onOpenProof(itemId: string): void
  onReread(): Promise<void>
  totalRows: number
  selectedCriteriaRevision: number | null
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
            {row.tiers.map((tier) => (
              <li key={tier.tier} className="text-body-sm break-words text-text-2">
                <span className="font-mono text-caption text-muted">{tier.tier}</span>{' '}
                {tier.outcome}: {tier.sourcePointer}
                {tier.targetPointer === undefined ? '' : ` -> ${tier.targetPointer}`}
              </li>
            ))}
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

      <section
        aria-label={`Queue forms for ${itemId}`}
        className="flex flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3"
      >
        <h2 className="text-body font-semibold text-text">Queue forms</h2>
        <p className="text-body-sm text-muted">
          Queue state: {QUEUE_STATE_LABELS[row.queueState]}
          {row.assignee === null ? '' : `, assigned to ${row.assignee}`}. Preview writes nothing and
          shows exactly what a helper would receive.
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
