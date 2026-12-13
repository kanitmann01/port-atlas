import type { DestinationId } from './destination-ids.ts'
import { DESTINATIONS } from './destinations.tsx'
import { RailDestination } from './RailDestination.tsx'

/** The brand mark: two columns of a port and the links between them. */
function AtlasMark() {
  return (
    <svg
      viewBox="0 0 22 22"
      aria-hidden="true"
      focusable="false"
      className="h-[22px] w-[22px] flex-none"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="2" y="4" width="6" height="14" rx="1.5" />
      <rect x="14" y="4" width="6" height="14" rx="1.5" />
      <path d="M8 8.5h3.5a1.5 1.5 0 0 1 1.5 1.5v0M8 13.5h3.5a1.5 1.5 0 0 0 1.5-1.5v0" />
    </svg>
  )
}

/**
 * The left rail: the nine destinations and their count slots. A count shows
 * only when the server has a real number; the narrow rail abbreviates it and
 * keeps the exact number in the button's accessible name.
 */
export function Rail({
  current,
  counts,
  onNavigate,
  pairLabel,
}: {
  current: DestinationId
  counts: Record<string, number | null>
  onNavigate(destination: DestinationId): void
  /** The settings-named pair, e.g. `<source> to <target>`; generic until status loads. */
  pairLabel?: string | undefined
}) {
  return (
    <nav
      aria-label="Port Atlas"
      className="flex min-h-0 flex-col gap-6 border-r border-rule bg-surface px-4 pt-4 pb-3 max-[1000px]:w-16 max-[1000px]:items-center max-[1000px]:px-2"
    >
      <div className="flex items-center gap-2.5 px-2 text-title font-semibold text-text max-[1000px]:px-0">
        <AtlasMark />
        <span className="max-[1000px]:hidden">Port Atlas</span>
      </div>
      <p className="px-2 font-mono text-body-sm text-muted max-[1000px]:hidden">
        {pairLabel ?? 'source to target'}
      </p>
      <ul className="flex w-full flex-col gap-0.5">
        {DESTINATIONS.map((destination) => (
          <RailDestination
            key={destination.id}
            destination={destination}
            count={counts[destination.id] ?? null}
            current={current === destination.id}
            onNavigate={onNavigate}
          />
        ))}
      </ul>
      <div className="mt-auto px-2 text-caption leading-relaxed text-muted max-[1000px]:hidden">
        Local only. Binds 127.0.0.1.
      </div>
    </nav>
  )
}
