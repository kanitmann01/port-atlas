import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import type { Status } from '../../../src/shared/vocab.ts'
import type { ApiClient } from '../api/client.ts'
import type { GraphNode, StatusReport } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { Chip } from '../kit/Chip.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { Icon } from '../kit/Icon.tsx'
import { NoResultsEmptyState } from '../kit/NoResultsEmptyState.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { StatusTag } from '../kit/StatusTag.tsx'
import { exactCount } from '../shell/counts.ts'
import type { ScreenProps } from '../shell/screen-props.ts'
import { PortMapFilters } from './PortMapFilters.tsx'
import { PortMapList } from './PortMapList.tsx'
import {
  CAPABILITIES_TIER,
  capabilitiesInOrder,
  capabilityCountsText,
  capabilityLabel,
  clearedView,
  filterDescription,
  folderLabel,
  hasFilters,
  isCapabilityEntry,
  isUnknownCapability,
  kindPlural,
  type PortMapRootMode,
  type PortMapViewState,
  portMapViewFromParams,
  wholeGraphGroups,
} from './port-map-view.ts'
import { usePortMapKeys } from './use-port-map-keys.ts'
import { type PortMapPage, usePortMapPage } from './use-port-map-page.ts'
import { usePortMapShell } from './use-port-map-shell.ts'

const WHOLE_GRAPH_MIN_CHARS = 3
const WHOLE_GRAPH_GROUP_CAP = 25

// The canvas pulls in the flow renderer and the layout engine: a separate
// chunk the list view never loads (ticket 5).
const PortMapCanvas = lazy(() => import('./PortMapCanvas.tsx'))

/** Whether a server status word is one the StatusTag knows. */
function asStatus(value: string): Status | null {
  const known: readonly string[] = [
    'unassessed',
    'missing',
    'planned',
    'inport',
    'inreview',
    'ported',
    'verified',
    'skipped',
  ]
  return (known as readonly string[]).includes(value) ? (value as Status) : null
}

