import { Command } from 'cmdk'
import { OverlayFrame } from '../kit/OverlayFrame.tsx'
import type { DestinationId } from './destination-ids.ts'
import { PaletteList } from './PaletteList.tsx'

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
  return (
    <OverlayFrame open={open} label="Go to a destination">
      <Command label="Go to a destination">
        <Command.Input
          autoFocus
          aria-label="Go to a destination"
          placeholder="Go to a destination"
          className="h-12 w-full border-b border-rule bg-transparent px-5 text-title text-text outline-none placeholder:text-muted focus-visible:-outline-offset-2!"
        />
        <PaletteList onNavigate={onNavigate} onClose={onClose} />
      </Command>
    </OverlayFrame>
  )
}
