import type { ScreenProps } from '../shell/screen-props.ts'
import { FirstRunScreen } from './FirstRunScreen.tsx'

/** The flows destination: its real screen arrives with a later ticket. */
export function FlowsScreen({ status, job, startBuild, onNavigate }: ScreenProps) {
  return (
    <FirstRunScreen
      screen="flows"
      status={status}
      job={job}
      startBuild={startBuild}
      onNavigate={onNavigate}
    />
  )
}
