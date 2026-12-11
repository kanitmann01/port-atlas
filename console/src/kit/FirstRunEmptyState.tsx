import { type ReactNode, useId } from 'react'
import { Button } from './Button.tsx'

export interface EmptyAction {
  label: string
  onClick?: () => void
  /** The action cannot run yet; the reason is said beside it, never hidden. */
  disabled?: boolean
  reason?: string
}

/**
 * The first-run state: what goes here, a short explanation, and exactly one
 * primary action. An unavailable action stays disabled and explains itself.
 * Children render under the copy, for a running job or a build sentence.
 */
export function FirstRunEmptyState({
  title,
  description,
  action,
  children,
}: {
  title: string
  description: string
  action?: EmptyAction
  children?: ReactNode
}) {
  const headingId = useId()
  const reasonId = useId()
  const explained = action?.disabled === true && action.reason !== undefined
  return (
    <section
      aria-labelledby={headingId}
      className="grid min-h-[min(56vh,440px)] content-center justify-items-center gap-2 rounded-card border border-dashed border-rule-strong p-8 text-center"
    >
      <h2 id={headingId} className="text-title font-semibold text-text">
        {title}
      </h2>
      <p className="max-w-[52ch] text-body-sm text-muted">{description}</p>
      {children}
      {action === undefined ? null : (
        <div className="mt-1 flex flex-wrap justify-center gap-2">
          <Button
            variant="primary"
            onClick={action.onClick}
            disabled={action.disabled === true}
            aria-describedby={explained ? reasonId : undefined}
          >
            {action.label}
          </Button>
        </div>
      )}
      {explained ? (
        <p id={reasonId} className="max-w-[52ch] text-body-sm text-muted">
          {action.reason}
        </p>
      ) : null}
    </section>
  )
}
