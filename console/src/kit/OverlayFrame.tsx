import { type ReactNode, useEffect, useRef } from 'react'

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** Only rendered matches count: a CSS-hidden control cannot take focus. */
const isVisible = (element: HTMLElement): boolean => element.getClientRects().length > 0

const focusableIn = (panel: HTMLElement): HTMLElement[] =>
  [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(isVisible)

/** Tab is trapped by the dialog, wherever focus sits when the key is pressed. */
function trapTab(event: KeyboardEvent, panel: HTMLElement): void {
  if (event.key !== 'Tab') return
  const items = focusableIn(panel)
  const first = items[0]
  const last = items[items.length - 1]
  if (first === undefined || last === undefined) {
    event.preventDefault()
    panel.focus()
    return
  }
  const active = document.activeElement
  const outside = active === null || !panel.contains(active)
  const wraps = event.shiftKey
    ? outside || active === first || active === panel
    : outside || active === last
  if (!wraps) return
  event.preventDefault()
  if (event.shiftKey) last.focus()
  else first.focus()
}

/** Focus that lands outside the open dialog is pulled back into it. */
function guardFocus(event: FocusEvent, panel: HTMLElement): void {
  if (event.target instanceof Node && panel.contains(event.target)) return
  const first = focusableIn(panel)[0]
  if (first !== undefined) first.focus()
  else panel.focus()
}

/**
 * The frame every overlay shares: a scrim over the whole view and a centred
 * modal panel. Focus moves into the panel on open, Tab stays inside it, and
 * closing returns focus to whatever opened it. Escape is still the owner's:
 * the shell's key model closes the overlay, and this frame follows.
 */
export function OverlayFrame({
  open,
  label,
  labelledBy,
  children,
}: {
  open: boolean
  /** The dialog's name, when it has no heading of its own. */
  label?: string
  /** The id of the heading that names the dialog, when it has one. */
  labelledBy?: string
  children: ReactNode
}) {
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const panel = panelRef.current
    if (panel === null) return
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const first = focusableIn(panel)[0]
    if (first !== undefined) first.focus()
    else panel.focus()
    const onKeyDown = (event: KeyboardEvent): void => trapTab(event, panel)
    const onFocusIn = (event: FocusEvent): void => guardFocus(event, panel)
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('focusin', onFocusIn)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('focusin', onFocusIn)
      if (previous !== null && document.contains(previous)) previous.focus()
    }
  }, [open])

  if (!open) return null
  return (
    <div className="fixed inset-0 z-20 grid items-start justify-items-center bg-scrim px-4 pt-[12vh]">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        aria-labelledby={labelledBy}
        tabIndex={-1}
        className="w-full max-w-[640px] overflow-hidden rounded-modal border border-rule-strong bg-surface"
      >
        {children}
      </div>
    </div>
  )
}
