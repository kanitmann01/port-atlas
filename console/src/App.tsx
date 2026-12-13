import { type RefObject, useCallback, useRef, useState } from 'react'
import type { ApiClient } from './api/client.ts'
import { ConsoleShell, type ConsoleShellProps } from './shell/ConsoleShell.tsx'
import { type Density, loadDensity, saveDensity } from './shell/density.ts'
import { DESTINATION_IDS, type DestinationId } from './shell/destination-ids.ts'
import { destinationById } from './shell/destinations.tsx'
import type { FilterChip, ScreenKeyHandler, ScreenProps } from './shell/screen-props.ts'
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
  }
}

/**
 * The console shell: rail, top bar, work area, peek and status line. It holds
 * the navigation, the shared build job and the overlays; each screen owns its
 * own view state and registers its list keys with the shell.
 */
export function App({ api, jobPollMs = 500 }: AppProps) {
  const [destination, setDestination] = useState<DestinationId>('overview')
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
  const keyHandler = useRef<ScreenKeyHandler | null>(null)
  const data = useConsoleData(api, jobPollMs)
  const peek = usePeek(api)
  const { close } = peek
  const goTo = useCallback(
    (next: DestinationId) => {
      setDestination(next)
      setProofItemId(null)
      setChips([])
      setSummary('')
      close()
    },
    [close],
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
    }),
  }
  return <ConsoleShell {...shell} />
}
