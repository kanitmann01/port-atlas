import { type TextareaHTMLAttributes, useId } from 'react'

export interface TextareaProps
  extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'onChange' | 'value'> {
  label: string
  value: string
  onChange(value: string): void
  /** The value was rejected: the field says so and draws the bad rule. */
  invalid?: boolean
  /** Why the value was rejected: shown under the field and linked to it. */
  error?: string
}

/**
 * A labelled multi-line field (ticket #96, built for the criteria and
 * advisor-note fields of the proof detail, its consuming surface): the
 * TextInput frame drawn taller. The field itself carries the visible
 * focus ring: the focus token outline with offset on focus-visible (the
 * same ring the global focus-visible rule draws), never outline-none
 * with only a border shift. Enter inserts a newline; nothing here
 * submits a form, so Tab order stays the reading order of the fields.
 */
export function Textarea({
  label,
  value,
  onChange,
  invalid = false,
  error,
  rows = 3,
  className,
  ...props
}: TextareaProps) {
  const errorId = useId()
  const bad = invalid || error !== undefined
  return (
    <span className="inline-flex w-full min-w-6 flex-col gap-1">
      <label
        className={`flex min-h-8 min-w-6 flex-col rounded-control border bg-surface-2 px-2.5 py-1.5 text-muted hover:border-muted ${
          bad ? 'border-bad' : 'border-rule-strong'
        } ${className ?? ''}`}
      >
        <textarea
          rows={rows}
          aria-label={label}
          aria-invalid={bad ? true : undefined}
          aria-describedby={error === undefined ? undefined : errorId}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className="w-full min-w-0 resize-y border-0 bg-transparent text-body-sm text-text placeholder:text-muted focus-visible:outline-2 focus-visible:outline-focus focus-visible:outline-offset-2"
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
