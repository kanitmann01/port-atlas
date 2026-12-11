import type { ReactNode } from 'react'

/** A short fact in a bordered pill: a kind, a repository, a provenance label. */
export function Chip({ children, muted = false }: { children: ReactNode; muted?: boolean }) {
  return (
    <span
      className={`inline-flex items-center gap-1 min-h-5 px-1.5 border rounded-pill text-caption whitespace-nowrap ${
        muted ? 'border-rule text-muted' : 'border-rule-strong text-text-2'
      }`}
    >
      {children}
    </span>
  )
}
