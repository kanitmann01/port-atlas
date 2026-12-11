import { Chip } from '../kit/Chip.tsx'
import type { FilterChip } from './screen-props.ts'

/** The active filters, each removable, between the title and the sync state. */
export function TopBarFilters({ chips }: { chips: readonly FilterChip[] }) {
  if (chips.length === 0) return null
  return (
    <ul aria-label="Active filters" className="flex min-w-0 flex-wrap items-center gap-1.5">
      {chips.map((chip) => (
        <li key={chip.key}>
          <Chip onRemove={chip.onRemove} removeLabel={`Remove filter ${chip.label}`}>
            {chip.label}
          </Chip>
        </li>
      ))}
    </ul>
  )
}
