import { type ReactNode, useId } from 'react'

export type StateTone = 'plain' | 'error'

/**
 * The layout every screen state shares: a bordered panel with a heading, a
 * short explanation and at most one primary action.
 */
export function StatePanel({
  title,
  children,
  actions,
  tone = 'plain',
  icon,
}: {
  title: string
  children?: ReactNode
  actions?: ReactNode
  tone?: StateTone
  icon?: ReactNode
}) {
  const headingId = useId()
  return (
    <section
      aria-labelledby={headingId}
      className={`grid min-h-[min(56vh,440px)] content-center justify-items-center gap-2 rounded-card border p-8 text-center ${
        tone === 'error' ? 'border-bad' : 'border-dashed border-rule-strong'
      }`}
    >
      {icon}
      <h2 id={headingId} className="text-title font-semibold text-text">
        {title}
      </h2>
      {children}
      {actions === undefined ? null : (
        <div className="mt-1 flex flex-wrap justify-center gap-2">{actions}</div>
      )}
    </section>
  )
}
