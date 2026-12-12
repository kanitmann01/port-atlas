import { useVirtualizer } from '@tanstack/react-virtual'
import { type RefObject, useEffect } from 'react'
import type { GraphNode } from '../api/types.ts'
import { Icon } from '../kit/Icon.tsx'
import { NoResultsEmptyState } from '../kit/NoResultsEmptyState.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { TableHeader } from '../kit/TableHeader.tsx'
import { DENSITY_ROW_HEIGHT, type Density } from '../shell/density.ts'
import type { ScreenKeyHandler } from '../shell/screen-props.ts'
import { filterDescription, type PortMapViewState } from './port-map-view.ts'
import { usePortMapKeys } from './use-port-map-keys.ts'
import type { PortMapPage } from './use-port-map-page.ts'

const COLUMNS = [
  { key: 'caret', label: '', width: 'w-4 flex-none' },
  { key: 'node', label: 'Node', grow: true },
  { key: 'kind', label: 'Kind' },
  { key: 'repo', label: 'Repository' },
]

export interface PortMapListProps {
  page: PortMapPage
  selected: number
  density: Density
  view: PortMapViewState
  scrollRef: RefObject<HTMLDivElement | null>
  keyHandler: RefObject<ScreenKeyHandler | null>
  onSelect(index: number): void
  onPeek(nodeId: string): void
  onOpen(nodeId: string): void
  onClear(): void
}

/** The virtualised Port map listbox, with its loading, error and no-results states. */
export function PortMapList(props: PortMapListProps) {
  const { page, selected, density, view, scrollRef, keyHandler } = props
  const { onSelect, onPeek, onOpen, onClear } = props
  const virtualizer = usePortMapVirtualizer(density, page.rows.length, scrollRef)
  usePortMapKeys({
    rows: page.rows,
    selected,
    scrollRef,
    keyHandler,
    scrollToIndex: (index) => virtualizer.scrollToIndex(index, { align: 'auto' }),
    onSelect,
    onPeek,
    onOpen,
  })
  if (page.rows.length === 0) {
    return <PortMapEmpty page={page} view={view} onClear={onClear} />
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <TableHeader columns={COLUMNS} />
      <PortMapRows
        page={page}
        selected={selected}
        virtualizer={virtualizer}
        scrollRef={scrollRef}
        onSelect={onSelect}
        onOpen={onOpen}
      />
    </div>
  )
}

/** The virtualizer, re-measured whenever the density changes the row height. */
function usePortMapVirtualizer(
  density: Density,
  count: number,
  scrollRef: RefObject<HTMLDivElement | null>,
) {
  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => DENSITY_ROW_HEIGHT[density],
    overscan: 8,
  })
  // biome-ignore lint/correctness/useExhaustiveDependencies: the row height follows the density.
  useEffect(() => {
    virtualizer.measure()
  }, [density])
  return virtualizer
}

/** What stands in for the list when it has no rows to show. */
function PortMapEmpty({
  page,
  view,
  onClear,
}: {
  page: PortMapPage
  view: PortMapViewState
  onClear(): void
}) {
  if (page.loading) return <Skeleton rows={10} label="Loading the Port map list" />
  if (page.error !== null) return null
  return (
    <NoResultsEmptyState
      title="No nodes match these filters"
      description={`Nothing matches ${filterDescription(view) || 'the current filters'}. Clear them to see every node again.`}
      onClear={onClear}
    />
  )
}

export interface PortMapRowsProps {
  page: PortMapPage
  selected: number
  virtualizer: ReturnType<typeof usePortMapVirtualizer>
  scrollRef: RefObject<HTMLDivElement | null>
  onSelect(index: number): void
  onOpen(nodeId: string): void
}

/** The scrolling listbox, appending the next server page near the bottom. */
function PortMapRows(props: PortMapRowsProps) {
  const { page, selected, virtualizer, scrollRef, onSelect, onOpen } = props
  const onScroll = (element: HTMLDivElement): void => {
    if (page.rows.length >= page.total) return
    if (element.scrollTop + element.clientHeight >= element.scrollHeight - 600) {
      void page.fetchPage(page.rows.length, 'append')
    }
  }
  return (
    <div
      ref={scrollRef}
      role="listbox"
      aria-label="Port map nodes"
      aria-activedescendant={`port-map-row-${selected}`}
      tabIndex={0}
      onScroll={(event) => onScroll(event.currentTarget)}
      className="min-h-0 flex-1 overflow-auto focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
    >
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((item) => {
          const node = page.rows[item.index]
          if (node === undefined) return null
          return (
            <PortMapRow
              key={node.id}
              node={node}
              index={item.index}
              selected={item.index === selected}
              size={item.size}
              start={item.start}
              onSelect={onSelect}
              onOpen={onOpen}
            />
          )
        })}
      </div>
    </div>
  )
}

function PortMapRow({
  node,
  index,
  selected,
  size,
  start,
  onSelect,
  onOpen,
}: {
  node: GraphNode
  index: number
  selected: boolean
  size: number
  start: number
  onSelect(index: number): void
  onOpen(nodeId: string): void
}) {
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the listbox owns the keys through aria-activedescendant.
    <div
      id={`port-map-row-${index}`}
      role="option"
      tabIndex={-1}
      aria-selected={selected}
      aria-label={`${node.label}, ${node.kind}, ${node.repo}`}
      onClick={() => onSelect(index)}
      onDoubleClick={() => onOpen(node.id)}
      className={`absolute top-0 left-0 flex w-full items-center gap-3 border-b border-rule px-[var(--cell-x)] text-body-sm ${
        selected ? 'bg-surface-2' : 'bg-transparent'
      }`}
      style={{ height: size, transform: `translateY(${start}px)` }}
    >
      <span aria-hidden="true" className="flex w-4 flex-none justify-center text-accent">
        {selected ? <Icon name="caret" /> : null}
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
}