/** The Port map list once a build exists: the filter row, the paging and the list. */
export function PortMapBrowser(props: ScreenProps & { status: StatusReport }) {
  const { api, keyHandler, onPeek, onOpen, onOpenProof, graphVersion, density } = props
  const { onSummary, onChips, status, urlParams, onUrlParams, onFocusRecord } = props
  // URL state (ticket 21): seed the whole view once from the opening link.
  const [view, setView] = useState<PortMapViewState>(() => portMapViewFromParams(urlParams))
  const linkedFocusRef = useRef<string | null>(urlParams?.focus ?? null)
  const linkedResolvedRef = useRef(false)
  const [linkedNote, setLinkedNote] = useState<string | null>(null)
  const sourceRepo = status.repositories.find((repo) => repo.role === 'source')?.name ?? ''
  const page = usePortMapPage(api, view, sourceRepo)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const selected = page.rows.length === 0 ? 0 : Math.min(view.selected, page.rows.length - 1)
  const change = (next: Partial<PortMapViewState>): void =>
    setView((current) => ({ ...current, ...next }))
  usePortMapShell({ view, setView, page, graphVersion, status, scrollRef, onSummary, onChips })
  const entry = isCapabilityEntry(view)
  const canvas = view.tab === 'canvas'
  const selectedNode = page.rows[selected] ?? null

  // URL state (ticket 21): resolve the linked focused node against the
  // loaded rows once, then write filters and focus back as they change and
  // report the focused node to the shell palette.
  useEffect(() => {
    const linked = linkedFocusRef.current
    if (linked === null || linkedResolvedRef.current || page.rows.length === 0 || page.loading) {
      return
    }
    linkedResolvedRef.current = true
    const ordered =
      entry && view.rootMode === 'capabilities' ? capabilitiesInOrder(page.rows) : page.rows
    const index = ordered.findIndex((node) => node.id === linked)
    if (index >= 0) {
      setView((current) => ({ ...current, selected: index }))
    } else {
      setLinkedNote(
        `The linked node ${linked} is not in this view, so the first matching node is selected instead.`,
      )
    }
  }, [entry, page.loading, page.rows, view.rootMode])

  useEffect(() => {
    onUrlParams?.({
      repo: view.repo === '' ? null : view.repo,
      kind: view.kind === '' ? null : view.kind,
      tier: view.tier === CAPABILITIES_TIER ? null : view.tier,
      q: view.q === '' ? null : view.q,
      root: view.rootMode === 'capabilities' ? null : view.rootMode,
      folder: view.folder,
      whole: view.wholeGraph ? '1' : null,
      dp: view.includeDataPoints ? '1' : null,
      focus: selectedNode?.id ?? null,
    })
  }, [onUrlParams, selectedNode, view])

  useEffect(() => {
    onFocusRecord?.(
      selectedNode === null
        ? null
        : {
            kind: 'node',
            id: selectedNode.id,
            label: selectedNode.label,
            destination: 'map',
          },
    )
  }, [onFocusRecord, selectedNode])

  useEffect(() => {
    return () => onFocusRecord?.(null)
  }, [onFocusRecord])
  const wholeGraphReady =
    !canvas && entry && view.wholeGraph && view.q.trim().length >= WHOLE_GRAPH_MIN_CHARS
  const narrowFilter = (): void => {
    document.querySelector<HTMLInputElement>('input[aria-label="Search nodes"]')?.focus()
  }
  return (
    <div className="flex h-full min-h-0 flex-col px-6 py-4 max-[1000px]:px-4">
      <PortMapFilters view={view} onChange={change} counts={page} />
      {linkedNote === null ? null : (
        <p
          role="note"
          className="mb-3 flex flex-wrap items-center gap-2 rounded-card border border-rule-strong bg-surface-2 px-3 py-2 text-body-sm text-text-2"
        >
          <span className="min-w-0 flex-1">{linkedNote}</span>
          <Button variant="quiet" onClick={() => setLinkedNote(null)}>
            Dismiss link note
          </Button>
        </p>
      )}
      <PortMapViewToggle view={view} onChange={change} />
      {canvas ? null : entry ? (
        <EntryControls view={view} onChange={change} />
      ) : (
        <TierNotice view={view} onChange={change} />
      )}
      {page.error === null || canvas ? null : (
        <div className="mb-3">
          <ErrorPanel
            error={page.error}
            onRetry={() => void page.fetchPage(0, 'reset')}
            retrying={page.loading}
            title="The Port map list did not load"
          />
        </div>
      )}
      {canvas ? (
        <Suspense fallback={<Skeleton rows={8} label="Loading the Port map canvas" />}>
          <PortMapCanvas
            api={api}
            view={view}
            graphVersion={graphVersion}
            keyHandler={keyHandler}
            onOpen={onOpen}
            onOpenProof={onOpenProof}
            onClear={() => setView(clearedView(view))}
            onNarrow={narrowFilter}
            onSummary={onSummary}
          />
        </Suspense>
      ) : wholeGraphReady ? (
        <WholeGraphResults
          api={api}
          q={view.q.trim()}
          includeDataPoints={view.includeDataPoints}
          onOpen={onOpen}
        />
      ) : entry ? (
        <EntryList
          page={page}
          view={view}
          selected={selected}
          scrollRef={scrollRef}
          keyHandler={keyHandler}
          onSelect={(index) => change({ selected: index })}
          onPeek={onPeek}
          onOpen={onOpen}
          onOpenProof={onOpenProof}
          onChange={change}
          onClear={() => setView(clearedView(view))}
        />
      ) : (
        <PortMapList
          page={page}
          view={view}
          selected={selected}
          density={density}
          scrollRef={scrollRef}
          keyHandler={keyHandler}
          onSelect={(index) => change({ selected: index })}
          onPeek={onPeek}
          onOpen={onOpen}
          onClear={() => setView(clearedView(view))}
        />
      )}
      {canvas || hasFilters(view) ? null : (
        <p className="pt-2 text-caption text-muted">
          j and k move, Space peeks, Enter opens the node.
        </p>
      )}
    </div>
  )
}

/** The List and Canvas toggle (ticket 5): one filtered set, two presentations. */
function PortMapViewToggle({
  view,
  onChange,
}: {
  view: PortMapViewState
  onChange(next: Partial<PortMapViewState>): void
}) {
  return (
    <div className="mb-3">
      <fieldset className="m-0 flex items-center gap-1 border-0 p-0">
        <legend className="sr-only">Port map view</legend>
        <Button
          variant="tab"
          aria-pressed={view.tab === 'list'}
          onClick={() => onChange({ tab: 'list' })}
        >
          List
        </Button>
        <Button
          variant="tab"
          aria-pressed={view.tab === 'canvas'}
          onClick={() => onChange({ tab: 'canvas' })}
        >
          Canvas
        </Button>
      </fieldset>
    </div>
  )
}

