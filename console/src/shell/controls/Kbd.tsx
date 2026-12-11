import type { ReactNode } from 'react'

/** A key or chord rendered as a key cap. */
export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex items-center rounded-inner border border-rule-strong px-1.5 py-px font-mono text-caption text-text-2">
      {children}
    </kbd>
  )
}
