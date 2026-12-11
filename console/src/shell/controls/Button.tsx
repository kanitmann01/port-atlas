import type { ButtonHTMLAttributes } from 'react'

export type ButtonVariant = 'default' | 'primary' | 'quiet'

const BASE =
  'inline-flex items-center justify-center gap-1.5 min-h-8 min-w-6 px-3 rounded-control border text-body-sm transition-colors duration-[var(--dur)] disabled:cursor-not-allowed disabled:border-rule-strong disabled:bg-surface-2 disabled:font-normal disabled:text-muted'
const VARIANTS: Record<ButtonVariant, string> = {
  default: 'border-rule-strong bg-surface-2 text-text hover:bg-surface-3 hover:border-muted',
  primary: 'border-accent bg-accent text-on-accent font-semibold hover:border-text',
  quiet: 'border-transparent bg-transparent text-muted hover:bg-surface-2 hover:text-text',
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
}

/** The one button primitive: default, primary (the screen's single accent) or quiet. */
export function Button({ variant = 'default', className, type, ...props }: ButtonProps) {
  const classes =
    className === undefined
      ? `${BASE} ${VARIANTS[variant]}`
      : `${BASE} ${VARIANTS[variant]} ${className}`
  return <button type={type ?? 'button'} className={classes} {...props} />
}
