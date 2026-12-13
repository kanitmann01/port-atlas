import type { ReactNode } from 'react'
import type { Status } from '../../../src/shared/vocab.ts'

/**
 * Labels for the lifecycle vocabulary: the eight engine-derived lifecycle
 * statuses, of which only a hand-set status override is ever stored. A
 * surface showing this tag labels it as lifecycle status. The Board does
 * not use this tag: it shows the five derived board columns only.
 */
export const STATUS_LABELS = {
  unassessed: 'Unassessed',
  missing: 'Missing',
  planned: 'Planned',
  inport: 'In port',
  inreview: 'In review',
  ported: 'Ported',
  verified: 'Verified',
  skipped: 'Skipped',
} satisfies Record<Status, string>

/**
 * One distinct 12px shape per status. The shape and the word carry the
 * meaning together; the tag's colour is the same quiet tone for all of them.
 */
const SHAPES: Record<Status, ReactNode> = {
  unassessed: <circle cx="6" cy="6" r="4" strokeDasharray="1.5 1.5" />,
  missing: <path d="M6 2.2L9.8 6L6 9.8L2.2 6z" />,
  planned: <rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1" />,
  inport: (
    <>
      <circle cx="6" cy="6" r="4" />
      <path d="M6 2a4 4 0 0 1 0 8z" fill="currentColor" stroke="none" />
    </>
  ),
  inreview: <path d="M6 2.2L10 9.8H2z" />,
  ported: (
    <>
      <rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1" />
      <path d="M4 6l1.5 1.5L8.2 4.7" />
    </>
  ),
  verified: (
    <>
      <circle cx="6" cy="6" r="4" />
      <path d="M4 6l1.5 1.5L8.2 4.7" />
    </>
  ),
  skipped: (
    <>
      <circle cx="6" cy="6" r="4" />
      <path d="M3.6 6h4.8" />
    </>
  ),
}

/** A port item's lifecycle status: its word plus its own shape. */
export function StatusTag({ status }: { status: Status }) {
  return (
    <span
      data-status={status}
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
        {SHAPES[status]}
      </svg>
      {STATUS_LABELS[status]}
    </span>
  )
}
