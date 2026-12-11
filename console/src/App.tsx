import { type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState } from 'react'
import type { ApiClient, ApiError } from './api/client.ts'
import { isTerminal, type Job, type StatusReport } from './api/types.ts'
import { NodePage } from './screens/NodePage.tsx'
import { type Density, loadDensity, saveDensity } from './shell/density.ts'
import { DESTINATION_IDS, type DestinationId } from './shell/destination-ids.ts'
import { destinationById } from './shell/destinations.tsx'
import { HelpOverlay } from './shell/HelpOverlay.tsx'
import { resolveKey } from './shell/keys.ts'
import { Palette } from './shell/Palette.tsx'
import { PeekPanel, type PeekState } from './shell/PeekPanel.tsx'
import { Rail } from './shell/Rail.tsx'
import { StaleBanner } from './shell/StaleBanner.tsx'
import { StatusLine } from './shell/StatusLine.tsx'
import type { FilterChip, ScreenKeyHandler, ScreenProps } from './shell/screen-props.ts'
import { TopBar, type ViewTab } from './shell/TopBar.tsx'

export interface AppProps {
  api: ApiClient
  /** How often a running job is polled; tests shorten it. */
  jobPollMs?: number
}

/** The sync state until issue #15 adds GitHub sync. */
const SYNC_LABEL = 'No sync yet'

function failedStartJob(error: ApiError): Job {
  const at = new Date().toISOString()
  return {
    id: 'build-not-started',
    name: 'Build graph',
    type: 'build',
    state: 'failed',
    startedBy: 'console',
    done: 0,
    total: null,
    phase: null,
    createdAt: at,
    startedAt: at,
    endedAt: at,
    error: {
      code: error.code,
      message: error.message,
      ...(error.why === undefined ? {} : { why: error.why }),
      ...(error.fix === undefined ? {} : { fix: error.fix }),
      ...(error.preserved === undefined ? {} : { preserved: error.preserved }),
    },
    preserved: error.preserved ?? null,
  }
}

/**
 * The console shell: rail, top bar, work area, peek and status line. It holds
 * the navigation, the shared build job and the overlays; each screen owns its
 * own view state and registers its list keys with the shell.
 */
