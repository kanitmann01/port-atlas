import type { GraphNode, MapTier } from '../api/types.ts'

/** The Port map screen's whole view state as one plain object (URL-ready). */
export interface PortMapViewState {
  repo: string
  kind: string
  tier: string
  q: string
  /** Index of the focused row in the loaded list. */
  selected: number
  tab: 'list'
}

export const initialPortMapView: PortMapViewState = {
  repo: '',
  kind: '',
  tier: '',
  q: '',
  selected: 0,
  tab: 'list',
}

export function hasFilters(view: PortMapViewState): boolean {
  return view.repo !== '' || view.kind !== '' || view.tier !== '' || view.q !== ''
}

/** What the filters are, in words, for the no-results state. */
export function filterDescription(view: PortMapViewState): string {
  const parts: string[] = []
  if (view.repo !== '') parts.push(`repository ${view.repo}`)
  if (view.kind !== '') parts.push(`kind ${view.kind}`)
  if (view.tier !== '') parts.push(`tier ${tierLabelOf(view.tier)}`)
  if (view.q !== '') parts.push(`search "${view.q}"`)
  return parts.join(', ')
}

export function clearedView(view: PortMapViewState): PortMapViewState {
  return { ...view, repo: '', kind: '', tier: '', q: '', selected: 0 }
}

/** The tier values in tier order, beside the tier2Kind subclasses the facet carries. */
export const MAP_TIER_ORDER: readonly MapTier[] = ['tier0', 'tier1', 'tier2', 'tier3']

/** Every tier facet value named in words, so tier meaning is never colour or glyph alone. */
export const MAP_TIER_LABELS: Record<string, string> = {
  tier0: 'Tier 0 capability',
  tier1: 'Tier 1 component',
  tier2: 'Tier 2 code connections',
  'tier2:class': 'Tier 2 class',
  'tier2:function': 'Tier 2 function',
  'tier2:unknown': 'Tier 2 unknown',
  tier3: 'Tier 3 data points',
}

export function tierLabelOf(value: string): string {
  return MAP_TIER_LABELS[value] ?? value
}

/**
 * The words for one node's tiers, from the tiers array the list route carries:
 * a Tier 2 node is named by its tier2Kind classification when it has one.
 */
export function nodeTierLabels(node: GraphNode): string[] {
  return (node.tiers ?? []).map((tier) => {
    if (tier === 'tier2' && typeof node.props.tier2Kind === 'string') {
      const subclass = `tier2:${node.props.tier2Kind}`
      if (MAP_TIER_LABELS[subclass] !== undefined) return MAP_TIER_LABELS[subclass]
    }
    return tierLabelOf(tier)
  })
}

export type PortMapDisplayItem =
  | { type: 'header'; key: string; label: string; count: number }
  | { type: 'node'; node: GraphNode; nodeIndex: number }

export interface PortMapGrouping {
  /** Display rows in order: one header per group, then its nodes. */
  items: PortMapDisplayItem[]
  /** The nodes in display order: group order, server order inside a group. */
  nodes: GraphNode[]
  /** Display index for each node index in `nodes`, for keyboard scrolling. */
  displayIndexOfNode: number[]
}

/**
 * Group the loaded rows by tier, using only the tiers the list response
 * carries. A node sits under its first tier (a multi-tier node keeps every
 * tier in its row label); nodes in no tier close the list under No tier. With
 * a tier filter active every row belongs to that one group.
 */
export function groupPortMapRows(rows: readonly GraphNode[], tierFilter: string): PortMapGrouping {
  const buckets = new Map<string, GraphNode[]>()
  const bucketFor = (node: GraphNode): string => {
    if (tierFilter !== '') return tierFilter
    return node.tiers?.[0] ?? 'none'
  }
  for (const node of rows) {
    const key = bucketFor(node)
    const bucket = buckets.get(key)
    if (bucket === undefined) buckets.set(key, [node])
    else bucket.push(node)
  }
  const order = tierFilter !== '' ? [tierFilter] : [...MAP_TIER_ORDER, 'none']
  const items: PortMapDisplayItem[] = []
  const nodes: GraphNode[] = []
  const displayIndexOfNode: number[] = []
  for (const key of order) {
    const bucket = buckets.get(key)
    if (bucket === undefined || bucket.length === 0) continue
    items.push({
      type: 'header',
      key,
      label: key === 'none' ? 'No tier' : tierLabelOf(key),
      count: bucket.length,
    })
    for (const node of bucket) {
      displayIndexOfNode.push(items.length)
      items.push({ type: 'node', node, nodeIndex: nodes.length })
      nodes.push(node)
    }
  }
  return { items, nodes, displayIndexOfNode }
}
