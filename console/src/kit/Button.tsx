import type { ButtonHTMLAttributes } from 'react'

export type ButtonVariant = 'default' | 'primary' | 'quiet'

const BASE =
  'inline-flex items-center justify-center gap-1.5 min-h-8 min-w-6 px-3 rounded-control border text-body-sm transition-colors duration-[var(--dur)]'
const VARIANTS: Record<ButtonVariant, string> = {
  default: 'border-rule-strong bg-surface-2 text-text hover:bg-surface-3 hover:border-muted',
  primary: 'border-accent bg-accent text-on-accent font-semibold hover:border-text',
  quiet: 'border-transparent bg-transparent text-muted hover:bg-surface-2 hover:text-text',
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  /** The action is in flight: the button reports busy, disables and shows a dot. */
  pending?: boolean
}

/**
 * The one button primitive: default, primary (the screen's single accent) or
 * quiet. A pending button keeps its name and adds the dot beside it, so the
 * label never changes while the action runs.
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
