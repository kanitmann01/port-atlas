import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import type { ScreenProps } from '../shell/screen-props.ts'
import { FirstRunScreen } from './FirstRunScreen.tsx'
import { ItemsBrowser } from './ItemsBrowser.tsx'

/**
 * The items destination: the workspace status gate, the first-run state
 * when no build exists (Build the graph, D10 exit in ticket #98), or the
 * dense work queue once there is one. The built-but-empty state is the
 * browser's, because only its read knows the registry is empty.
 */
export function ItemsScreen(props: ScreenProps) {
  const { status, statusError, onRetryStatus, job, startBuild, onNavigate } = props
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
          screen="items"
          status={status}
          job={job}
          startBuild={startBuild}
          onNavigate={onNavigate}
        />
      </div>
    )
  }
  return <ItemsBrowser {...props} />
}
