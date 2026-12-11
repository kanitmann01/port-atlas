import type { ScreenProps } from '../shell/screen-props.ts'
import { FirstRunScreen } from './FirstRunScreen.tsx'

/** The overview destination: its real screen arrives with a later ticket. */
export function OverviewScreen({ status, job, startBuild, onNavigate }: ScreenProps) {
  return (
    <FirstRunScreen
      screen="overview"
      status={status}
      job={job}
      startBuild={startBuild}
      onNavigate={onNavigate}
    />
  )
}