/** The entry root toggle and the whole-graph search opt-in (ticket 122). */
function EntryControls({
  view,
  onChange,
}: {
  view: PortMapViewState
  onChange(next: Partial<PortMapViewState>): void
}) {
  const setRoot = (rootMode: PortMapRootMode): void =>
    onChange({ rootMode, folder: null, selected: 0 })
  return (
    <div className="mb-3 flex flex-wrap items-center gap-4">
      <fieldset className="m-0 flex items-center gap-1 border-0 p-0">
        <legend className="sr-only">Port map entry</legend>
        <Button
          variant="tab"
          aria-pressed={view.rootMode === 'capabilities'}
          onClick={() => setRoot('capabilities')}
        >
          Capabilities
        </Button>
        <Button
          variant="tab"
          aria-pressed={view.rootMode === 'all-files'}
          onClick={() => setRoot('all-files')}
        >
          All files
        </Button>
      </fieldset>
      <label className="flex items-center gap-1.5 text-body-sm text-text-2">
        <input
          type="checkbox"
          checked={view.wholeGraph}
          onChange={(event) => onChange({ wholeGraph: event.target.checked })}
        />
        Search the whole graph
      </label>
      {view.wholeGraph ? (
        <label className="flex items-center gap-1.5 text-body-sm text-text-2">
          <input
            type="checkbox"
            checked={view.includeDataPoints}
            onChange={(event) => onChange({ includeDataPoints: event.target.checked })}
          />
          Include data points
        </label>
      ) : null}
      {view.wholeGraph && view.q.trim().length < WHOLE_GRAPH_MIN_CHARS ? (
        <span className="text-caption text-muted">
          Type at least {WHOLE_GRAPH_MIN_CHARS} characters to search the whole graph.
        </span>
      ) : null}
    </div>
  )
}

/** The explanatory header for the noisy tiers picked from the facet (ticket 122). */
function TierNotice({
  view,
  onChange,
}: {
  view: PortMapViewState
  onChange(next: Partial<PortMapViewState>): void
}) {
  if (view.tier !== 'tier3' && view.tier !== 'tier2:unknown') return null
  const text =
    view.tier === 'tier3'
      ? 'Tier 3 data points are the leaves of the graph: very many small facts, each owned by one function. This flat list shows them only because you picked the tier; the capability drill-down reaches them one function at a time.'
      : 'Tier 2 unknown symbols are code facts the extractor could not classify as a function or a class. This flat list shows them only because you picked the tier; the capability drill-down reaches them last, under their file.'
  return (
    <div role="note" className="mb-3 flex flex-wrap items-center gap-3 text-body-sm text-text-2">
      <p className="min-w-0 flex-1">{text}</p>
      <Button
        variant="default"
        onClick={() =>
          onChange({ tier: CAPABILITIES_TIER, rootMode: 'capabilities', folder: null })
        }
      >
        Start from capabilities
      </Button>
    </div>
  )
}

interface EntryListProps {
  page: PortMapPage
  view: PortMapViewState
  selected: number
  scrollRef: { current: HTMLDivElement | null }
  keyHandler: ScreenProps['keyHandler']
  onSelect(index: number): void
  onPeek(nodeId: string): void
  onOpen(nodeId: string): void
  onOpenProof(itemId: string): void
  onChange(next: Partial<PortMapViewState>): void
  onClear(): void
}

/** The entry list: capability rows, the All files folders, or one folder's files. */
function EntryList(props: EntryListProps) {
  const { page, view, onClear, onChange } = props
  if (page.loading && page.rows.length === 0 && page.folders.length === 0) {
    return <Skeleton rows={6} label="Loading the Port map list" />
  }
  if (view.rootMode === 'all-files' && view.folder === null) {
    if (page.folders.length === 0 && !page.loading) {
      return <EntryEmpty view={view} onClear={onClear} sentence="No files are recorded yet." />
    }
    return (
      <ul aria-label="Folders" className="min-h-0 flex-1 overflow-auto">
        {page.folders.map((folder) => (
          <li key={folder.value} className="border-b border-rule">
            <Button
              variant="nav"
              onClick={() => onChange({ folder: folder.value, selected: 0 })}
              className="px-2 py-2"
            >
              <span className="min-w-0 flex-1 truncate">{folderLabel(folder.value)}</span>
              <span className="text-muted tabular-nums">{exactCount(folder.count)} files</span>
            </Button>
          </li>
        ))}
      </ul>
    )
  }
  if (page.rows.length === 0) {
    if (page.loading) return <Skeleton rows={6} label="Loading the Port map list" />
    return (
      <EntryEmpty
        view={view}
        onClear={onClear}
        sentence={
          view.rootMode === 'all-files'
            ? 'No files are recorded in this folder.'
            : 'No capabilities are recorded in this repository. Capabilities group screens, so a source with no screens (a library, CLI or service) has none by design: that is expected, not missing data. Select files from All files instead.'
        }
      />
    )
  }
  if (view.rootMode === 'all-files') {
    return <FolderFiles page={page} view={view} onOpen={props.onOpen} onChange={onChange} />
  }
  return <CapabilityRows {...props} />
}

