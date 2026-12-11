import { Command } from 'cmdk'
import { Icon } from './controls/Icon.tsx'
import { Kbd } from './controls/Kbd.tsx'
import type { DestinationId } from './destination-ids.ts'
import { DESTINATIONS } from './destinations.tsx'

/**
 * The palette: a go-to list of the nine destinations only, with their chords.
 * Contextual actions and search arrive with issue #21.
 */
export function Palette({
  open,
  onClose,
  onNavigate,
}: {
  open: boolean
  onClose(): void
  onNavigate(destination: DestinationId): void
}) {
  if (!open) return null
  return (
    <div className="fixed inset-0 z-20 grid items-start justify-items-center bg-scrim px-4 pt-[12vh]">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Go to a destination"
        className="w-full max-w-[640px] overflow-hidden rounded-modal border border-rule-strong bg-surface"
      >
        <Command label="Go to a destination">
          <Command.Input
            autoFocus
            aria-label="Go to a destination"
            placeholder="Go to a destination"
            className="h-12 w-full border-b border-rule bg-transparent px-5 text-title text-text outline-none placeholder:text-muted"
          />
          <Command.List className="max-h-[60vh] overflow-auto p-2">
            <Command.Empty className="px-3 py-2 text-body-sm text-muted">
              No destination matches.
            </Command.Empty>
            <Command.Group heading="Destinations">
              {DESTINATIONS.map((destination) => (
                <Command.Item
                  key={destination.id}
                  value={`${destination.label} ${destination.chord}`}
                  onSelect={() => {
                    onNavigate(destination.id)
                    onClose()
                  }}
                  className="flex min-h-10 cursor-pointer items-center gap-3 rounded-control px-3 text-text-2 data-[selected=true]:bg-surface-3 data-[selected=true]:text-text"
                >
                  <Icon name={destination.id} />
                  <span className="grow">{destination.label}</span>
                  <Kbd>g {destination.chord}</Kbd>
                </Command.Item>
              ))}
            </Command.Group>
          </Command.List>
        </Command>
      </div>
    </div>
  )
}
