import { Command } from 'cmdk'
import { useState } from 'react'
import { Icon } from '../kit/Icon.tsx'
import { Kbd } from './controls/Kbd.tsx'
import type { DestinationId } from './destination-ids.ts'
import { DESTINATIONS } from './destinations.tsx'
import { PALETTE_SAFEGUARD_NOTE, paletteRecordActions } from './palette-actions.ts'
import type { FocusRecord } from './screen-props.ts'

export interface PaletteListProps {
  onNavigate(destination: DestinationId): void
  onClose(): void
  /** The destination on screen: listed first, so the palette is ordered by context. */
  currentDestination?: DestinationId
  /** The focused record the contextual actions act on, or null when none is focused. */
  focusedRecord?: FocusRecord | null
  /** False before the first build: the note says destinations open first-run screens there. */
  hasBuild?: boolean
  onOpenRecord?: ((record: FocusRecord) => void) | undefined
  onPeekRecord?: ((record: FocusRecord) => void) | undefined
  onCopyLink?: ((record: FocusRecord) => Promise<boolean> | boolean) | undefined
}

const ROW_CLASS =
  'flex min-h-10 cursor-pointer items-center gap-3 rounded-control px-3 text-text-2 data-[selected=true]:bg-surface-3 data-[selected=true]:text-text'

/**
 * The palette list (ticket 21): contextual actions on the focused record
 * first (open, peek, go to its screen, copy its link, each with the
 * shortcut that does it on the page), then the nine destinations with the
 * current one first. Copying a link keeps the palette open and reports
 * the outcome inline; every other action closes it.
 */
export function PaletteList(props: PaletteListProps) {
  const { onNavigate, onClose, currentDestination, focusedRecord, hasBuild } = props
  const [copyNote, setCopyNote] = useState<string | null>(null)
  const actions = focusedRecord ? paletteRecordActions(focusedRecord) : []
  const destinations =
    currentDestination === undefined
      ? [...DESTINATIONS]
      : [
          ...DESTINATIONS.filter((destination) => destination.id === currentDestination),
          ...DESTINATIONS.filter((destination) => destination.id !== currentDestination),
        ]
  const runCopy = async (record: FocusRecord): Promise<void> => {
    const copied = props.onCopyLink === undefined ? false : await props.onCopyLink(record)
    setCopyNote(
      copied
        ? `Link to ${record.label} copied.`
        : 'The link could not be copied here; copy it from the address bar instead.',
    )
  }
  return (
    <Command.List className="max-h-[60vh] overflow-auto p-2">
      <Command.Empty className="px-3 py-2 text-body-sm text-muted">
        No destination or action matches.
      </Command.Empty>
      {hasBuild === false ? (
        <p className="px-3 py-2 text-body-sm text-muted">
          No graph is built yet, so destinations open their first-run screens. Build the graph from
          Overview to fill them.
        </p>
      ) : null}
      {actions.length === 0 ? null : (
        <Command.Group heading="Focused record">
          {actions.map((action) => (
            <Command.Item
              key={action.kind}
              value={`${action.label} ${action.keywords}`}
              onSelect={() => {
                if (action.kind === 'open') props.onOpenRecord?.(action.record)
                else if (action.kind === 'peek') props.onPeekRecord?.(action.record)
                else if (action.kind === 'goto') onNavigate(action.record.destination)
                else void runCopy(action.record)
                if (action.kind !== 'copy-link') onClose()
              }}
              className={ROW_CLASS}
            >
              <span className="min-w-0 flex-1 truncate">{action.label}</span>
              {action.shortcut === null ? (
                <span className="flex-none text-caption text-muted">URL</span>
              ) : (
                <Kbd>{action.shortcut}</Kbd>
              )}
            </Command.Item>
          ))}
        </Command.Group>
      )}
      <Command.Group heading="Destinations">
        {destinations.map((destination) => (
          <Command.Item
            key={destination.id}
            value={`${destination.label} ${destination.chord} go to`}
            onSelect={() => {
              onNavigate(destination.id)
              onClose()
            }}
            className={ROW_CLASS}
          >
            <Icon name={destination.id} />
            <span className="grow">{destination.label}</span>
            <Kbd>g {destination.chord}</Kbd>
          </Command.Item>
        ))}
      </Command.Group>
      {copyNote === null ? null : (
        <p aria-live="polite" className="px-3 py-2 text-body-sm text-text-2">
          {copyNote}
        </p>
      )}
      <p className="px-3 py-2 text-caption text-muted">{PALETTE_SAFEGUARD_NOTE}</p>
      <p className="px-3 py-1 text-caption text-muted">Press / anywhere to search records.</p>
    </Command.List>
  )
}
