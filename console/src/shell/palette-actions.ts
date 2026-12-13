import { destinationById } from './destinations.tsx'
import { chordFor } from './keys.ts'
import type { FocusRecord } from './screen-props.ts'

export type PaletteRecordActionKind = 'open' | 'peek' | 'goto' | 'copy-link'

export interface PaletteRecordAction {
  kind: PaletteRecordActionKind
  record: FocusRecord
  label: string
  /** The shortcut that does the same thing on the page, or null when there is none. */
  shortcut: string | null
  /** Extra words the palette filter may match. */
  keywords: string
}

/**
 * The safeguard note the palette always shows (ticket 21, realigned against
 * spec #62): palette and search actions open, peek, navigate and copy
 * links only. No action here sets a status, marks anything done, approves
 * criteria or an exception, or writes a gate: those writes stay behind
 * their queue holder, proof-digest stale guard and owner confirmation on
 * their own screens.
 */
export const PALETTE_SAFEGUARD_NOTE =
  'These actions open, peek, navigate and copy links only. They never set a status, mark anything done, or write a gate.'

/**
 * The actions the palette offers on the focused record, ordered open,
 * peek, go to its screen, copy its link. Derived only from capabilities
 * that already exist safely (open page, peek panel, destination chord,
 * URL), so the list can never invent a write.
 */
export function paletteRecordActions(record: FocusRecord): PaletteRecordAction[] {
  const destination = destinationById(record.destination)
  return [
    {
      kind: 'open',
      record,
      label: `Open ${record.label}`,
      shortcut: 'Enter',
      keywords: 'open record',
    },
    {
      kind: 'peek',
      record,
      label: `Peek at ${record.label}`,
      shortcut: 'Space',
      keywords: 'peek preview',
    },
    {
      kind: 'goto',
      record,
      label: `Go to ${destination.label}`,
      shortcut: `g ${chordFor(record.destination)}`,
      keywords: `go to ${destination.label} screen navigate`,
    },
    {
      kind: 'copy-link',
      record,
      label: `Copy link to ${record.label}`,
      shortcut: null,
      keywords: 'copy link url share',
    },
  ]
}
