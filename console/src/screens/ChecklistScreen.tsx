import type { ScreenProps } from '../shell/screen-props.ts'
import { FirstRunScreen } from './FirstRunScreen.tsx'

/** The checklist destination: its real screen arrives with a later ticket. */
export function ChecklistScreen({ status, job, startBuild, onNavigate }: ScreenProps) {
  return (
    <FirstRunScreen
      screen="checklist"
      status={status}
      job={job}
      startBuild={startBuild}
      onNavigate={onNavigate}
    />
  )
}
