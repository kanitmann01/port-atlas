import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import type { ApiClient } from './api/client.ts'
import { ConsoleShell, type ConsoleShellProps } from './shell/ConsoleShell.tsx'
import { type Density, loadDensity, saveDensity } from './shell/density.ts'
import { DESTINATION_IDS, type DestinationId } from './shell/destination-ids.ts'
import { destinationById } from './shell/destinations.tsx'
import type {
  FilterChip,
  FocusRecord,
  ScreenKeyHandler,
  ScreenProps,
} from './shell/screen-props.ts'
import type { SearchResult } from './shell/search.ts'
import {
  parseUrlState,
  patchUrlParams,
  type UrlParams,
  urlSearchString,
} from './shell/url-state.ts'
import { type ConsoleData, useConsoleData } from './shell/use-console-data.ts'
import { type Peek, usePeek } from './shell/use-peek.ts'
import { useShellKeys } from './shell/use-shell-keys.ts'

export interface AppProps {
  api: ApiClient
  /** How often a running job is polled; tests shorten it. */
  jobPollMs?: number
}

/** The density of each destination, read once from what the owner last chose. */
function useViewDensity(destination: DestinationId): {
  density: Density
  setDensity(tier: Density): void
} {
  const [densities, setDensities] = useState<Record<DestinationId, Density>>(() => {
    const stored = {} as Record<DestinationId, Density>
    for (const id of DESTINATION_IDS) stored[id] = loadDensity(id)
    return stored
  })
  const density = densities[destination]
  const setDensity = (tier: Density): void => {
    setDensities((current) => ({ ...current, [destination]: tier }))
    saveDensity(destination, tier)
  }
  return { density, setDensity }
}

/** The link this console opened with, read once (ticket 21). */
function initialUrlState(): { destination: DestinationId; params: UrlParams; notices: string[] } {
  if (typeof window === 'undefined') {
    return { destination: 'overview', params: {}, notices: [] }
  }
  return parseUrlState(window.location.search)
}

/** Copy text without a clipboard permission prompt where the browser offers one. */
async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText !== undefined) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      return false
    }
  }
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false
  const area = document.createElement('textarea')
  area.value = text
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    area.remove()
  }
}

interface ScreenPropsInput {
  api: ApiClient
  data: ConsoleData
  peek: Peek
  density: Density
  destination: DestinationId
  goTo(destination: DestinationId): void
  onOpenProof(itemId: string): void
  keyHandler: RefObject<ScreenKeyHandler | null>
  setSummary: (summary: string) => void
  setChips: (chips: FilterChip[]) => void
  urlParams: UrlParams
  onUrlParams(patch: Partial<Record<keyof UrlParams, string | null>>): void
  onFocusRecord(record: FocusRecord | null): void
  onRefreshCounts(): Promise<void>
  focusedNodeId: string | null
}

/** Everything a screen receives, assembled in one place. */
function screenPropsFor(input: ScreenPropsInput): ScreenProps {
  return {
    api: input.api,
    status: input.data.status,
    statusError: input.data.statusError,
    onRetryStatus: () => void input.data.refreshStatus(),
    job: input.data.job,
    startBuild: input.data.startBuild,
    startSync: input.data.startSync,
    onTrackJob: input.data.trackJob,
    keyHandler: input.keyHandler,
    onPeek: input.peek.togglePeek,
    onOpen: input.peek.openFocused,
    onOpenProof: input.onOpenProof,
    graphVersion: input.data.graphVersion,
    destination: input.destination,
    onNavigate: input.goTo,
    density: input.density,
    onSummary: input.setSummary,
    onChips: input.setChips,
    urlParams: input.urlParams,
    onUrlParams: input.onUrlParams,
    onFocusRecord: input.onFocusRecord,
    onRefreshCounts: input.onRefreshCounts,
    focusedNodeId: input.focusedNodeId,
  }
}

/**
 * The console shell: rail, top bar, work area, peek and status line. It holds
 * the navigation, the shared build job and the overlays; each screen owns its
 * own view state and registers its list keys with the shell.
 *
 * URL state (ticket 21): the destination and the touched screens' filters,
 * paging and focused record live in the query string (see url-state.ts).
 * Opening a link restores that view; an invalid value falls back with an
 * inline note. Navigation remounts the screen (viewKey) seeded from the
 * params, and the screen writes its keys back as they change.
 */
