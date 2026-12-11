import { Button } from '../kit/Button.tsx'
import { Icon } from '../kit/Icon.tsx'
import { abbreviateCount, exactCount } from './counts.ts'
import type { DestinationId } from './destination-ids.ts'
import type { DestinationMeta } from './destinations.tsx'

/**
 * One rail row: a destination with its icon, its label and its count when the
 * server has a real number. The narrow rail abbreviates the count, keeps the
 * exact number in the button's accessible name, and reveals the label as a
 * tooltip only while the row is hovered or keyboard-focused.
 */
export function RailDestination({
  destination,
  count,
  current,
  onNavigate,
}: {
  destination: DestinationMeta
  count: number | null
  current: boolean
  onNavigate(destination: DestinationId): void
}) {
  const known = typeof count === 'number'
  return (
    <li>
      <Button
        variant="nav"
        onClick={() => onNavigate(destination.id)}
        aria-current={current ? 'page' : undefined}
        aria-label={known ? `${destination.label}, ${exactCount(count)}` : destination.label}
        className="group relative max-[1000px]:justify-center max-[1000px]:px-0"
      >
        <Icon name={destination.id} />
        <span className="max-[1000px]:pointer-events-none max-[1000px]:absolute max-[1000px]:left-full max-[1000px]:z-20 max-[1000px]:ml-2 max-[1000px]:hidden max-[1000px]:rounded-control max-[1000px]:border max-[1000px]:border-rule-strong max-[1000px]:bg-surface-2 max-[1000px]:px-2 max-[1000px]:py-1 max-[1000px]:text-body-sm max-[1000px]:text-text max-[1000px]:group-hover:block max-[1000px]:group-focus-visible:block">
          {destination.label}
        </span>
        {known ? (
          <span
            aria-hidden="true"
            className="ml-auto text-body-sm text-muted tabular-nums max-[1000px]:ml-0 max-[1000px]:text-caption"
          >
            <span className="max-[1000px]:hidden">{exactCount(count)}</span>
            <span className="hidden max-[1000px]:inline">{abbreviateCount(count)}</span>
          </span>
        ) : null}
      </Button>
    </li>
  )
}
