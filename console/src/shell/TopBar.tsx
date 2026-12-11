import { Button } from '../kit/Button.tsx'
import { Chip } from '../kit/Chip.tsx'
import { Icon } from '../kit/Icon.tsx'
import { Kbd } from './controls/Kbd.tsx'
import type { DestinationMeta } from './destinations.tsx'
import type { FilterChip } from './screen-props.ts'

export interface ViewTab {
  id: string
  label: string
  active: boolean
  onSelect(): void
}

/**
 * The top bar: screen title and context, view tabs, the active filter chips,
 * the sync state and the palette trigger.
 */
export function TopBar({
  destination,
  chips,
  tabs,
  syncLabel,
  onOpenPalette,
}: {
  destination: DestinationMeta
  chips: readonly FilterChip[]
  tabs: readonly ViewTab[]
  syncLabel: string
  onOpenPalette(): void
}) {
  return (
    <header className="flex min-h-14 min-w-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-rule px-6 py-1.5 max-[1000px]:px-4">
      <div className="min-w-0">
        <h1 className="truncate text-heading font-semibold text-text">{destination.label}</h1>
        <p className="truncate text-body-sm text-muted">{destination.context}</p>
      </div>
      {tabs.length === 0 ? null : (
        <div className="flex flex-none gap-0.5 rounded-control border border-rule p-0.5">
          {tabs.map((tab) => (
            <Button key={tab.id} variant="tab" onClick={tab.onSelect} aria-pressed={tab.active}>
              {tab.label}
            </Button>
          ))}
        </div>
      )}
      {chips.length === 0 ? null : (
        <ul aria-label="Active filters" className="flex min-w-0 flex-wrap items-center gap-1.5">
          {chips.map((chip) => (
            <li key={chip.key}>
              <Chip onRemove={chip.onRemove} removeLabel={`Remove filter ${chip.label}`}>
                {chip.label}
              </Chip>
            </li>
          ))}
        </ul>
      )}
      <div className="grow" />
      <span className="whitespace-nowrap text-body-sm text-muted">{syncLabel}</span>
      <Button variant="quiet" onClick={onOpenPalette} aria-haspopup="dialog">
        <Icon name="search" />
        Go to
        <Kbd>Ctrl K</Kbd>
      </Button>
    </header>
  )
}
