import { useId } from 'react'
import type { NodeEdge, NodeEdgeGroup } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { Chip } from '../kit/Chip.tsx'
import { connectionGroupHeading } from '../screens/port-map-view.ts'
import { exactCount } from './counts.ts'

const CHIP_CAP = 25

/** Group a flat edge list by direction, relation and other kind, for answers without groups. */
function groupsFromEdges(edges: readonly NodeEdge[]): NodeEdgeGroup[] {
  const groups = new Map<string, NodeEdgeGroup>()
  for (const edge of edges) {
    const key = `${edge.direction}|${edge.relation}|${edge.other.kind}`
    let group = groups.get(key)
    if (group === undefined) {
      group = {
        direction: edge.direction,
        relation: edge.relation,
        otherKind: edge.other.kind,
        tier: 'none',
        count: 0,
        edges: [],
      }
      groups.set(key, group)
    }
    group.count += 1
    group.edges.push(edge)
  }
  return [...groups.values()]
}

/**
 * The connections of one node, grouped by direction, relation, other kind
 * and tier under plain-language headings with exact counts (ticket 122).
 * At most 25 edges per group render as chips; the rest page through Show
 * all. Tier 3 groups are count-only until paged. Zero reads None recorded.
 */
export function NodeEdges({
  groups,
  edges,
  onOpen,
  onShowAll,
}: {
  groups?: readonly NodeEdgeGroup[] | undefined
  edges: readonly NodeEdge[]
  onOpen(nodeId: string): void
  /** Open the paged list for one group (the full node page only). */
  onShowAll?: ((group: NodeEdgeGroup) => void) | undefined
}) {
  const headingId = useId()
  const allGroups = groups !== undefined ? groups : groupsFromEdges(edges)
  const total = allGroups.reduce((sum, group) => sum + group.count, 0)
  return (
    <section aria-labelledby={headingId} className="p-4">
      <h3 id={headingId} className="mb-2 text-body font-semibold text-text">
        Connections, {exactCount(total)}
      </h3>
      {total === 0 ? (
        <p className="text-body-sm text-muted">None recorded</p>
      ) : (
        <div className="grid gap-4">
          {allGroups.map((group) => (
            <ConnectionGroup
              key={`${group.direction}|${group.relation}|${group.otherKind}|${group.tier}`}
              group={group}
              onOpen={onOpen}
              onShowAll={onShowAll}
            />
          ))}
        </div>
      )}
      <p className="mt-4 text-caption text-muted">
        Connections are listed one node at a time. The drawn map is not built yet (#5).
      </p>
    </section>
  )
}

/** One connection group: heading, exact count, raw relation, chips and Show all. */
function ConnectionGroup({
  group,
  onOpen,
  onShowAll,
}: {
  group: NodeEdgeGroup
  onOpen(nodeId: string): void
  onShowAll?: ((group: NodeEdgeGroup) => void) | undefined
}) {
  const heading = connectionGroupHeading(group)
  const countOnly = group.tier === 'tier3'
  const shown = countOnly ? [] : group.edges.slice(0, CHIP_CAP)
  return (
    <div>
      <h4 className="text-body-sm font-semibold text-text">
        {heading} <span className="font-normal text-muted">({exactCount(group.count)})</span>
      </h4>
      <p className="text-caption text-muted">{group.relation}</p>
      {countOnly ? (
        <p className="mt-1 text-body-sm text-text-2">
          {exactCount(group.count)} recorded. Data points are count-only here until you page through
          them.
        </p>
      ) : (
        <ul className="mt-1.5 flex flex-wrap gap-1.5">
          {shown.map((edge) => (
            <li key={edge.id} className="flex items-center gap-1 text-body-sm">
              <Button variant="link" onClick={() => onOpen(edge.other.id)}>
                {edge.other.label}
              </Button>
              <Chip muted>{edge.other.kind}</Chip>
            </li>
          ))}
        </ul>
      )}
      {onShowAll === undefined ? null : (
        <Button variant="link" onClick={() => onShowAll(group)} className="mt-1">
          Show all {exactCount(group.count)}
        </Button>
      )}
    </div>
  )
}
