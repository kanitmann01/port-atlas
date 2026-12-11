import { Button } from './controls/Button.tsx'
import { Icon } from './controls/Icon.tsx'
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
            <button
              key={tab.id}
              type="button"
              onClick={tab.onSelect}
              aria-pressed={tab.active}
              className={`min-h-6 rounded-inner px-2.5 text-body-sm ${
                tab.active ? 'bg-surface-3 text-text' : 'text-muted hover:text-text'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      )}
      {chips.length === 0 ? null : (
        <ul aria-label="Active filters" className="flex min-w-0 flex-wrap items-center gap-1.5">
          {chips.map((chip) => (
            <li
              key={chip.key}
              className="inline-flex min-h-6 items-center gap-1 rounded-pill border border-rule-strong pl-2 pr-1 text-caption text-text-2"
            >
              {chip.label}
              <button
                type="button"
                onClick={chip.onRemove}
                aria-label={`Remove filter ${chip.label}`}
                className="inline-flex h-6 w-6 items-center justify-center rounded-pill text-muted hover:bg-surface-3 hover:text-text"
              >
                <Icon name="close" className="h-3 w-3" />
              </button>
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
