import type { ReactNode } from 'react'
import { Icon } from './Icon.tsx'

/**
 * A short fact in a bordered pill: a kind, a repository, a provenance label.
 * With `onRemove` it becomes the filter chip: the same pill plus a named
 * remove action whose target is the 24px floor.
 */
export function Chip({
  children,
  muted = false,
  onRemove,
  removeLabel,
}: {
  children: ReactNode
  muted?: boolean
  onRemove?: (() => void) | undefined
  removeLabel?: string | undefined
}) {
  return (
    <span
      className={`inline-flex items-center gap-1 border rounded-pill text-caption whitespace-nowrap ${
        onRemove === undefined ? 'min-h-5 px-1.5' : 'min-h-6 pl-2 pr-1'
      } ${muted ? 'border-rule text-muted' : 'border-rule-strong text-text-2'}`}
    >
      {children}
      {onRemove === undefined ? null : (
        <button
          type="button"
          onClick={onRemove}
          aria-label={removeLabel}
          className="inline-flex h-6 w-6 items-center justify-center rounded-pill text-muted hover:bg-surface-3 hover:text-text"
        >
          <Icon name="close" className="h-3 w-3" />
        </button>
      )}
    </span>
  )
}
