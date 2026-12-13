import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import type { ScreenProps } from '../shell/screen-props.ts'
import { FirstRunScreen } from './FirstRunScreen.tsx'
import { TicketsBrowser } from './TicketsBrowser.tsx'

/**
 * The tickets destination: the workspace status gate, the first-run state
 * when no build exists (its one action starts the sync, ticket #15), or
 * the read-only ledger once there is one. The built-but-empty state is
 * the browser's, because only its read knows the sync store holds no
 * tickets; it carries the same sync action.
 */
export function TicketsScreen(props: ScreenProps) {
  const { status, statusError, onRetryStatus, job, startBuild, startSync, onNavigate } = props
  if (status === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        {statusError === null ? (
          <Skeleton rows={10} label="Loading the workspace status" />
        ) : (
          <ErrorPanel
            error={statusError}
            onRetry={onRetryStatus}
            title="The workspace status did not load"
          />
        )}
      </div>
    )
  }
  if (status.build === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <FirstRunScreen
          screen="tickets"
          status={status}
          job={job}
          startBuild={startBuild}
          startSync={startSync}
          onNavigate={onNavigate}
        />
      </div>
    )
  }
  return <TicketsBrowser {...props} />
}
