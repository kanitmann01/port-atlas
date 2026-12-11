/**
 * A count short enough for the narrow rail. The exact number stays in the
 * element's accessible text, so the abbreviation never loses information.
 */
export function abbreviateCount(value: number): string {
  if (value < 1000) return String(value)
  if (value < 10_000) return `${(value / 1000).toFixed(1).replace(/\.0$/, '')}k`
  if (value < 1_000_000) return `${Math.round(value / 1000)}k`
  return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
}

/** The exact count as a person reads it, for accessible text. */
export function exactCount(value: number): string {
  return new Intl.NumberFormat('en-US').format(value)
}
