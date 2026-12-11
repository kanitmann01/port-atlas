import { type ReactNode, useId } from 'react'
import { Button } from './Button.tsx'

export interface EmptyAction {
  label: string
  onClick?: (() => void) | undefined
  /** The action cannot run yet; the reason is said beside it, never hidden. */
  disabled?: boolean | undefined
  reason?: string | undefined
}

/**
 * The first-run state: what goes here, a short explanation, and exactly one
 * primary action. An unavailable action stays disabled and explains itself.
 * The build sentence sits above the explanation and the running job below it,
 * in the order the Port map has always shown them.
 */
export function FirstRunEmptyState({
  title,
  description,
  sentence,
  action,
  job,
}: {
  title: string
  description: string
  /** One line on the current build, above the explanation. */
  sentence?: string | undefined
  action?: EmptyAction | undefined
  /** A running job's progress, under the explanation. */
  job?: ReactNode | undefined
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
      {sentence === undefined ? null : (
        <p className="max-w-[52ch] text-body-sm text-text-2">{sentence}</p>
      )}
      <p className="max-w-[52ch] text-body-sm text-muted">{description}</p>
      {explained ? (
        <p id={reasonId} className="max-w-[52ch] text-body-sm text-muted">
          {action.reason}
        </p>
      ) : null}
      {job === undefined ? null : <div className="mt-2 grid justify-items-center">{job}</div>}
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
    </section>
  )
}
