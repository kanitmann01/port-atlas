import { useId } from 'react'
import type { ApiError } from '../api/client.ts'
import { Button } from './Button.tsx'
import { Icon } from './Icon.tsx'

/**
 * The error state every screen carries: the code, what failed, why, what to
 * do, what was preserved, and one Retry loading action. A retry in flight
 * keeps the action visible but busy.
 */
export function ErrorPanel({
  error,
  onRetry,
  title = 'This view did not load',
  retrying = false,
}: {
  error: ApiError
  onRetry(): void
  title?: string
  retrying?: boolean
}) {
  const headingId = useId()
  return (
    <section
      aria-labelledby={headingId}
      className="grid min-h-[min(56vh,440px)] content-center justify-items-center gap-2 rounded-card border border-bad p-8 text-center"
    >
      <Icon name="alert" className="h-6 w-6 text-bad" />
      <h2 id={headingId} className="text-title font-semibold text-text">
        {title}
      </h2>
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
      <div className="mt-1 flex flex-wrap justify-center gap-2">
        <Button onClick={onRetry} pending={retrying}>
          Retry loading
        </Button>
      </div>
    </section>
  )
}
