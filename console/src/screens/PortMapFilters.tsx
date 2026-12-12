import type { CountOption } from '../api/types.ts'
import { Select } from '../kit/Select.tsx'
import { TextInput } from '../kit/TextInput.tsx'
import { exactCount } from '../shell/counts.ts'
import type { PortMapViewState } from './port-map-view.ts'

/** The empty choice plus one counted option per server value. */
function withAll(label: string, entries: readonly CountOption[]) {
  return [
    { value: '', label },
    ...entries.map((entry) => ({ value: entry.value, label: `${entry.value} (${entry.count})` })),
  ]
}

export interface PortMapCounts {
  repositories: CountOption[]
  kinds: CountOption[]
  total: number
}

/** The Port map filter row: search, repository, kind and the loaded total. */
export function PortMapFilters({
  view,
  onChange,
  counts,
}: {
  view: PortMapViewState
  onChange(next: Partial<PortMapViewState>): void
  counts: PortMapCounts
}) {
  return (
    <div className="mb-3 flex flex-wrap items-center gap-3">
      <TextInput
        label="Search nodes"
        icon="search"
        type="search"
        placeholder="Search files and symbols"
        value={view.q}
        onChange={(q) => onChange({ q, selected: 0 })}
      />
      <Select
        label="Repository"
        value={view.repo}
        options={withAll('All repositories', counts.repositories)}
        onChange={(repo) => onChange({ repo, selected: 0 })}
      />
      <Select
        label="Kind"
        value={view.kind}
        options={withAll('All kinds', counts.kinds)}
        onChange={(kind) => onChange({ kind, selected: 0 })}
      />
      <span className="ml-auto text-body-sm text-muted tabular-nums">
        {exactCount(counts.total)} nodes
      </span>
    </div>
  )
}
