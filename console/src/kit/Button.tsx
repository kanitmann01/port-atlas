import type { ButtonHTMLAttributes } from 'react'

export type ButtonVariant =
  | 'default'
  | 'primary'
  | 'quiet'
  | 'nav'
  | 'tab'
  | 'bare'
  | 'bareMuted'
  | 'link'

// Display, type size and padding live in the variants: a nav row inherits the
// rail's text instead of the control's, and must stay a block-level flex box.
// A disabled button drops its variant's colour and weight for the muted surface.
const BASE =
  'items-center min-w-6 transition-colors duration-[var(--dur)] disabled:cursor-not-allowed disabled:border-rule-strong disabled:bg-surface-2 disabled:font-normal disabled:text-muted'
const VARIANTS: Record<ButtonVariant, string> = {
  default:
    'inline-flex justify-center gap-1.5 min-h-8 px-3 rounded-control border border-rule-strong bg-surface-2 text-body-sm text-text hover:bg-surface-3 hover:border-muted',
  primary:
    'inline-flex justify-center gap-1.5 min-h-8 px-3 rounded-control border border-accent bg-accent text-body-sm text-on-accent font-semibold hover:border-text',
  quiet:
    'inline-flex justify-center gap-1.5 min-h-8 px-3 rounded-control border border-transparent bg-transparent text-body-sm text-muted hover:bg-surface-2 hover:text-text',
  // The rail's row: a full-width destination, quiet until hovered or current.
  nav: 'flex w-full justify-start gap-2.5 min-h-8 rounded-control px-2 text-left text-text-2 hover:bg-surface-2 hover:text-text aria-[current=page]:bg-surface-3 aria-[current=page]:text-text aria-[current=page]:hover:bg-surface-3',
  // One tab of a segmented control; its selected state is aria-pressed.
  tab: 'inline-flex justify-center min-h-6 rounded-inner px-2.5 text-body-sm text-muted hover:text-text aria-pressed:bg-surface-3 aria-pressed:text-text',
  // A chromeless trigger in the status line.
  bare: 'inline-flex min-h-6 gap-2 text-text-2 hover:text-text',
  // The muted chromeless trigger, for a secondary affordance.
  bareMuted: 'inline-flex min-h-6 gap-1.5 text-muted hover:text-text',
  // An inline text action that reads as a link, for a name in a list.
  link: 'inline-flex min-h-6 rounded-inner text-left text-text underline decoration-rule-strong underline-offset-4 hover:decoration-muted',
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  /** The action is in flight: the button reports busy, disables and shows a dot. */
  pending?: boolean
}

/**
 * The one button primitive: default, primary (the screen's single accent),
 * quiet, or nav (a rail row). A pending button keeps its name and adds the
 * dot beside it, so the label never changes while the action runs.
 */
export function Button({
  variant = 'default',
  pending = false,
  className,
  type,
  disabled,
  children,
  ...props
}: ButtonProps) {
  const classes =
    className === undefined
      ? `${BASE} ${VARIANTS[variant]}`
      : `${BASE} ${VARIANTS[variant]} ${className}`
  return (
    <button
      type={type ?? 'button'}
      className={classes}
      {...props}
      disabled={disabled === true || pending}
      aria-busy={pending ? true : undefined}
    >
      {pending ? (
        <span
          aria-hidden="true"
          data-testid="pending-dot"
          className="inline-block h-1.5 w-1.5 flex-none rounded-full bg-text-2 motion-safe:animate-pulse"
        />
      ) : null}
      {children}
    </button>
  )
}
