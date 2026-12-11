import { Fragment, useEffect, useId, useRef } from 'react'
import { Button } from './controls/Button.tsx'
import { Icon } from './controls/Icon.tsx'
import { Kbd } from './controls/Kbd.tsx'

/** The keys that exist in this console today; later tickets append theirs. */
export const KEY_HELP: ReadonlyArray<readonly [string, string]> = [
  [
    'g then a letter',
    'Go to a destination: o Overview, i Items, b Board, m Port map, f Flows, c Checklist, t Tickets, r Review, n Runs',
  ],
  ['Ctrl/Cmd K', 'Open the go-to palette'],
  ['j, k or arrows', 'Move down and up the list'],
  ['Space', 'Peek at the focused node, press again to close'],
  ['Enter', 'Open the focused node as a full page'],
  ['?', 'Show these keys'],
  ['Escape', 'Close a panel, menu or dialog'],
]

const FOCUSABLE =
  'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])' as const

/** Keep Tab inside the dialog: wrap from the last target to the first and back. */
function trapTab(event: KeyboardEvent, dialog: HTMLElement): void {
  const targets = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (element) => !element.hasAttribute('disabled'),
  )
  const first = targets[0]
  const last = targets[targets.length - 1]
  if (first === undefined || last === undefined) return
  const active = document.activeElement
  if (event.shiftKey && (active === first || !dialog.contains(active))) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
    event.preventDefault()
    first.focus()
  }
}

/**
 * The key help, as a modal dialog closed by its button or Escape. Opening it
 * moves focus inside, Tab stays there, and closing returns focus to whatever
 * had it before.
 */
export function HelpOverlay({ open, onClose }: { open: boolean; onClose(): void }) {
  const headingId = useId()
  const dialogRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!open) return
    const dialog = dialogRef.current
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    dialog?.querySelector<HTMLElement>(FOCUSABLE)?.focus()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Tab' && dialog !== null) trapTab(event, dialog)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      previous?.focus()
    }
  }, [open])
  if (!open) return null
  return (
    <div className="fixed inset-0 z-20 grid items-start justify-items-center bg-scrim px-4 pt-[12vh]">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        className="w-full max-w-[640px] overflow-hidden rounded-modal border border-rule-strong bg-surface"
      >
        <header className="flex items-center gap-3 border-b border-rule px-5 py-2">
          <h2 id={headingId} className="grow text-title font-semibold text-text">
            Keyboard
          </h2>
          <Button variant="quiet" onClick={onClose} aria-label="Close keyboard help">
            <Icon name="close" />
          </Button>
        </header>
        <dl className="grid grid-cols-[132px_1fr] gap-x-4 gap-y-2 px-5 py-4 text-body-sm">
          {KEY_HELP.map(([keys, description]) => (
            <Fragment key={keys}>
              <dt>
                <Kbd>{keys}</Kbd>
              </dt>
              <dd className="text-text-2">{description}</dd>
            </Fragment>
          ))}
        </dl>
      </div>
    </div>
  )
}
