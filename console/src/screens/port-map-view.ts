import {
  isLegacyExtractionGapOutcome,
  TIER_CONFORMANCE_OUTCOME_LABELS,
  type TierConformanceOutcome,
} from '../../../src/shared/vocab.ts'
import type {
  BoardException,
  CapabilityFacts,
  CountOption,
  GraphNode,
  ItemReadView,
  MapTier,
  TierConformance,
} from '../api/types.ts'

/** The Tier select value for the capability-first entry (ticket 122). */
export const CAPABILITIES_TIER = 'capabilities'

/** The two entry roots at the top of the Port map (ticket 122). */
export type PortMapRootMode = 'capabilities' | 'all-files'

/** The Port map screen's whole view state as one plain object (URL-ready). */
export interface PortMapViewState {
  repo: string
  kind: string
  /**
   * The Tier select value: `capabilities` opens the capability entry,
   * '' is All tiers (the flat list), anything else is one tier facet.
   */
  tier: string
  q: string
  /** Index of the focused row in the loaded list. */
  selected: number
  /** The List or Canvas presentation of the same filtered set (ticket 5). */
  tab: 'list' | 'canvas'
  /** Which entry root the capability tier shows: capabilities or All files. */
  rootMode: PortMapRootMode
  /** The chosen All files folder (first path segment), or null at its root. */
  folder: string | null
  /** Whole-graph search opt-in at the root (ticket 122). */
  wholeGraph: boolean
  /** Whether whole-graph search may include data points. */
  includeDataPoints: boolean
}

export const initialPortMapView: PortMapViewState = {
  repo: '',
  kind: '',
  tier: CAPABILITIES_TIER,
  q: '',
  selected: 0,
  tab: 'list',
  rootMode: 'capabilities',
  folder: null,
  wholeGraph: false,
  includeDataPoints: false,
}

/**
 * The view a link opens with (ticket 21): the URL keys over the initial
 * view. Values arrive validated by shell/url-state.ts; anything missing
 * or unrecognised keeps its default, so a stale key alone never breaks
 * the view. The focused node (`focus`) resolves against loaded rows in
 * the browser once they arrive.
 */
export function portMapViewFromParams(
  params: Readonly<Record<string, string | undefined>> | undefined,
): PortMapViewState {
  if (params === undefined) return initialPortMapView
  const tier = params.tier
  return {
    ...initialPortMapView,
    repo: params.repo ?? '',
    kind: params.kind ?? '',
    tier:
      tier === undefined || tier === CAPABILITIES_TIER || MAP_TIER_LABELS[tier] !== undefined
        ? (tier ?? CAPABILITIES_TIER)
        : CAPABILITIES_TIER,
    q: params.q ?? '',
    rootMode: params.root === 'all-files' ? 'all-files' : 'capabilities',
    folder: params.folder ?? null,
    wholeGraph: params.whole === '1',
    includeDataPoints: params.dp === '1',
  }
}

/** Whether the view sits on the capability-first entry (either root). */
export function isCapabilityEntry(view: PortMapViewState): boolean {
  return view.tier === CAPABILITIES_TIER
}

export function hasFilters(view: PortMapViewState): boolean {
  return (
    view.repo !== '' ||
    view.kind !== '' ||
    view.folder !== null ||
    (view.tier !== '' && view.tier !== CAPABILITIES_TIER) ||
    view.q !== ''
  )
}

/** What the filters are, in words, for the no-results state. */
export function filterDescription(view: PortMapViewState): string {
  const parts: string[] = []
  if (view.repo !== '') parts.push(`repository ${view.repo}`)
  if (view.kind !== '') parts.push(`kind ${view.kind}`)
  if (view.tier !== '' && view.tier !== CAPABILITIES_TIER) {
    parts.push(`tier ${tierLabelOf(view.tier)}`)
  }
  if (view.folder !== null) parts.push(`folder ${view.folder}`)
  if (view.q !== '') parts.push(`search "${view.q}"`)
  return parts.join(', ')
}