export function App({ api, jobPollMs = 500 }: AppProps) {
  const [initial] = useState(initialUrlState)
  const [destination, setDestination] = useState<DestinationId>(initial.destination)
  const [urlParams, setUrlParams] = useState<UrlParams>(initial.params)
  const [urlNotices, setUrlNotices] = useState<string[]>(initial.notices)
  // A map focus link opens its node page once the node is confirmed to exist.
  const [pendingNodeFocus, setPendingNodeFocus] = useState<string | null>(() =>
    initial.destination === 'map' && initial.params.focus !== undefined
      ? initial.params.focus
      : null,
  )
  const [viewKey, setViewKey] = useState(0)
  // The proof detail route (ticket #96): a full-screen route container in
  // the work area for one item, opened from Board cards (and Items later).
  const [proofItemId, setProofItemId] = useState<string | null>(null)
  const openProof = useCallback((itemId: string) => {
    setProofItemId(itemId)
    setChips([])
    setSummary('')
  }, [])
  const [chips, setChips] = useState<FilterChip[]>([])
  const [summary, setSummary] = useState('')
  const [focusedRecord, setFocusedRecord] = useState<FocusRecord | null>(null)
  const focusedRef = useRef<FocusRecord | null>(null)
  const keyHandler = useRef<ScreenKeyHandler | null>(null)
  const data = useConsoleData(api, jobPollMs)
  const peek = usePeek(api)
  const { close, openFocusedDetail } = peek

  // Resolve a deep-linked map focus: a real node opens its detail page
  // directly; a stale or unknown id clears the focus and explains the
  // fallback inline instead of showing an error page.
  useEffect(() => {
    if (pendingNodeFocus === null) return
    const id = pendingNodeFocus
    let cancelled = false
    void (async () => {
      try {
        const detail = await api.node(id)
        if (cancelled) return
        setPendingNodeFocus(null)
        openFocusedDetail(detail)
      } catch {
        if (cancelled) return
        setPendingNodeFocus(null)
        setUrlParams((current) => patchUrlParams(current, { focus: null }))
        setUrlNotices((current) => [
          ...current,
          `The linked node ${id} is not in this graph, so the Port map list is shown instead.`,
        ])
      }
    })()
    return () => {
      cancelled = true
    }
  }, [api, openFocusedDetail, pendingNodeFocus])

  const reportFocus = useCallback((record: FocusRecord | null): void => {
    const current = focusedRef.current
    if (
      current?.id === record?.id &&
      current?.kind === record?.kind &&
      current?.label === record?.label
    ) {
      return
    }
    focusedRef.current = record
    setFocusedRecord(record)
  }, [])

  const goTo = useCallback(
    (next: DestinationId, params?: Partial<Record<keyof UrlParams, string | null>>) => {
      setDestination(next)
      setUrlParams(params === undefined ? {} : patchUrlParams({}, params))
      setViewKey((value) => value + 1)
      setProofItemId(null)
      setPendingNodeFocus(null)
      setChips([])
      setSummary('')
      focusedRef.current = null
      setFocusedRecord(null)
      close()
    },
    [close],
  )

  // Keep the address bar saying the view on screen, without a navigation.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const search = urlSearchString(destination, urlParams)
    if (window.location.search !== search) {
      window.history.replaceState(null, '', `${window.location.pathname}${search}`)
    }
  }, [destination, urlParams])

  // Back and forward restore the linked view the same way a fresh open does.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onPopState = (): void => {
      const parsed = parseUrlState(window.location.search)
      setDestination(parsed.destination)
      setUrlParams(parsed.params)
      setUrlNotices(parsed.notices)
      setViewKey((value) => value + 1)
      setProofItemId(null)
      setPendingNodeFocus(
        parsed.destination === 'map' && parsed.params.focus !== undefined
          ? parsed.params.focus
          : null,
      )
      focusedRef.current = null
      setFocusedRecord(null)
      close()
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [close])

  const onUrlParams = useCallback(
    (patch: Partial<Record<keyof UrlParams, string | null>>): void => {
      setUrlParams((current) => patchUrlParams(current, patch))
    },
    [],
  )

  const openRecord = useCallback(
    (record: FocusRecord): void => {
      if (record.kind === 'item') {
        goTo('items', { focus: record.id })
        openProof(record.id)
      } else if (record.kind === 'node') {
        goTo('map', { focus: record.id })
        peek.openFocused(record.id)
      } else if (record.kind === 'ticket') {
        goTo('tickets', { focus: record.id })
      } else {
        goTo('runs', { focus: record.id })
      }
    },
    [goTo, openProof, peek],
  )

  const peekRecord = useCallback(
    (record: FocusRecord): void => {
      if (record.kind === 'node') {
        goTo('map', { focus: record.id })
        peek.togglePeek(record.id)
      } else {
        openRecord(record)
      }
    },
    [goTo, openRecord, peek],
  )

  const copyRecordLink = useCallback(async (record: FocusRecord): Promise<boolean> => {
    if (typeof window === 'undefined') return false
    const search = urlSearchString(record.destination, { focus: record.id })
    return copyText(`${window.location.origin}${window.location.pathname}${search}`)
  }, [])

  const onSearchSelect = useCallback(
    (result: SearchResult): void => {
      openRecord({
        kind: result.kind,
        id: result.id,
        label: result.label,
        destination:
          result.kind === 'item'
            ? 'items'
            : result.kind === 'ticket'
              ? 'tickets'
              : result.kind === 'run'
                ? 'runs'
                : 'map',
      })
    },
    [openRecord],
  )

  const keys = useShellKeys({ peek, goTo, keyHandler })
  const { density, setDensity } = useViewDensity(destination)
  const shell: ConsoleShellProps = {
    destination,
    data,
    peek,
    keys,
    density,
    setDensity,
    summary,
    chips,
    goTo,
    proofItemId,
    onCloseProof: () => setProofItemId(null),
    screen: destinationById(destination).component,
    screenProps: screenPropsFor({
      api,
      data,
      peek,
      density,
      destination,
      goTo,
      onOpenProof: openProof,
      keyHandler,
      setSummary,
      setChips,
      urlParams,
      onUrlParams,
      onFocusRecord: reportFocus,
      onRefreshCounts: data.refreshCounts,
      focusedNodeId: peek.focused?.id ?? pendingNodeFocus,
    }),
    api,
    focusedRecord:
      proofItemId === null && peek.focused !== null
        ? {
            kind: 'node',
            id: peek.focused.id,
            label: peek.focused.detail?.node.label ?? peek.focused.id,
            destination: 'map',
          }
        : focusedRecord,
    onOpenRecord: openRecord,
    onPeekRecord: peekRecord,
    onCopyLink: copyRecordLink,
    onSearchSelect,
    viewKey,
    urlNotice: urlNotices.length === 0 ? null : urlNotices.join(' '),
    onDismissUrlNotice: () => setUrlNotices([]),
  }
  return <ConsoleShell {...shell} />
}
