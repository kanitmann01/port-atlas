import type { ApiError } from '../api/client.ts'
import { Button } from './controls/Button.tsx'
import { Icon } from './controls/Icon.tsx'
import { StatePanel } from './StatePanel.tsx'

/**
 * The error state every screen carries: the code, what failed, why, what to
 * do, what was preserved, and one Retry loading action.
 */
export function ErrorPanel({
  error,
  onRetry,
  title = 'This view did not load',
}: {
  error: ApiError
  onRetry(): void
  title?: string
}) {
  return (
    <StatePanel
      title={title}
      tone="error"
      icon={<Icon name="alert" className="h-6 w-6 text-bad" />}
      actions={<Button onClick={onRetry}>Retry loading</Button>}
    >
      <p className="max-w-[52ch] text-body-sm text-text-2">{error.message}</p>
      {error.why === undefined ? null : (
        <p className="max-w-[52ch] text-body-sm text-muted">Why: {error.why}</p>
      )}
      {error.fix === undefined ? null : (
        <p className="max-w-[52ch] text-body-sm text-muted">What to do: {error.fix}</p>
      )}
      {error.preserved === undefined ? null : (
        <p className="max-w-[52ch] text-body-sm text-muted">Preserved: {error.preserved}</p>
      )}
      <p className="font-mono text-body-sm text-text">{error.code}</p>
    </StatePanel>
  )
}
