import type { ScreenProps } from '../shell/screen-props.ts'
import { FirstRunScreen } from './FirstRunScreen.tsx'

/** The items destination: its real screen arrives with a later ticket. */
export function ItemsScreen({ status, job, startBuild, onNavigate }: ScreenProps) {
  return (
    <FirstRunScreen
      screen="items"
      status={status}
      job={job}
      startBuild={startBuild}
      onNavigate={onNavigate}
    />
  )
}
