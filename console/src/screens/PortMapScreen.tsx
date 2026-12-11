import { useVirtualizer } from '@tanstack/react-virtual'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ApiError } from '../api/client.ts'
import type { CountOption, GraphNode } from '../api/types.ts'
import { Icon } from '../kit/Icon.tsx'
import { TextInput } from '../kit/TextInput.tsx'
import { Select } from '../kit/Select.tsx'
import { exactCount } from '../shell/counts.ts'
import { DENSITY_ROW_HEIGHT } from '../shell/density.ts'
import { ErrorPanel } from '../shell/ErrorPanel.tsx'
import { NoResultsEmptyState } from '../kit/NoResultsEmptyState.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import type { FilterChip, ScreenProps } from '../shell/screen-props.ts'
import { FirstRunScreen } from './FirstRunScreen.tsx'
import {
  clearedView,
  filterDescription,
  hasFilters,
  initialPortMapView,
  type PortMapViewState,
} from './port-map-view.ts'

const PAGE_SIZE = 200

/**
 * The Port map as a list: files and symbols from both repositories, filtered
 * by repository and kind, searched, paged by the server and virtualised here.
 * It is kind-agnostic: every kind in the data gets a filter and a chip, and
 * the view state is one plain object, ready to be serialised into the URL.
 */
