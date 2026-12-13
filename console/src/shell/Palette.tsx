import { Command } from 'cmdk'
import { OverlayFrame } from '../kit/OverlayFrame.tsx'
import type { DestinationId } from './destination-ids.ts'
import { PaletteList, type PaletteListProps } from './PaletteList.tsx'

export interface PaletteProps extends Omit<PaletteListProps, 'onNavigate' | 'onClose'> {
  open: boolean
  onClose(): void
  onNavigate(destination: DestinationId): void
}

/**
 * The palette: Ctrl/Cmd+K anywhere. Contextual actions on the focused
 * record come first, then the nine destinations ordered by context, each
 * with its shortcut shown (ticket 21).
 */
export function Palette(props: PaletteProps) {
  const { open, onClose, onNavigate, ...listProps } = props
  return (
    <OverlayFrame open={open} label="Go to a destination">
      <Command label="Go to a destination">
        <Command.Input
          autoFocus
          aria-label="Go to a destination"
          placeholder="Go to a destination"
          className="h-12 w-full border-b border-rule bg-transparent px-5 text-title text-text outline-none placeholder:text-muted focus-visible:-outline-offset-2!"
        />
        <PaletteList {...listProps} onNavigate={onNavigate} onClose={onClose} />
      </Command>
    </OverlayFrame>
  )
}
