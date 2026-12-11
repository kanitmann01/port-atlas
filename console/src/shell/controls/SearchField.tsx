import type { InputHTMLAttributes } from 'react'
import { Icon } from '../../kit/Icon.tsx'

export interface SearchFieldProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'onChange' | 'value'> {
  label: string
  value: string
  onChange(value: string): void
}

/** A labelled search input with the magnifier icon. */
export function SearchField({ label, value, onChange, className, ...props }: SearchFieldProps) {
  return (
    <label
      className={`inline-flex min-h-8 items-center gap-2 rounded-control border border-rule-strong bg-surface-2 px-2.5 text-muted focus-within:border-muted ${
        className ?? ''
      }`}
    >
      <Icon name="search" />
      <input
        type="search"
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-7 w-44 min-w-0 border-0 bg-transparent text-body-sm text-text outline-none placeholder:text-muted"
        {...props}
      />
    </label>
  )
}
