import type { ComponentType } from 'react'
import type { Density } from './density.ts'
import type { DestinationId } from './destination-ids.ts'
import { destinationById } from './destinations.tsx'
import { HelpOverlay } from './HelpOverlay.tsx'
import { Palette } from './Palette.tsx'
import { Rail } from './Rail.tsx'
import { StatusLine } from './StatusLine.tsx'
import type { FilterChip, ScreenProps } from './screen-props.ts'
import { TopBar } from './TopBar.tsx'
import type { ConsoleData } from './use-console-data.ts'
import type { Peek } from './use-peek.ts'
import type { ShellKeys } from './use-shell-keys.ts'
import { WorkArea } from './WorkArea.tsx'

export interface ConsoleShellProps {
  destination: DestinationId
  data: ConsoleData
  peek: Peek
  keys: ShellKeys
  density: Density
  setDensity(tier: Density): void
  summary: string
  chips: FilterChip[]
  goTo(destination: DestinationId): void
  /** The proof detail full-screen route item, or null at a destination. */
  proofItemId: string | null
  onCloseProof(): void
  screen: ComponentType<ScreenProps>
  screenProps: ScreenProps
}

/** The shell's layout: rail, top bar, work area, status line and the two overlays. */
export function ConsoleShell(props: ConsoleShellProps) {
  const { destination, data, peek, keys, density, setDensity, summary, chips, goTo } = props
  const { screen: ActiveScreen, screenProps } = props
  return (
    <div className="grid h-screen min-h-0 grid-cols-[232px_minmax(0,1fr)] overflow-hidden bg-canvas text-text max-[1000px]:grid-cols-[64px_minmax(0,1fr)]">
      <Rail
        current={destination}
        counts={data.counts}
        onNavigate={goTo}
        pairLabel={pairLabel(data.status?.repositories ?? [])}
      />
      <div className="grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)_auto]">
        <TopBar
          destination={destinationById(destination)}
          chips={chips}
          tabs={[]}
          syncLabel="No sync yet"
          onOpenPalette={keys.openPalette}
        />
        <WorkArea
          screen={ActiveScreen}
          screenProps={screenProps}
          status={data.status}
          job={data.job}
          startBuild={data.startBuild}
          density={density}
          peek={peek}
          proofItemId={props.proofItemId}
          onCloseProof={props.onCloseProof}
        />
        <StatusLine
          summary={summary}
          job={data.job}
          now={data.now}
          density={density}
          onDensity={setDensity}
          onHelp={keys.openHelp}
          onOpenRuns={() => goTo('runs')}
        />
      </div>
      <Palette open={keys.paletteOpen} onClose={keys.closePalette} onNavigate={goTo} />
      <HelpOverlay open={keys.helpOpen} onClose={keys.closeHelp} />
    </div>
  )
}

/** The rail pair label from status repositories, or undefined until both roles report. */
function pairLabel(repositories: readonly { name: string; role: string }[]): string | undefined {
  const source = repositories.find((repository) => repository.role === 'source')?.name
  const target = repositories.find((repository) => repository.role === 'target')?.name
  return source === undefined || target === undefined ? undefined : `${source} to ${target}`
}
