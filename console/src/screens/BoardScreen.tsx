import type { ScreenProps } from '../shell/screen-props.ts'
import { FirstRunScreen } from './FirstRunScreen.tsx'

/** The board destination: its real screen arrives with a later ticket. */
export function BoardScreen({ status, job, startBuild, onNavigate }: ScreenProps) {
  return (
    <FirstRunScreen
      screen="board"
      status={status}
      job={job}
      startBuild={startBuild}
      onNavigate={onNavigate}
    />
  )
}
