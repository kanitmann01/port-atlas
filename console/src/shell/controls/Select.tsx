import type { SelectHTMLAttributes } from 'react'
import { Icon } from '../../kit/Icon.tsx'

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
}

/** A labelled native select, with a chevron drawn beside it. */
export function Select({ label, value, options, onChange, className, ...props }: SelectProps) {
  return (
    <span className={`inline-flex items-center gap-1.5 text-body-sm text-muted ${className ?? ''}`}>
      <label className="whitespace-nowrap">
        {label}
        <span className="relative ml-1.5 inline-flex items-center">
          <select
            value={value}
            onChange={(event) => onChange(event.target.value)}
            className="min-h-8 appearance-none rounded-control border border-rule-strong bg-surface-2 pl-2.5 pr-7 text-body-sm text-text"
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
    </span>
  )
}