export function PortMapScreen({
  api,
  status,
  statusError,
  onRetryStatus,
  job,
  startBuild,
  keyHandler,
  onPeek,
  onOpen,
  graphVersion,
  onNavigate,
  density,
  onSummary,
  onChips,
}: ScreenProps) {
  const [view, setView] = useState<PortMapViewState>(initialPortMapView)
  const [rows, setRows] = useState<GraphNode[]>([])
  const [total, setTotal] = useState(0)
  const [kinds, setKinds] = useState<CountOption[]>([])
  const [repositories, setRepositories] = useState<CountOption[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<ApiError | null>(null)
  const requestId = useRef(0)
  const loadingMore = useRef(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)

  const fetchPage = useCallback(
    async (offset: number, mode: 'reset' | 'append') => {
      if (mode === 'append' && loadingMore.current) return
      const request = ++requestId.current
      if (mode === 'reset') {
        setLoading(true)
        setError(null)
      } else {
        loadingMore.current = true
      }
      try {
        const page = await api.map({
          repo: view.repo,
          kind: view.kind,
          q: view.q,
          limit: PAGE_SIZE,
          offset,
        })
        if (request !== requestId.current) return
        setRows((current) => (mode === 'reset' ? page.nodes : [...current, ...page.nodes]))
        setTotal(page.total)
        setKinds(page.kinds)
        setRepositories(page.repositories)
        setError(null)
      } catch (caught) {
        if (request !== requestId.current) return
        setError(caught as ApiError)
      } finally {
        if (request === requestId.current) {
          setLoading(false)
          loadingMore.current = false
        }
      }
    },
    [api, view.repo, view.kind, view.q],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: a finished job bumps graphVersion to refetch.
  useEffect(() => {
    // Wait for the status: with no build there is nothing to list.
    if (status === null) return
    void fetchPage(0, 'reset')
    scrollRef.current?.scrollTo({ top: 0 })
  }, [fetchPage, graphVersion, status])

  const selected = rows.length === 0 ? 0 : Math.min(view.selected, rows.length - 1)

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => DENSITY_ROW_HEIGHT[density],
    overscan: 8,
  })

  // biome-ignore lint/correctness/useExhaustiveDependencies: the row height follows the density.
  useEffect(() => {
    virtualizer.measure()
  }, [density])

  useEffect(() => {
    if (rows.length === 0) {
      onSummary('')
      return
    }
    const loaded = `${exactCount(rows.length)} of ${exactCount(total)} loaded`
    onSummary(rows.length < total ? `${loaded}, more load on scroll` : loaded)
  }, [rows.length, total, onSummary])

  useEffect(() => {
    const chips: FilterChip[] = []
    if (view.repo !== '')
      chips.push({
        key: 'repo',
        label: `Repository: ${view.repo}`,
        onRemove: () => setView((current) => ({ ...current, repo: '', selected: 0 })),
      })
    if (view.kind !== '')
      chips.push({
        key: 'kind',
        label: `Kind: ${view.kind}`,
        onRemove: () => setView((current) => ({ ...current, kind: '', selected: 0 })),
      })
    if (view.q !== '')
      chips.push({
        key: 'q',
        label: `Search: ${view.q}`,
        onRemove: () => setView((current) => ({ ...current, q: '', selected: 0 })),
      })
    onChips(chips)
  }, [view, onChips])

  useEffect(() => {
    return () => {
      onChips([])
      onSummary('')
    }
  }, [onChips, onSummary])

  useEffect(() => {
    keyHandler.current = {
      move: (delta) => {
        if (rows.length === 0) return
        const next = Math.min(Math.max(selected + delta, 0), rows.length - 1)
        setView((current) => ({ ...current, selected: next }))
        virtualizer.scrollToIndex(next, { align: 'auto' })
        scrollRef.current?.focus()
      },
      peek: () => {
        const node = rows[selected]
        if (node !== undefined) onPeek(node.id)
      },
      open: () => {
        const node = rows[selected]
        if (node !== undefined) onOpen(node.id)
      },
    }
    return () => {
      keyHandler.current = null
    }
  })

  if (status === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        {statusError === null ? (
          <Skeleton rows={10} label="Loading the workspace status" />
        ) : (
          <ErrorPanel
            error={statusError}
            onRetry={onRetryStatus}
            title="The workspace status did not load"
          />
        )}
      </div>
    )
  }

  if (status.build === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <FirstRunScreen
          screen="map"
          status={status}
          job={job}
          startBuild={startBuild}
          onNavigate={onNavigate}
        />
      </div>
    )
  }

  const repoOptions = [
    { value: '', label: 'All repositories' },
    ...repositories.map((entry) => ({
      value: entry.value,
      label: `${entry.value} (${entry.count})`,
    })),
  ]
  const kindOptions = [
    { value: '', label: 'All kinds' },
    ...kinds.map((entry) => ({ value: entry.value, label: `${entry.value} (${entry.count})` })),
  ]

  const onScroll = (element: HTMLDivElement): void => {
    if (rows.length >= total) return
    if (element.scrollTop + element.clientHeight >= element.scrollHeight - 600) {
      void fetchPage(rows.length, 'append')
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col px-6 py-4 max-[1000px]:px-4">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <TextInput
          label="Search nodes"
          icon="search"
          type="search"
          placeholder="Search files and symbols"
          value={view.q}
          onChange={(q) => setView((current) => ({ ...current, q, selected: 0 }))}
        />
        <Select
          label="Repository"
          value={view.repo}
          options={repoOptions}
          onChange={(repo) => setView((current) => ({ ...current, repo, selected: 0 }))}
        />
        <Select
          label="Kind"
          value={view.kind}
          options={kindOptions}
          onChange={(kind) => setView((current) => ({ ...current, kind, selected: 0 }))}
        />
        <span className="ml-auto text-body-sm text-muted tabular-nums">
          {exactCount(total)} nodes
        </span>
      </div>

      {error === null ? null : (
        <div className="mb-3">
          <ErrorPanel
            error={error}
            onRetry={() => void fetchPage(0, 'reset')}
            title="The Port map list did not load"
          />
        </div>
      )}

      {rows.length === 0 ? (
        loading ? (
          <Skeleton rows={10} label="Loading the Port map list" />
        ) : error !== null ? null : (
          <NoResultsEmptyState
            title="No nodes match these filters"
            description={`Nothing matches ${filterDescription(view) || 'the current filters'}. Clear them to see every node again.`}
            onClear={() => setView(clearedView(view))}
          />
        )
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div
            aria-hidden="true"
            className="flex items-center gap-3 border-b border-rule px-[var(--cell-x)] pb-1 text-caption tracking-wide text-muted uppercase"
          >
            <span className="w-3 flex-none" />
            <span className="min-w-0 flex-1">Node</span>
            <span className="w-24">Kind</span>
            <span className="w-24">Repository</span>
          </div>
          <div
            ref={scrollRef}
            role="listbox"
            aria-label="Port map nodes"
            aria-activedescendant={rows.length === 0 ? undefined : `port-map-row-${selected}`}
            tabIndex={0}
            onScroll={(event) => onScroll(event.currentTarget)}
            className="min-h-0 flex-1 overflow-auto outline-none"
          >
            <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
              {virtualizer.getVirtualItems().map((item) => {
                const node = rows[item.index]
                if (node === undefined) return null
                const isSelected = item.index === selected
                return (
                  // biome-ignore lint/a11y/useKeyWithClickEvents: the listbox owns the keys through aria-activedescendant.
                  <div
                    key={node.id}
                    id={`port-map-row-${item.index}`}
                    role="option"
                    tabIndex={-1}
                    aria-selected={isSelected}
                    aria-label={`${node.label}, ${node.kind}, ${node.repo}`}
                    onClick={() => setView((current) => ({ ...current, selected: item.index }))}
                    onDoubleClick={() => onOpen(node.id)}
                    className={`absolute top-0 left-0 flex w-full items-center gap-3 border-b border-rule px-[var(--cell-x)] text-body-sm ${
                      isSelected ? 'bg-surface-2' : 'bg-transparent'
                    }`}
                    style={{ height: item.size, transform: `translateY(${item.start}px)` }}
                  >
                    <span
                      aria-hidden="true"
                      className="flex w-3 flex-none justify-center text-accent"
                    >
                      {isSelected ? <Icon name="caret" /> : null}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-text" title={node.label}>
                      {node.label}
                    </span>
                    <span className="w-24 truncate text-text-2" title={node.kind}>
                      {node.kind}
                    </span>
                    <span className="w-24 truncate text-muted" title={node.repo}>
                      {node.repo}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      )}
      {hasFilters(view) ? null : (
        <p className="pt-2 text-caption text-muted">
          j and k move, Space peeks, Enter opens the node.
        </p>
      )}
    </div>
  )
}
