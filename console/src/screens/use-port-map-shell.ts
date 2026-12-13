import type { Dispatch, RefObject, SetStateAction } from 'react'
import { useEffect } from 'react'
import type { StatusReport } from '../api/types.ts'
import { exactCount } from '../shell/counts.ts'
import type { FilterChip } from '../shell/screen-props.ts'
import {
  CAPABILITIES_TIER,
  folderLabel,
  type PortMapViewState,
  tierLabelOf,
} from './port-map-view.ts'
import type { PortMapPage } from './use-port-map-page.ts'

export interface PortMapShellProps {
  view: PortMapViewState
  setView: Dispatch<SetStateAction<PortMapViewState>>
  page: PortMapPage
  graphVersion: number
  status: StatusReport
  scrollRef: RefObject<HTMLDivElement | null>
  onSummary(summary: string): void
  onChips(chips: FilterChip[]): void
}

/**
 * The list's bridge to the shell: it reports the active filters as top-bar
 * chips and the shown count as the status summary, clears both when the
 * screen unmounts, and refetches from the top when a build finishes.
 */
export function usePortMapShell(props: PortMapShellProps): void {
  const { view, setView, page, graphVersion, status, scrollRef, onSummary, onChips } = props
  useEffect(() => {
    const chips: FilterChip[] = []
    const clear = (key: 'repo' | 'kind' | 'q'): void =>
      setView((current) => ({ ...current, [key]: '', selected: 0 }))
    if (view.repo !== '')
      chips.push({ key: 'repo', label: `Repository: ${view.repo}`, onRemove: () => clear('repo') })
    if (view.kind !== '')
      chips.push({ key: 'kind', label: `Kind: ${view.kind}`, onRemove: () => clear('kind') })
    if (view.tier !== '' && view.tier !== CAPABILITIES_TIER)
      chips.push({
        key: 'tier',
        label: `Tier: ${tierLabelOf(view.tier)}`,
        onRemove: () =>
          setView((current) => ({ ...current, tier: CAPABILITIES_TIER, selected: 0 })),
      })
    if (view.folder !== null)
      chips.push({
        key: 'folder',
        label: `Folder: ${folderLabel(view.folder)}`,
        onRemove: () => setView((current) => ({ ...current, folder: null, selected: 0 })),
      })
    if (view.q !== '')
      chips.push({ key: 'q', label: `Search: ${view.q}`, onRemove: () => clear('q') })
    onChips(chips)
  }, [view, setView, onChips])

  useEffect(() => {
    // The canvas owns the status line while it is showing (ticket 5).
    if (view.tab === 'canvas') return
    if (page.rows.length === 0) {
      onSummary('')
      return
    }
    const where =
      view.tier === '' || view.tier === CAPABILITIES_TIER ? '' : ` in ${tierLabelOf(view.tier)}`
    const loaded = `${exactCount(page.rows.length)} of ${exactCount(page.total)}${where} loaded`
    onSummary(page.rows.length < page.total ? `${loaded}, more load on scroll` : loaded)
  }, [page.rows.length, page.total, view.tier, view.tab, onSummary])

  // biome-ignore lint/correctness/useExhaustiveDependencies: a finished job bumps graphVersion to refetch.
  useEffect(() => {
    void page.fetchPage(0, 'reset')
    scrollRef.current?.scrollTo({ top: 0 })
  }, [page.fetchPage, graphVersion, status])

  useEffect(() => {
    return () => {
      onChips([])
      onSummary('')
    }
  }, [onChips, onSummary])
}