/** The explicit sentence (or filtered no-results state) for an empty entry level. */
function EntryEmpty({
  view,
  onClear,
  sentence,
}: {
  view: PortMapViewState
  onClear(): void
  sentence: string
}) {
  if (hasFilters(view)) {
    return (
      <NoResultsEmptyState
        title="No nodes match these filters"
        description={`Nothing matches ${filterDescription(view) || 'the current filters'}. Clear them to see the entry again.`}
        onClear={onClear}
      />
    )
  }
  return <p className="text-body-sm text-muted">{sentence}</p>
}

/** One folder's files, with the way back to the folder list and a Load more tail. */
function FolderFiles({
  page,
  view,
  onOpen,
  onChange,
}: {
  page: PortMapPage
  view: PortMapViewState
  onOpen(nodeId: string): void
  onChange(next: Partial<PortMapViewState>): void
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <p className="mb-2 text-caption text-muted">
        <Button variant="link" onClick={() => onChange({ folder: null, selected: 0 })}>
          All folders
        </Button>
        <span aria-hidden="true"> / </span>
        <span>{view.folder === null ? '' : folderLabel(view.folder)}</span>
      </p>
      <ul aria-label="Files" className="min-h-0 flex-1 overflow-auto">
        {page.rows.map((node) => (
          <li key={node.id} className="border-b border-rule">
            <Button variant="nav" onClick={() => onOpen(node.id)} className="px-2 py-1.5">
              <span className="min-w-0 flex-1 truncate">{node.label}</span>
              <span className="truncate text-muted">{node.file ?? node.id}</span>
            </Button>
          </li>
        ))}
      </ul>
      {page.rows.length < page.total ? (
        <div className="pt-2">
          <Button variant="default" onClick={() => void page.fetchPage(page.rows.length, 'append')}>
            Load more files
          </Button>
        </div>
      ) : null}
    </div>
  )
}

/** The capability entry rows: labels, exact counts, counterpart and port item state. */
function CapabilityRows(props: EntryListProps) {
  const { page, selected, scrollRef, keyHandler, onSelect, onPeek, onOpen, onOpenProof } = props
  const rows = capabilitiesInOrder(page.rows)
  const selectedIndex = Math.min(selected, rows.length - 1)
  usePortMapKeys({
    rows,
    selected: selectedIndex,
    scrollRef,
    keyHandler,
    scrollToIndex: () => undefined,
    onSelect,
    onPeek,
    onOpen,
  })
  return (
    <div
      ref={scrollRef}
      role="listbox"
      aria-label="Port map nodes"
      aria-activedescendant={`port-map-row-${selectedIndex}`}
      tabIndex={0}
      className="min-h-0 flex-1 overflow-auto focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
    >
      <div>
        <p role="note" className="border-b border-rule px-2 py-2 text-body-sm text-text-2">
          How selection works: open a capability, then select one file inside it as its migration
          unit. Capabilities are the browsing entry; the file is the unit that becomes a port item.
          Discovered features can be selected the same way from the Features screen.
        </p>
        {rows.map((node, index) => (
          <CapabilityRow
            key={node.id}
            node={node}
            index={index}
            selected={index === selectedIndex}
            onSelect={onSelect}
            onOpen={onOpen}
            onOpenProof={onOpenProof}
          />
        ))}
      </div>
    </div>
  )
}

/**
 * One capability row: a browsing entry, never the selection itself.
 * Selection happens one level down, on a file inside the capability (or
 * on a discovered feature), where the select-as-migration-unit action
 * lives (ticket 147, surfaced by ticket 155).
 */
