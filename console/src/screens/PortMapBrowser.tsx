import { useRef, useState } from 'react'
import type { StatusReport } from '../api/types.ts'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import type { ScreenProps } from '../shell/screen-props.ts'
import { PortMapFilters } from './PortMapFilters.tsx'
import { PortMapList } from './PortMapList.tsx'
import {
  clearedView,
  hasFilters,
  initialPortMapView,
  type PortMapViewState,
} from './port-map-view.ts'
import { usePortMapPage } from './use-port-map-page.ts'
import { usePortMapShell } from './use-port-map-shell.ts'

/** The Port map list once a build exists: the filter row, the paging and the list. */
export function PortMapBrowser(props: ScreenProps & { status: StatusReport }) {
  const { api, keyHandler, onPeek, onOpen, graphVersion, density, onSummary, onChips } = props
  const { status } = props
  const [view, setView] = useState<PortMapViewState>(initialPortMapView)
  const page = usePortMapPage(api, view)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const selected = page.rows.length === 0 ? 0 : Math.min(view.selected, page.rows.length - 1)
  const change = (next: Partial<PortMapViewState>): void =>
    setView((current) => ({ ...current, ...next }))
  usePortMapShell({ view, setView, page, graphVersion, status, scrollRef, onSummary, onChips })
  return (
    <div className="flex h-full min-h-0 flex-col px-6 py-4 max-[1000px]:px-4">
      <PortMapFilters view={view} onChange={change} counts={page} />
      {page.error === null ? null : (
        <div className="mb-3">
          <ErrorPanel
            error={page.error}
            onRetry={() => void page.fetchPage(0, 'reset')}
            retrying={page.loading}
            title="The Port map list did not load"
          />
        </div>
      )}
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
      {hasFilters(view) ? null : (
        <p className="pt-2 text-caption text-muted">
          j and k move, Space peeks, Enter opens the node.
        </p>
      )}
    </div>
  )
}
