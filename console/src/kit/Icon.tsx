import type { ReactNode } from 'react'

export type IconName =
  | 'overview'
  | 'items'
  | 'board'
  | 'map'
  | 'flows'
  | 'checklist'
  | 'tickets'
  | 'review'
  | 'runs'
  | 'alert'
  | 'search'
  | 'close'
  | 'chevron'
  | 'caret'
  | 'arrowLeft'
  | 'arrowRight'
  | 'check'

/** Inline SVG strokes, drawn here: no icon font, no emoji, no external asset. */
const PATHS: Record<IconName, ReactNode> = {
  overview: (
    <>
      <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
      <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
      <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
      <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
    </>
  ),
  items: <path d="M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01" />,
  board: (
    <>
      <rect x="2.5" y="3" width="4.4" height="10" rx="1" />
      <rect x="9.1" y="3" width="4.4" height="10" rx="1" />
    </>
  ),
  map: (
    <>
      <rect x="2" y="2.5" width="4.6" height="4" rx="1" />
      <rect x="9.4" y="9.5" width="4.6" height="4" rx="1" />
      <path d="M6.6 4.5h2.2a1.5 1.5 0 0 1 1.5 1.5v2.3" />
    </>
  ),
  flows: (
    <>
      <circle cx="3.5" cy="8" r="1.6" />
      <circle cx="8" cy="8" r="1.6" />
      <circle cx="12.5" cy="8" r="1.6" />
      <path d="M5.1 8h1.3M9.6 8h1.3" />
    </>
  ),
  checklist: (
    <>
      <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
      <path d="M5.5 8l2 2 3.2-3.6" />
    </>
  ),
  tickets: (
    <>
      <path d="M2.5 6.5v-2a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1v2a1.8 1.8 0 0 0 0 3.5v2a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-2a1.8 1.8 0 0 0 0-3.5z" />
      <path d="M9.5 3.5v9" strokeDasharray="2 2" />
    </>
  ),
  review: (
    <>
      <path d="M2 8s2.4-4 6-4 6 4 6 4-2.4 4-6 4-6-4-6-4z" />
      <circle cx="8" cy="8" r="1.8" />
    </>
  ),
  runs: <path d="M2.5 8h2.5l1.6-4 2.4 8 1.8-4h3.2" />,
  alert: (
    <>
      <path d="M8 2.5l6 11H2z" />
      <path d="M8 6.5v3M8 11.5h.01" />
    </>
  ),
  search: (
    <>
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.5 10.5L14 14" />
    </>
  ),
  close: <path d="M4 4l8 8M12 4l-8 8" />,
  chevron: <path d="M6 4l4 4-4 4" />,
  caret: <path d="M5.5 3.5L10.5 8l-5 4.5z" />,
  arrowLeft: <path d="M13 8H3M7 4L3 8l4 4" />,
  arrowRight: <path d="M3 8h10M9 4l4 4-4 4" />,
  check: <path d="M3 8.5l3 3 7-7" />,
}

export function Icon({ name, className }: { name: IconName; className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className === undefined ? 'h-4 w-4 flex-none' : `h-4 w-4 flex-none ${className}`}
    >
      {PATHS[name]}
    </svg>
  )
}
