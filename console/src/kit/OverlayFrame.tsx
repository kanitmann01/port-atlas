import type { ReactNode } from 'react'

/**
 * The frame every overlay shares: a scrim over the whole view and a centred
 * modal panel. It is presentational; the owner decides what closing means,
 * because the shell's key model already owns Escape.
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
  if (!open) return null
  return (
    <div className="fixed inset-0 z-20 grid items-start justify-items-center bg-scrim px-4 pt-[12vh]">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={label}
        aria-labelledby={labelledBy}
        className="w-full max-w-[640px] overflow-hidden rounded-modal border border-rule-strong bg-surface"
      >
        {children}
      </div>
    </div>
  )
}
