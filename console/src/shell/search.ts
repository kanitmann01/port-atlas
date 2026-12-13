import type { BoardCard, GraphNode, Job } from '../api/types.ts'
import { nodeTierLabels, wholeGraphGroups } from '../screens/port-map-view.ts'

/** The fewest characters the `/` search runs at (ticket 21). */
export const SEARCH_MIN_CHARS = 2

/** Results shown per kind group; totals still count every match read. */
export const SEARCH_GROUP_CAP = 8

/** Bounds on what one search reads through the existing capped routes. */
export const SEARCH_RUNS_LIMIT = 100
export const SEARCH_NODES_LIMIT = 100

export type SearchKind = 'item' | 'ticket' | 'run' | 'node'

export const SEARCH_KIND_LABELS: Record<SearchKind, string> = {
  item: 'Items',
  ticket: 'Tickets',
  run: 'Runs',
  node: 'Graph nodes',
}

/**
 * One `/` search result (ticket 21): identity plus the words under its
 * label. Selecting it only ever opens or navigates (see palette-actions).
 */
export interface SearchResult {
  kind: SearchKind
  id: string
  label: string
  detail: string
}

export interface SearchGroup {
  kind: SearchKind
  label: string
  results: SearchResult[]
  /** Every match the read returned, before the display cap. */
  total: number
}

function includes(haystack: string, needle: string): boolean {
  return haystack.toLowerCase().includes(needle)
}

/** Whether an item card matches the query, on the words the Items screen searches. */
export function itemMatches(card: BoardCard, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (needle === '') return true
  return (
    includes(card.itemId, needle) || includes(card.title, needle) || includes(card.area, needle)
  )
}

export function itemResult(card: BoardCard): SearchResult {
  return {
    kind: 'item',
    id: card.itemId,
    label: `${card.itemId}: ${card.title}`,
    detail: `${card.area}, board column ${card.column ?? 'none'}, queue ${card.queueState}`,
  }
}

/** Whether a job matches the query, on the words shown in the runs table. */
export function runMatches(job: Job, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (needle === '') return true
  return (
    includes(job.id, needle) ||
    includes(job.name, needle) ||
    includes(job.type, needle) ||
    includes(job.state, needle) ||
    includes(job.startedBy, needle)
  )
}

export function runResult(job: Job): SearchResult {
  return {
    kind: 'run',
    id: job.id,
    label: job.name,
    detail: `${job.type}, ${job.state}, started by ${job.startedBy}`,
  }
}

/**
 * The secondary words of a graph-node result (ticket 21): its tier and its
 * old-to-new traceability, so grouping by kind loses no trace. Tier words
 * come from the map routes; traceability from the linked item, the
 * capacity counterpart and the capability ancestor the API carries.
 */
export function nodeResultDetail(node: GraphNode): string {
  const parts: string[] = [`${node.repo}, ${node.kind}`]
  const tiers = nodeTierLabels(node)
  if (tiers.length > 0) parts.push(tiers.join(', '))
  for (const item of node.linkedItems ?? []) {
    parts.push(`Linked item ${item.id} (${item.status})`)
  }
  const counterpart = node.capability?.counterpart
  if (counterpart !== null && counterpart !== undefined) {
    parts.push(`Ports to ${counterpart.label}`)
  }
  if (node.ancestorCapability != null) {
    parts.push(`Under capability ${node.ancestorCapability.label}`)
  }
  if (node.file !== undefined && node.file !== '') parts.push(node.file)
  return parts.join(' · ')
}

export function nodeResult(node: GraphNode): SearchResult {
  return { kind: 'node', id: node.id, label: node.label, detail: nodeResultDetail(node) }
}

/** Graph-node results grouped by node kind, capped like the Port map whole-graph search. */
export function nodeSearchGroups(
  rows: readonly GraphNode[],
  cap: number = SEARCH_GROUP_CAP,
): SearchGroup[] {
  return wholeGraphGroups(rows, true, cap).map((group) => ({
    kind: 'node',
    label: `Graph nodes: ${group.kind}`,
    results: group.rows.map(nodeResult),
    total: group.total,
  }))
}
