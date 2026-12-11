import { type KeyboardEvent, type ReactNode, useEffect, useRef } from 'react'

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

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
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const focusables = (): HTMLElement[] =>
      panel === null ? [] : [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)]
    const first = focusables()[0]
    if (first !== undefined) first.focus()
    else panel?.focus()
    return () => {
      if (previous !== null && document.contains(previous)) previous.focus()
    }
  }, [open])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Tab') return
    const panel = panelRef.current
    if (panel === null) return
    const items = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)]
    const first = items[0]
    const last = items[items.length - 1]
    if (first === undefined || last === undefined) {
      event.preventDefault()
      panel.focus()
      return
    }
    const active = document.activeElement
    if (event.shiftKey && (active === first || active === panel)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && active === last) {
      event.preventDefault()
      first.focus()
    }
  }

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
        onKeyDown={onKeyDown}
        className="w-full max-w-[640px] overflow-hidden rounded-modal border border-rule-strong bg-surface"
      >
        {children}
      </div>
    </div>
  )
}
