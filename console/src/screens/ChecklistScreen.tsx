import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import type { ScreenProps } from '../shell/screen-props.ts'
import { ChecklistBrowser } from './ChecklistBrowser.tsx'

/**
 * The checklist destination (ticket #74): the workspace status gate, then
 * the real editable checklist. The checklist store is independent of the
 * graph build, so there is no build gate here: its own first-run state is
 * the empty checklist with the add-entry form.
 */
export function ChecklistScreen(props: ScreenProps) {
  const { status, statusError, onRetryStatus } = props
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
  return <ChecklistBrowser {...props} />
}
