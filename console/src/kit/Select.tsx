import { type SelectHTMLAttributes, useId } from 'react'
import { Icon } from './Icon.tsx'

export interface SelectOption {
  value: string
  label: string
}

export interface SelectProps
  extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'onChange' | 'value'> {
  label: string
  value: string
  options: readonly SelectOption[]
  onChange(value: string): void
  /** The value was rejected: the select says so and draws the bad rule. */
  invalid?: boolean
  /** Why the value was rejected: shown under the field and linked to it. */
  error?: string
}

/** A labelled native select, with a chevron drawn beside it. */
export function Select({
  label,
  value,
  options,
  onChange,
  invalid = false,
  error,
  className,
  ...props
}: SelectProps) {
  const errorId = useId()
  const bad = invalid || error !== undefined
  return (
    <span className={`inline-flex flex-col gap-1 text-body-sm text-muted ${className ?? ''}`}>
      <label className="inline-flex items-center gap-1.5 whitespace-nowrap">
        {label}
        <span className="relative ml-1.5 inline-flex items-center">
          <select
            value={value}
            aria-label={label}
            aria-invalid={bad ? true : undefined}
            aria-describedby={error === undefined ? undefined : errorId}
            onChange={(event) => onChange(event.target.value)}
            className={`min-h-8 min-w-6 appearance-none rounded-control border bg-surface-2 pl-2.5 pr-7 text-body-sm text-text hover:border-muted ${
              bad ? 'border-bad' : 'border-rule-strong'
            }`}
            {...props}
          >
            {options.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <Icon
            name="chevron"
            className="pointer-events-none absolute right-1.5 rotate-90 text-muted"
          />
        </span>
      </label>
      {error === undefined ? null : (
        <span id={errorId} className="text-caption text-bad">
          {error}
        </span>
      )}
    </span>
  )
}
