import { type InputHTMLAttributes, useId } from 'react'
import { Icon, type IconName } from './Icon.tsx'

export interface TextInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'onChange' | 'value'> {
  label: string
  value: string
  onChange(value: string): void
  /** The value was rejected: the field says so and draws the bad rule. */
  invalid?: boolean
  /** Why the value was rejected: shown under the field and linked to it. */
  error?: string
  /** An optional leading glyph, as the search field has. */
  icon?: IconName
  type?: 'text' | 'search'
}

/**
 * A labelled text field: the shell's search input without its search-only
 * assumptions. The frame owns the border, the input inside stays bare, and
 * the frame's border is the visible focus ring for the input's outline-none.
 */
export function TextInput({
  label,
  value,
  onChange,
  invalid = false,
  error,
  icon,
  type = 'text',
  className,
  ...props
}: TextInputProps) {
  const errorId = useId()
  const bad = invalid || error !== undefined
  return (
    <span className="inline-flex flex-col gap-1">
      <label
        className={`inline-flex min-h-8 min-w-6 items-center gap-2 rounded-control border bg-surface-2 px-2.5 text-muted focus-within:border-muted hover:border-muted ${
          bad ? 'border-bad' : 'border-rule-strong'
        } ${className ?? ''}`}
      >
        {icon === undefined ? null : <Icon name={icon} />}
        <input
          type={type}
          aria-label={label}
          aria-invalid={bad ? true : undefined}
          aria-describedby={error === undefined ? undefined : errorId}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className="h-7 w-44 min-w-0 border-0 bg-transparent text-body-sm text-text outline-none placeholder:text-muted"
          {...props}
        />
      </label>
      {error === undefined ? null : (
        <span id={errorId} className="text-caption text-bad">
          {error}
        </span>
      )}
    </span>
  )
}
