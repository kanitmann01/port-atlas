import { Icon } from './controls/Icon.tsx'
import { abbreviateCount, exactCount } from './counts.ts'
import type { DestinationId } from './destination-ids.ts'
import { DESTINATIONS } from './destinations.tsx'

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
}: {
  current: DestinationId
  counts: Record<string, number | null>
  onNavigate(destination: DestinationId): void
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
        agent-desk to nexuus-bot
      </p>
      <ul className="flex w-full flex-col gap-0.5">
        {DESTINATIONS.map((destination) => {
          const count = counts[destination.id]
          const known = typeof count === 'number'
          const currentClass =
            current === destination.id
              ? 'bg-surface-3 text-text'
              : 'text-text-2 hover:bg-surface-2 hover:text-text'
          return (
            <li key={destination.id}>
              <button
                type="button"
                onClick={() => onNavigate(destination.id)}
                aria-current={current === destination.id ? 'page' : undefined}
                aria-label={
                  known ? `${destination.label}, ${exactCount(count)}` : destination.label
                }
                className={`flex min-h-8 w-full items-center gap-2.5 rounded-control px-2 text-left transition-colors duration-[var(--dur)] max-[1000px]:justify-center max-[1000px]:px-0 ${currentClass}`}
              >
                <Icon name={destination.id} />
                <span className="max-[1000px]:hidden">{destination.label}</span>
                {known ? (
                  <span
                    aria-hidden="true"
                    className="ml-auto text-body-sm text-muted tabular-nums max-[1000px]:ml-0 max-[1000px]:text-caption"
                  >
                    <span className="max-[1000px]:hidden">{exactCount(count)}</span>
                    <span className="hidden max-[1000px]:inline">{abbreviateCount(count)}</span>
                  </span>
                ) : null}
              </button>
            </li>
          )
        })}
      </ul>
      <div className="mt-auto px-2 text-caption leading-relaxed text-muted max-[1000px]:hidden">
        Local only. Binds 127.0.0.1.
      </div>
    </nav>
  )
}