function CapabilityRow({
  node,
  index,
  selected,
  onSelect,
  onOpen,
  onOpenProof,
}: {
  node: GraphNode
  index: number
  selected: boolean
  onSelect(index: number): void
  onOpen(nodeId: string): void
  onOpenProof(itemId: string): void
}) {
  const facts = node.capability
  const item = node.linkedItems?.[0] ?? null
  const status = item === null ? null : asStatus(item.status)
  const unknown = isUnknownCapability(node)
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the listbox owns the keys through aria-activedescendant.
    <div
      id={`port-map-row-${index}`}
      role="option"
      tabIndex={-1}
      aria-selected={selected}
      aria-label={`${capabilityLabel(node)}, Capability, ${node.repo}`}
      onClick={() => onSelect(index)}
      onDoubleClick={() => onOpen(node.id)}
      className={`border-b border-rule px-2 py-2.5 ${selected ? 'bg-surface-2' : 'bg-transparent'}`}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span aria-hidden="true" className="flex w-4 flex-none justify-center text-accent">
          {selected ? <Icon name="caret" /> : null}
        </span>
        <Button
          variant="link"
          onClick={(event) => {
            event.stopPropagation()
            onOpen(node.id)
          }}
        >
          {capabilityLabel(node)}
        </Button>
        {unknown ? (
          <span className="text-caption text-muted">
            Unknown section: screens whose address has no section name, so no named capability could
            be derived for them.
          </span>
        ) : null}
        <span className="flex flex-none items-center gap-2">
          {facts?.counterpart === undefined || facts?.counterpart === null ? (
            <span className="text-body-sm text-muted">No counterpart recorded</span>
          ) : (
            <Chip muted>Ports to {facts.counterpart.label}</Chip>
          )}
        </span>
        <span className="ml-auto flex flex-none items-center gap-2">
          {item === null || status === null ? (
            <span className="text-body-sm text-muted">No port item yet</span>
          ) : (
            <>
              <StatusTag status={status} />
              <Button
                variant="link"
                aria-label={`Open item ${item.id}`}
                onClick={(event) => {
                  event.stopPropagation()
                  onOpenProof(item.id)
                }}
              >
                Open item
              </Button>
            </>
          )}
        </span>
      </div>
      {facts === undefined ? null : (
        <p className="mt-1 pl-7 text-body-sm text-text-2">{capabilityCountsText(facts)}</p>
      )}
    </div>
  )
}

/** The settled whole-graph search: kind groups capped at 25, data points only when asked. */
function WholeGraphResults({
  api,
  q,
  includeDataPoints,
  onOpen,
}: {
  api: ApiClient
  q: string
  includeDataPoints: boolean
  onOpen(nodeId: string): void
}) {
  const [rows, setRows] = useState<GraphNode[] | null>(null)
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    const timer = setTimeout(() => {
      void api
        .map({ repo: '', kind: '', tier: '', q, limit: 500, offset: 0 })
        .then((page) => {
          if (!cancelled) {
            setRows(page.nodes)
            setLoading(false)
          }
        })
        .catch(() => {
          if (!cancelled) {
            setRows([])
            setLoading(false)
          }
        })
    }, 300)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [api, q])
  if (loading || rows === null) {
    return <Skeleton rows={6} label="Searching the whole graph" />
  }
  const groups = wholeGraphGroups(rows, includeDataPoints, WHOLE_GRAPH_GROUP_CAP)
  if (groups.length === 0) {
    return (
      <p className="text-body-sm text-muted">
        Nothing matches &quot;{q}&quot; in the whole graph
        {includeDataPoints ? '.' : ', data points excluded until you ask for them.'}
      </p>
    )
  }
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      {groups.map((group) => (
        <section key={group.kind} aria-label={group.kind} className="mb-4">
          <h3 className="mb-1 text-body font-semibold text-text">
            {group.kind} ({exactCount(group.total)})
          </h3>
          <ul>
            {group.rows.map((node) => (
              <li key={node.id} className="border-b border-rule">
                <Button variant="nav" onClick={() => onOpen(node.id)} className="px-2 py-1.5">
                  <span className="min-w-0 flex-1 truncate">{node.label}</span>
                  <span className="flex-none text-muted">{kindPlural(group.kind)}</span>
                </Button>
              </li>
            ))}
          </ul>
          {group.total > group.rows.length ? (
            <p className="pt-1 text-caption text-muted">
              Showing {group.rows.length} of {exactCount(group.total)} {kindPlural(group.kind)}.
              Refine the search to see more.
            </p>
          ) : null}
        </section>
      ))}
    </div>
  )
}