export function clearedView(view: PortMapViewState): PortMapViewState {
  return {
    ...view,
    repo: '',
    kind: '',
    tier: CAPABILITIES_TIER,
    q: '',
    selected: 0,
    rootMode: 'capabilities',
    folder: null,
    wholeGraph: false,
    includeDataPoints: false,
  }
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
 * The words for one node's tiers, from the tiers array the list response
 * carries: a Tier 2 node is named by its tier2Kind classification when it
 * has one.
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

/** Whether a capability node is the Unknown section bucket. */
export function isUnknownCapability(node: GraphNode): boolean {
  return node.props.unknown === true || node.label === 'Unknown section'
}

/** Capability rows with the Unknown section pinned last, glossed by the caller. */
export function capabilitiesInOrder(rows: readonly GraphNode[]): GraphNode[] {
  const known = rows.filter((node) => !isUnknownCapability(node))
  const unknown = rows.filter((node) => isUnknownCapability(node))
  return [...known, ...unknown]
}

/** A capability label capitalised for display, labels otherwise as recorded. */
export function capabilityLabel(node: GraphNode): string {
  const label = node.label
  return label === '' ? label : `${label.charAt(0).toUpperCase()}${label.slice(1)}`
}

function counted(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

/** The exact entry counts of one capability: screens, actions, files. */
export function capabilityCountsText(facts: CapabilityFacts): string {
  const actions =
    facts.actions === 0 ? 'no actions recorded' : counted(facts.actions, 'action', 'actions')
  return `${counted(facts.screens, 'screen', 'screens')}, ${actions}, ${counted(facts.files, 'file', 'files')}`
}

/** The secondary graph line: the demoted build total with its tier breakdown. */
export function graphBreakdownText(graphTotal: number, tiers: readonly CountOption[]): string {
  const byValue = new Map(tiers.map((entry) => [entry.value, entry.count]))
  const parts: string[] = []
  for (const tier of MAP_TIER_ORDER) {
    const count = byValue.get(tier)
    if (count !== undefined) parts.push(`${count} ${tierLabelOf(tier)}`)
  }
  const breakdown = parts.length === 0 ? '' : `: ${parts.join(', ')}`
  return `${graphTotal.toLocaleString()} nodes in the graph${breakdown}. A node can sit in more than one tier.`
}

/** The sum of one row's grouped connection counts. */
export function totalConnections(node: GraphNode): number {
  return (node.connectionCounts ?? []).reduce((total, entry) => total + entry.count, 0)
}

/** One grouped count slice of a row: direction, relation, other kind, optional tier2Kind. */
export function connectionCount(
  node: GraphNode,
  direction: 'in' | 'out',
  relation: string,
  otherKind: string,
  otherTier2Kind?: string,
): number {
  let total = 0
  for (const entry of node.connectionCounts ?? []) {
    if (entry.direction !== direction || entry.relation !== relation) continue
    if (entry.otherKind !== otherKind) continue
    if (otherTier2Kind !== undefined && entry.otherTier2Kind !== otherTier2Kind) continue
    total += entry.count
  }
  return total
}

/** Plain-language kind plurals for connection headings. */
const KIND_PLURALS: Record<string, string> = {
  Action: 'actions',
  Capability: 'capabilities',
  DataPoint: 'data points',
  File: 'files',
  Module: 'modules',
  Screen: 'screens',
  Symbol: 'symbols',
}

export function kindPlural(kind: string): string {
  return KIND_PLURALS[kind] ?? `${kind.toLowerCase()}s`
}

/** Relation verbs in words, out and in, for plain-language group headings. */
const RELATION_VERBS: Record<string, { out: string; in: string }> = {
  contains: { out: 'Contains', in: 'Contained in' },
  calls: { out: 'Calls', in: 'Called by' },
  triggers: { out: 'Triggers', in: 'Triggered by' },
  ports_to: { out: 'Ports to', in: 'Ported from' },
  imports: { out: 'Imports', in: 'Imported by' },
  imports_from: { out: 'Imports from', in: 'Imported from by' },
  references: { out: 'References', in: 'Referenced by' },
  renders: { out: 'Renders', in: 'Rendered by' },
  navigates_to: { out: 'Navigates to', in: 'Navigated to from' },
  handles: { out: 'Handles', in: 'Handled by' },
  invokes: { out: 'Invokes', in: 'Invoked by' },
  method: { out: 'Methods of', in: 'Has methods in' },
  inherits: { out: 'Inherits from', in: 'Inherited by' },
  uses: { out: 'Uses', in: 'Used by' },
  indirect_call: { out: 'May call', in: 'May be called by' },
  depends_on: { out: 'Depends on', in: 'Depended on by' },
}

/** The plain-language heading of one connection group, tier named when it is not none. */
export function connectionGroupHeading(group: {
  direction: 'in' | 'out'
  relation: string
  otherKind: string
  tier: string
}): string {
  const verbs = RELATION_VERBS[group.relation]
  const head =
    verbs === undefined
      ? `${group.relation.replaceAll('_', ' ')} ${kindPlural(group.otherKind)}`
      : `${verbs[group.direction]} ${kindPlural(group.otherKind)}`
  if (group.tier === 'none' || group.tier === '') return head
  return `${head} (${tierLabelOf(group.tier)})`
}

/** The folder label for one All files folder value. */
export function folderLabel(folder: string): string {
  return folder === '(root)' ? 'Files at the root' : folder
}

/** The settled whole-graph search groups: by kind, capped, data points only when asked. */
export function wholeGraphGroups(
  rows: readonly GraphNode[],
  includeDataPoints: boolean,
  cap: number,
): Array<{ kind: string; rows: GraphNode[]; total: number }> {
  const byKind = new Map<string, GraphNode[]>()
  for (const row of rows) {
    if (row.kind === 'DataPoint' && !includeDataPoints) continue
    const list = byKind.get(row.kind) ?? []
    list.push(row)
    byKind.set(row.kind, list)
  }
  return [...byKind.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([kind, kindRows]) => ({ kind, rows: kindRows.slice(0, cap), total: kindRows.length }))
}

/** The most nodes the canvas ever draws; past it the cap state names the subset (ticket 5). */
export const CANVAS_NODE_CAP = 300

/**
 * The tier the canvas asks the server for: the capability entry and All
 * tiers both draw every tier (the canvas is the tier picture), a chosen
 * facet draws only that tier. Repository, kind and search ride along.
 */
export function canvasTierOf(view: PortMapViewState): string {
  return view.tier === CAPABILITIES_TIER ? '' : view.tier
}

/** The node's primary tier: its first carried tier, or none when it sits in no tier. */
export function primaryTierOf(node: GraphNode): MapTier | null {
  return node.tiers?.[0] ?? null
}

/** The dagre rank of a node: primary tier order, tierless nodes last. */
export function tierRankOf(node: GraphNode): number {
  const tier = primaryTierOf(node)
  if (tier === null) return MAP_TIER_ORDER.length
  const rank = (MAP_TIER_ORDER as readonly string[]).indexOf(tier)
  return rank === -1 ? MAP_TIER_ORDER.length : rank
}

/** How a node's tier stands against its target: a proof outcome or an honest not-assessed. */
export type ConformanceOutcome = TierConformanceOutcome | 'not-assessed'

export interface NodeConformance {
  outcome: ConformanceOutcome
  /** The written label beside the shape, so meaning is never colour alone. */
  label: string
  /** The proof tier entry behind the outcome, when a proof recorded one. */
  proofTier?: TierConformance | undefined
  /** The exception record pointer, when the outcome is excepted. */
  exception?: BoardException | undefined
  /** True for a stored legacy `excepted` extraction-gap record, labelled not reclassified. */
  legacyExtractionGap?: boolean | undefined
}

const CONFORMANCE_LABELS: Record<ConformanceOutcome, string> = {
  ...TIER_CONFORMANCE_OUTCOME_LABELS,
  'not-assessed': 'Not assessed',
}

/**
 * A data point's own match facts (the NodeChildren wording): a recorded
 * counterpart means matched, anything else means its target fact is missing.
 */
function dataPointOutcome(node: GraphNode): ConformanceOutcome | null {
  if (node.kind !== 'DataPoint') return null
  const counterpart = node.props.counterpart
  const matched =
    node.props.matchStatus === 'matched' ||
    (typeof counterpart === 'string' && counterpart !== '' && counterpart !== 'unknown')
  if (node.props.matchStatus === undefined && counterpart === undefined) return null
  return matched ? 'matched' : 'missing'
}

/**
 * The conformance of one node: its linked item's proof entry for its primary
 * tier when a proof exists, else a data point's own match facts, else the
 * honest not-assessed. `proofs` maps item ids to their read views; the
 * caller decides which item speaks for the node (its own linked item, else
 * its context item on the detail pane).
 */
export function nodeConformance(
  node: GraphNode,
  proofs: ReadonlyMap<string, ItemReadView>,
  itemIdOf: ((node: GraphNode) => string | null) | undefined = undefined,
): NodeConformance {
  const itemId = itemIdOf === undefined ? (node.linkedItems?.[0]?.id ?? null) : itemIdOf(node)
  const proof = itemId === null ? null : (proofs.get(itemId)?.proof ?? null)
  const tier = primaryTierOf(node)
  const proofTier =
    proof === null || tier === null ? undefined : proof.tiers.find((entry) => entry.tier === tier)
  if (proofTier !== undefined) {
    const exception =
      proofTier.outcome === 'excepted'
        ? proof?.exceptions.find((entry) => entry.tier === tier)
        : undefined
    const legacyExtractionGap =
      proof !== null &&
      tier !== null &&
      isLegacyExtractionGapOutcome(proofTier.outcome, tier, proof.exceptions)
    return {
      outcome: proofTier.outcome,
      label: legacyExtractionGap
        ? 'Excepted (legacy extraction gap)'
        : CONFORMANCE_LABELS[proofTier.outcome],
      proofTier,
      exception,
      legacyExtractionGap,
    }
  }
  const own = dataPointOutcome(node)
  if (own !== null) return { outcome: own, label: CONFORMANCE_LABELS[own] }
  return { outcome: 'not-assessed', label: CONFORMANCE_LABELS['not-assessed'] }
}

/** The distinct linked item ids among drawn nodes, in first-seen order. */
export function linkedItemIdsOf(nodes: readonly GraphNode[]): string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  for (const node of nodes) {
    for (const item of node.linkedItems ?? []) {
      if (!seen.has(item.id)) {
        seen.add(item.id)
        ids.push(item.id)
      }
    }
  }
  return ids
}
