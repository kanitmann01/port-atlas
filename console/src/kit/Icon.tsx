import type { ReactNode } from 'react'

export type IconName =
  | 'overview'
  | 'items'
  | 'board'
  | 'map'
  | 'features'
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
  | 'check'
  | 'tier0'
  | 'tier1'
  | 'tier2'
  | 'tier3'
  | 'shield'
  | 'lock'
  | 'badge'
  | 'pass'
  | 'fail'
  | 'waive'
  | 'convert'
  | 'clock'
  | 'refresh'
  | 'treeToggle'
  | 'filter'
  | 'diamond'
  | 'unassessed'
  | 'inapplicable'
  | 'unavailable'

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
  features: (
    <>
      <path d="M3 8l3.5-4L10 8l-3.5 4z" />
      <path d="M10 8l3-3.2M10 8l3 3.2" />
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
  check: <path d="M3 8.5l3 3 7-7" />,
  tier0: (
    <>
      <path d="M4 2v12" />
      <path d="M4 2.5h8L9.5 5.8 12 9H4" />
    </>
  ),
  tier1: (
    <>
      <path d="M8 2l5.2 3v6L8 14l-5.2-3V5z" />
      <path d="M2.8 5L8 8l5.2-3M8 8v6" />
    </>
  ),
  tier2: <path d="M5.8 4.8L2.8 8l3 3.2M10.2 4.8l3 3.2-3 3.2M8.9 3.2L7.1 12.8" />,
  tier3: (
    <>
      <ellipse cx="8" cy="3.6" rx="5" ry="1.9" />
      <path d="M3 3.6v8.8c0 1.1 2.2 1.9 5 1.9s5-.8 5-1.9V3.6" />
      <path d="M3 8c0 1.1 2.2 1.9 5 1.9s5-.8 5-1.9" />
    </>
  ),
  shield: <path d="M8 2l5 1.9v3.9c0 3.1-2.1 5.2-5 6.2-2.9-1-5-3.1-5-6.2V3.9z" />,
  lock: (
    <>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
      <path d="M5.5 7V4.8a2.5 2.5 0 0 1 5 0V7M8 9.8v1.6" />
    </>
  ),
  badge: (
    <>
      <circle cx="8" cy="6.4" r="3.9" />
      <path d="M6.2 6.5l1.3 1.3 2.3-2.7" />
      <path d="M5.7 9.5L4.4 14l3.6-1.9 3.6 1.9-1.3-4.5" />
    </>
  ),
  pass: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M5.4 8.4l1.8 1.8 3.4-3.9" />
    </>
  ),
  fail: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8" />
    </>
  ),
  waive: (
    <>
      <rect x="4" y="2.5" width="8" height="11" rx="1.5" />
      <path d="M11 3.5L5 12.5" />
    </>
  ),
  convert: <path d="M2.8 5.8h7.9M8.2 3.3l2.5 2.5-2.5 2.5M13.2 10.2H5.3M7.8 7.7l-2.5 2.5 2.5 2.5" />,
  clock: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5.2V8l2.1 1.4" />
    </>
  ),
  refresh: (
    <>
      <path d="M2 8a6 6 0 0 1 6-6 6.5 6.5 0 0 1 4.5 1.8L14 5.3" />
      <path d="M14 2v3.3h-3.3M5.3 10.7H2V14" />
      <path d="M14 8a6 6 0 0 1-6 6 6.5 6.5 0 0 1-4.5-1.8L2 10.7" />
    </>
  ),
  treeToggle: <path d="M3.5 2.5v11M7 5.5L10.5 8 7 10.5" />,
  filter: <path d="M2.5 3.5h11l-4.3 4.9v4.1l-2.4 1.1V8.4z" />,
  diamond: <path d="M8 2.5l5.5 5.5L8 13.5 2.5 8z" />,
  unassessed: <circle cx="8" cy="8" r="5.5" strokeDasharray="2.5 2.5" />,
  inapplicable: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M4.2 4.2l7.6 7.6" />
    </>
  ),
  unavailable: (
    <>
      <path d="M5.5 2.5H3a.5.5 0 0 0-.5.5v10a.5.5 0 0 0 .5.5h2.5" />
      <path d="M10.5 2.5H13a.5.5 0 0 1 .5.5v10a.5.5 0 0 1-.5.5h-2.5" />
      <path d="M6.2 8h1.1M8.7 8h1.1" strokeDasharray="1.4 1.4" />
    </>
  ),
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
