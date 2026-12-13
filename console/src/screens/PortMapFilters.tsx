import type { CountOption } from '../api/types.ts'
import { Select } from '../kit/Select.tsx'
import { TextInput } from '../kit/TextInput.tsx'
import { exactCount } from '../shell/counts.ts'
import {
  CAPABILITIES_TIER,
  graphBreakdownText,
  isCapabilityEntry,
  type PortMapViewState,
  tierLabelOf,
} from './port-map-view.ts'

/** The empty choice plus one counted option per server value. */
function withAll(
  label: string,
  entries: readonly CountOption[],
  labelOf: (value: string) => string = (value) => value,
) {
  return [
    { value: '', label },
    ...entries.map((entry) => ({
      value: entry.value,
      label: `${labelOf(entry.value)} (${entry.count})`,
    })),
  ]
}

/** The tier facet values in reading order: tiers first, then the tier2 subclasses, then any other. */
const TIER_READING_ORDER = [
  'tier0',
  'tier1',
  'tier2',
  'tier2:function',
  'tier2:class',
  'tier2:unknown',
  'tier3',
]

/**
 * The Tier select options (ticket 122): Capabilities first (the entry),
 * All tiers second, then every facet the server counted, in reading order.
 */
function tierOptions(entries: readonly CountOption[]) {
  const byValue = new Map(entries.map((entry) => [entry.value, entry.count]))
  const ordered: Array<{ value: string; count: number }> = []
  for (const value of TIER_READING_ORDER) {
    const count = byValue.get(value)
    if (count !== undefined) ordered.push({ value, count })
  }
  for (const entry of entries) {
    if (!TIER_READING_ORDER.includes(entry.value)) ordered.push(entry)
  }
  return [
    { value: CAPABILITIES_TIER, label: 'Capabilities' },
    { value: '', label: 'All tiers' },
    ...ordered.map((entry) => ({
      value: entry.value,
      label: `${tierLabelOf(entry.value)} (${entry.count})`,
    })),
  ]
}

export interface PortMapCounts {
  repositories: CountOption[]
  kinds: CountOption[]
  tiers: CountOption[]
  folders: CountOption[]
  total: number
  graphTotal: number
}

/** The level noun and count the filter row leads with, per entry mode. */
function levelCountText(view: PortMapViewState, counts: PortMapCounts): string {
  const counted = (count: number, one: string, many: string): string =>
    `${exactCount(count)} ${count === 1 ? one : many}`
  if (isCapabilityEntry(view)) {
    if (view.rootMode === 'all-files') {
      return view.folder === null
        ? counted(counts.folders.length, 'folder', 'folders')
        : counted(counts.total, 'file', 'files')
    }
    return counted(counts.total, 'capability', 'capabilities')
  }
  return counted(counts.total, 'node', 'nodes')
}

/** The Port map filter row: search, repository, kind, tier, the level count and the graph line. */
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
    <div className="mb-3">
      <div className="flex flex-wrap items-center gap-3">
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
        <Select
          label="Tier"
          value={view.tier}
          options={tierOptions(counts.tiers)}
          onChange={(tier) =>
            onChange({
              tier,
              selected: 0,
              ...(tier === CAPABILITIES_TIER
                ? {}
                : { rootMode: 'capabilities' as const, folder: null }),
            })
          }
        />
        <span className="ml-auto text-body-sm text-text tabular-nums">
          {levelCountText(view, counts)}
        </span>
      </div>
      <p className="pt-1 text-caption text-muted">
        {graphBreakdownText(counts.graphTotal, counts.tiers)}
      </p>
    </div>
  )
}
