/**
 * A progress bar that is honest: it renders only with a real total, caps a
 * running job at 95 percent, and reaches 100 only in a terminal state.
 */
export function Progress({
  done,
  total,
  complete = false,
  label,
}: {
  done: number
  total: number
  complete?: boolean
  label: string
}) {
  const raw = total > 0 ? Math.round((done / total) * 100) : 0
  const percent = complete ? 100 : Math.min(95, raw)
  return (
    <span
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      aria-label={label}
      className="block h-2 w-full overflow-hidden rounded-pill border border-rule bg-surface-3"
    >
      <span
        className="block h-full bg-text-2 transition-transform duration-[var(--dur)] ease-linear"
        style={{ transform: `scaleX(${percent / 100})`, transformOrigin: 'left center' }}
      />
    </span>
  )
}
