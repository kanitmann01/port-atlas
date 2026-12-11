import { useId } from 'react'
import { Button } from './Button.tsx'

/**
 * The no-results state: what was filtered out, and one action that clears it.
 * It never says only "no results"; the description names the filters.
 */
export function NoResultsEmptyState({
  title,
  description,
  onClear,
  clearLabel = 'Clear filters',
}: {
  title: string
  description: string
  onClear(): void
  clearLabel?: string
}) {
  const headingId = useId()
  return (
    <section
      aria-labelledby={headingId}
      className="grid min-h-[min(56vh,440px)] content-center justify-items-center gap-2 rounded-card border border-dashed border-rule-strong p-8 text-center"
    >
      <h2 id={headingId} className="text-title font-semibold text-text">
        {title}
      </h2>
      <p className="max-w-[52ch] text-body-sm text-muted">{description}</p>
      <div className="mt-1 flex flex-wrap justify-center gap-2">
        <Button onClick={onClear}>{clearLabel}</Button>
      </div>
    </section>
  )
}
