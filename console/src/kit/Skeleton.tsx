/** Stable keys for placeholder rows: they carry no data identity. */
const ROW_KEYS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n'] as const

/**
 * A loading placeholder shaped like the list it stands in for. Each row is
 * exactly one row tall at the active density, because the tier owns --row-h.
 */
export function Skeleton({ rows = 8, label }: { rows?: number; label: string }) {
  return (
    <div role="status" aria-label={label} className="flex flex-col gap-2">
      <span className="sr-only">{label}</span>
      <span className="block h-8 w-full rounded-inner bg-surface-3 motion-safe:animate-pulse" />
      {ROW_KEYS.slice(0, rows).map((key) => (
        <span
          key={key}
          className="block h-[var(--row-h)] w-full rounded-inner bg-surface-3 motion-safe:animate-pulse"
        />
      ))}
    </div>
  )
}