export function App({ api, jobPollMs = 500 }: AppProps) {
  const [destination, setDestination] = useState<DestinationId>('overview')
  const [chips, setChips] = useState<FilterChip[]>([])
  const [densities, setDensities] = useState<Record<DestinationId, Density>>(() => {
    const stored = {} as Record<DestinationId, Density>
    for (const id of DESTINATION_IDS) stored[id] = loadDensity(id)
    return stored
  })
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const [chordPending, setChordPending] = useState(false)
  const [status, setStatus] = useState<StatusReport | null>(null)
  const [statusError, setStatusError] = useState<ApiError | null>(null)
  const [counts, setCounts] = useState<Record<string, number | null>>({})
  const [job, setJob] = useState<Job | null>(null)
  const [graphVersion, setGraphVersion] = useState(0)
  const [peek, setPeek] = useState<PeekState | null>(null)
  const [focused, setFocused] = useState<PeekState | null>(null)
  const [summary, setSummary] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const keyHandler = useRef<ScreenKeyHandler | null>(null)
  const chordTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const refreshStatus = useCallback(async () => {
    try {
      const report = await api.status()
      setStatus(report)
      setStatusError(null)
      if (report.job !== null) setJob((current) => current ?? report.job)
    } catch (error) {
      setStatusError(error as ApiError)
    }
  }, [api])

  const refreshCounts = useCallback(async () => {
    try {
      const body = await api.counts()
      setCounts(body.counts)
    } catch {
      // The rail keeps its last counts; the next refresh fills them again.
    }
  }, [api])

  useEffect(() => {
    void refreshStatus()
    void refreshCounts()
  }, [refreshStatus, refreshCounts])

  // Staleness is read at load, when a job ends and when the window regains focus.
  useEffect(() => {
    const onFocus = (): void => {
      void refreshStatus()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshStatus])

  // Poll the running job; the last answer is the result everywhere on screen.
  useEffect(() => {
    if (job === null || isTerminal(job.state)) return
    let cancelled = false
    const timer = setTimeout(async () => {
      try {
        const next = await api.job(job.id)
        if (cancelled) return
        setJob(next)
        if (isTerminal(next.state)) {
          setGraphVersion((version) => version + 1)
          void refreshStatus()
          void refreshCounts()
        }
      } catch {
        // A transient read failure leaves the job as it was; the next tick retries.
      }
    }, jobPollMs)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [job, api, jobPollMs, refreshStatus, refreshCounts])

  // The tray needs a clock only while a job is running.
  useEffect(() => {
    if (job === null || isTerminal(job.state)) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [job])

  const startBuild = useCallback(() => {
    void (async () => {
      try {
        setJob(await api.startBuild())
      } catch (error) {
        setJob(failedStartJob(error as ApiError))
      }
    })()
  }, [api])

  const goTo = useCallback((next: DestinationId) => {
    setDestination(next)
    setFocused(null)
    setPeek(null)
    setSummary('')
    setChips([])
  }, [])

  const fetchNode = useCallback(
    async (id: string, set: Dispatch<SetStateAction<PeekState | null>>) => {
      set({ id, detail: null, error: null })
      try {
        const detail = await api.node(id)
        set((current) => (current?.id === id ? { id, detail, error: null } : current))
      } catch (error) {
        set((current) =>
          current?.id === id ? { id, detail: null, error: error as ApiError } : current,
        )
      }
    },
    [api],
  )

  const togglePeek = useCallback(
    (id: string) => {
      if (peek?.id === id) {
        setPeek(null)
        return
      }
      void fetchNode(id, setPeek)
    },
    [peek?.id, fetchNode],
  )

  const openFocused = useCallback(
    (id: string) => {
      setPeek(null)
      void fetchNode(id, setFocused)
    },
    [fetchNode],
  )

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null
      const typing =
        target !== null &&
        (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)
      const action = resolveKey(
        { key: event.key, ctrlKey: event.ctrlKey, metaKey: event.metaKey },
        { chordPending, typing, overlayOpen: paletteOpen || helpOpen },
      )
      switch (action.type) {
        case 'none':
          return
        case 'palette':
          event.preventDefault()
          setPaletteOpen((open) => !open)
          setHelpOpen(false)
          return
        case 'escape':
          event.preventDefault()
          if (paletteOpen) setPaletteOpen(false)
          else if (helpOpen) setHelpOpen(false)
          else if (peek !== null) setPeek(null)
          else if (focused !== null) setFocused(null)
          else setChordPending(false)
          return
        case 'help':
          event.preventDefault()
          setHelpOpen((open) => !open)
          setPaletteOpen(false)
          return
        case 'chord':
          event.preventDefault()
          setChordPending(true)
          if (chordTimer.current !== null) clearTimeout(chordTimer.current)
          chordTimer.current = setTimeout(() => setChordPending(false), 1500)
          return
        case 'navigate':
          event.preventDefault()
          setChordPending(false)
          goTo(action.destination)
          return
        case 'move':
          event.preventDefault()
          keyHandler.current?.move(action.delta)
          return
        case 'peek':
          event.preventDefault()
          keyHandler.current?.peek()
          return
        case 'open':
          event.preventDefault()
          keyHandler.current?.open()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [chordPending, paletteOpen, helpOpen, peek, focused, goTo])

  const density = densities[destination]
  const setDensity = (tier: Density): void => {
    setDensities((current) => ({ ...current, [destination]: tier }))
    saveDensity(destination, tier)
  }
  const onSummary = useCallback((text: string) => setSummary(text), [])
  const onChips = useCallback((next: FilterChip[]) => setChips(next), [])

  const tabs: ViewTab[] = []

  const screenProps: ScreenProps = {
    api,
    status,
    statusError,
    onRetryStatus: () => void refreshStatus(),
    job,
    startBuild,
    keyHandler,
    onPeek: togglePeek,
    onOpen: openFocused,
    graphVersion,
    destination,
    onNavigate: goTo,
    density,
    onSummary,
    onChips,
  }
  const activeMeta = destinationById(destination)
  const ActiveScreen = activeMeta.component

  return (
    <div className="grid h-screen min-h-0 grid-cols-[232px_minmax(0,1fr)] overflow-hidden bg-canvas text-text max-[1000px]:grid-cols-[64px_minmax(0,1fr)]">
      <Rail current={destination} counts={counts} onNavigate={goTo} />
      <div className="grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)_auto]">
        <TopBar
          destination={activeMeta}
          chips={chips}
          tabs={tabs}
          syncLabel={SYNC_LABEL}
          onOpenPalette={() => setPaletteOpen(true)}
        />
        <div className="relative flex min-h-0 min-w-0">
          <main
            data-density={density === 'default' ? undefined : density}
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          >
            <div className="min-h-0 flex-1 overflow-auto">
              {status === null ? null : (
                <StaleBanner status={status} job={job} onRebuild={startBuild} />
              )}
              {focused !== null ? (
                <NodePage
                  detail={focused.detail}
                  error={focused.error}
                  onBack={() => setFocused(null)}
                  onOpen={openFocused}
                  onRetry={() => void fetchNode(focused.id, setFocused)}
                />
              ) : (
                <ActiveScreen {...screenProps} />
              )}
            </div>
          </main>
          {peek === null ? null : (
            <PeekPanel
              state={peek}
              onClose={() => setPeek(null)}
              onOpen={(id) => void fetchNode(id, setPeek)}
              onRetry={() => void fetchNode(peek.id, setPeek)}
              onPromote={() => openFocused(peek.id)}
            />
          )}
        </div>
        <StatusLine
          summary={summary}
          job={job}
          now={now}
          density={density}
          onDensity={setDensity}
          onHelp={() => setHelpOpen(true)}
          onOpenRuns={() => goTo('runs')}
        />
      </div>
      <Palette open={paletteOpen} onClose={() => setPaletteOpen(false)} onNavigate={goTo} />
      <HelpOverlay open={helpOpen} onClose={() => setHelpOpen(false)} />
    </div>
  )
}
