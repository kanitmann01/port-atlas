import type { ReactNode } from 'react'
import type { Parity } from '../../../src/shared/contracts.ts'

export const PARITY_LABELS = {
  none: 'None',
  partial: 'Partial',
  full: 'Full',
  replaced: 'Replaced',
} satisfies Record<Parity, string>

/** One distinct 12px shape per parity: an outlined square, filled in stages. */
const SHAPES: Record<Parity, ReactNode> = {
  none: <rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1" />,
  partial: (
    <>
      <rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1" />
      <path d="M6 2.2v7.6H2.2V2.2z" fill="currentColor" stroke="none" />
    </>
  ),
  full: <rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1" fill="currentColor" />,
  replaced: (
    <>
      <rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1" />
      <path d="M4.3 4.3l3.4 3.4M7.7 4.3L4.3 7.7" />
    </>
  ),
}

/** How completely a port item is covered: its word plus its own shape. */
export function ParityBadge({ parity }: { parity: Parity }) {
  return (
    <span
      data-parity={parity}
      className="inline-flex min-h-5 items-center gap-1 rounded-pill border border-rule px-1.5 text-caption whitespace-nowrap text-text-2"
    >
      <svg
        viewBox="0 0 12 12"
        aria-hidden="true"
        focusable="false"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.4}
        strokeLinecap="round"
        strokeLinejoin="round"
        className="h-3 w-3 flex-none"
      >
        {SHAPES[parity]}
      </svg>
      {PARITY_LABELS[parity]}
    </span>
  )
}
