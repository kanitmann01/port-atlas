import { useEffect, useState } from 'react'
import type { ApiClient } from '../api/client.ts'
import type { GraphNode } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { TextInput } from '../kit/TextInput.tsx'
import { exactCount } from '../shell/counts.ts'
import { connectionCount } from './port-map-view.ts'

const PAGE_SIZE = 200

type Grouping = 'kind' | 'tier2' | 'dataPoints' | 'none'

interface SectionSpec {
  key: string
  heading: string
  note?: string | undefined
  empty: string
  relation?: string | undefined
  direction: 'in' | 'out'
  grouping: Grouping
  detail: (node: GraphNode) => string
}

/** Every connection count of one relation and direction, across other kinds. */
function sumCounts(node: GraphNode, direction: 'in' | 'out', relation: string): number {
  let total = 0
  for (const entry of node.connectionCounts ?? []) {
    if (entry.direction === direction && entry.relation === relation) total += entry.count
  }
  return total
}

function screenDetail(node: GraphNode): string {
  const actions = connectionCount(node, 'out', 'triggers', 'Action')
  const files = connectionCount(node, 'out', 'contains', 'File')
  const actionsText =
    actions === 0 ? 'no actions recorded' : `${actions} action${actions === 1 ? '' : 's'}`
  return `${actionsText}, ${files} file${files === 1 ? '' : 's'}`
}

function definingFileDetail(node: GraphNode): string {
  return node.file ?? 'No defining file recorded'
}

function fileFunctionsDetail(node: GraphNode): string {
  const functions = connectionCount(node, 'out', 'contains', 'Symbol', 'function')
  return `${exactCount(functions)} function${functions === 1 ? '' : 's'} in this file`
}

function symbolDetail(node: GraphNode): string {
  const parts: string[] = []
  if (node.line !== undefined) parts.push(`Line ${node.line}`)
  parts.push(`${sumCounts(node, 'out', 'calls')} calls`)
  parts.push(`${sumCounts(node, 'in', 'calls')} called by`)
  parts.push(`${exactCount(connectionCount(node, 'out', 'contains', 'DataPoint'))} data points`)
  return parts.join(' · ')
}

function dataPointDetail(node: GraphNode): string {
  const name = typeof node.props.name === 'string' ? node.props.name : node.label
  const origin = typeof node.props.origin === 'string' ? node.props.origin : 'unknown'
  const counterpart = node.props.counterpart
  const matched =
    node.props.matchStatus === 'matched' ||
    (typeof counterpart === 'string' && counterpart !== '' && counterpart !== 'unknown')
  return `${name} · origin ${origin} · ${matched ? 'matched' : 'unmatched'}`
}

function genericDetail(node: GraphNode): string {
  const parts: string[] = []
  if (node.file !== undefined && node.file !== null && node.file !== '') parts.push(node.file)
  if (node.line !== undefined) parts.push(`Line ${node.line}`)
  return parts.join(' · ')
}

/**
 * The drill-down sections of one node page, by kind (ticket 122): one hop
 * per page over the edges that exist. An action page lists the files it was
 * read from and says the functions in the same file are not directly linked,
 * because no action-to-function edge exists.
 */
function sectionsFor(node: GraphNode): SectionSpec[] {
  switch (node.kind) {
    case 'Capability':
      return [
        {
          key: 'contains',
          heading: 'Screens',
          empty: 'No screens are recorded under this capability.',
          relation: 'contains',
          direction: 'out',
          grouping: 'kind',
          detail: screenDetail,
        },
      ]
    case 'Screen':
      return [
        {
          key: 'triggers',
          heading: 'Actions triggered',
          empty: 'No actions are recorded as triggered by this screen.',
          relation: 'triggers',
          direction: 'out',
          grouping: 'kind',
          detail: definingFileDetail,
        },
        {
          key: 'contains',
          heading: 'Files',
          empty: 'No files are recorded for this screen.',
          relation: 'contains',
          direction: 'out',
          grouping: 'kind',
          detail: genericDetail,
        },
      ]
    case 'Action':
      return [
        {
          key: 'read-from',
          heading: 'Files this action was read from',
          note: 'These files contain the action. Functions defined in the same file are listed on the file page; there is no direct link from an action to a function, and none is implied here.',
          empty: 'No file is recorded as containing this action.',
          relation: 'contains',
          direction: 'in',
          grouping: 'none',
          detail: fileFunctionsDetail,
        },
      ]
    case 'File':
      return [
        {
          key: 'contains',
          heading: 'Contents',
          empty: 'No functions or classes are recorded in this file.',
          relation: 'contains',
          direction: 'out',
          grouping: 'tier2',
          detail: symbolDetail,
        },
      ]
    case 'Symbol':
      return [
        {
          key: 'contains',
          heading: 'Contents',
          empty: 'No data points are recorded in this function.',
          relation: 'contains',
          direction: 'out',
          grouping: 'dataPoints',
          detail: (child) =>
            child.kind === 'DataPoint' ? dataPointDetail(child) : symbolDetail(child),
        },
      ]
    default:
      return [
        {
          key: 'out',
          heading: 'Connected nodes',
          empty: 'No outgoing connections are recorded for this node.',
          direction: 'out',
          grouping: 'kind',
          detail: genericDetail,
        },
      ]
  }
}

/**
 * The children of the open node page: one hop per section, paged on the
 * server, with a search box that filters this level only. Empty groups say
 * so in a sentence, never blank.
 */
export function NodeChildren({
  api,
  node,
  onOpen,
}: {
  api: ApiClient
  node: GraphNode
  onOpen(nodeId: string): void
}) {
  const [search, setSearch] = useState('')
  const sections = sectionsFor(node)
  return (
    <section aria-label="Inside this node" className="border-b border-rule p-4">
      <h3 className="mb-2 text-body font-semibold text-text">Inside this node</h3>
      <div className="mb-3">
        <TextInput
          label="Search this level"
          icon="search"
          type="search"
          placeholder="Filter this level"
          value={search}
          onChange={setSearch}
        />
      </div>
      <div className="grid gap-5">
        {sections.map((section) => (
          <NeighborList
            key={section.key}
            api={api}
            parent={node.id}
            heading={section.heading}
            note={section.note}
            empty={section.empty}
            relation={section.relation}
            direction={section.direction}
            grouping={section.grouping}
            detail={section.detail}
            search={search}
            onOpen={onOpen}
          />
        ))}
      </div>
    </section>
  )
}

interface NeighborGroup {
  key: string
  heading: string | null
  rows: GraphNode[]
}

/** Group child rows for display: by kind, by tier2Kind rank, or data points first. */
function groupRows(rows: readonly GraphNode[], grouping: Grouping): NeighborGroup[] {
  if (grouping === 'none') return [{ key: 'all', heading: null, rows: [...rows] }]
  if (grouping === 'kind') {
    const byKind = new Map<string, GraphNode[]>()
    for (const row of rows) {
      const list = byKind.get(row.kind) ?? []
      list.push(row)
      byKind.set(row.kind, list)
    }
    return [...byKind.entries()].map(([kind, kindRows]) => ({
      key: kind,
      heading: `${kind.charAt(0).toUpperCase()}${kind.slice(1)}`,
      rows: kindRows,
    }))
  }
  if (grouping === 'tier2') {
    const rank = (row: GraphNode): number => {
      const tier2Kind = typeof row.props.tier2Kind === 'string' ? row.props.tier2Kind : null
      if (tier2Kind === 'function') return 0
      if (tier2Kind === 'class') return 1
      if (tier2Kind === null || tier2Kind === 'unknown') return 3
      return 2
    }
    const headings = ['Functions', 'Classes', 'Other contents', 'Unclassified']
    const buckets: GraphNode[][] = [[], [], [], []]
    for (const row of rows) buckets[rank(row)]?.push(row)
    return buckets
      .map((bucket, index) => ({
        key: headings[index] ?? 'Contents',
        heading: headings[index] ?? 'Contents',
        rows: bucket,
      }))
      .filter((group) => group.rows.length > 0)
  }
  const dataPoints = rows.filter((row) => row.kind === 'DataPoint')
  const rest = rows.filter((row) => row.kind !== 'DataPoint')
  const byKind = new Map<string, GraphNode[]>()
  for (const row of rest) {
    const list = byKind.get(row.kind) ?? []
    list.push(row)
    byKind.set(row.kind, list)
  }
  const groups: NeighborGroup[] = []
  if (dataPoints.length > 0)
    groups.push({ key: 'DataPoint', heading: 'Data points', rows: dataPoints })
  for (const [kind, kindRows] of byKind) {
    groups.push({
      key: kind,
      heading: `${kind.charAt(0).toUpperCase()}${kind.slice(1)}`,
      rows: kindRows,
    })
  }
  return groups
}

/**
 * One paged hop list: the neighbours of a parent through one relation and
 * direction, optionally narrowed to one kind and tier for a connection
 * group's Show all list. Loading appends the next server page.
 */
export function NeighborList({
  api,
  parent,
  heading,
  note,
  empty,
  relation,
  direction,
  kind,
  tier,
  grouping,
  detail,
  search,
  onOpen,
}: {
  api: ApiClient
  parent: string
  heading: string
  note?: string | undefined
  empty: string
  relation?: string | undefined
  direction: 'in' | 'out'
  kind?: string | undefined
  tier?: string | undefined
  grouping: Grouping
  detail: (node: GraphNode) => string
  search: string
  onOpen(nodeId: string): void
}) {
  const [rows, setRows] = useState<GraphNode[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [retryNonce, setRetryNonce] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: the retry nonce re-runs the fetch.
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    void api
      .map({
        repo: '',
        kind: kind ?? '',
        tier: tier ?? '',
        q: search,
        limit: PAGE_SIZE,
        offset: 0,
        parent,
        relation: relation ?? '',
        direction,
      })
      .then((page) => {
        if (cancelled) return
        setRows(page.nodes)
        setTotal(page.total)
        setLoading(false)
      })
      .catch((caught: unknown) => {
        if (cancelled) return
        setError(caught instanceof Error ? caught.message : 'These did not load.')
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [api, parent, relation, direction, kind, tier, search, retryNonce])
  const loadMore = (): void => {
    void api
      .map({
        repo: '',
        kind: kind ?? '',
        tier: tier ?? '',
        q: search,
        limit: PAGE_SIZE,
        offset: rows.length,
        parent,
        relation: relation ?? '',
        direction,
      })
      .then((page) => {
        setRows((current) => [...current, ...page.nodes])
        setTotal(page.total)
      })
      .catch(() => undefined)
  }
  const groups = groupRows(rows, grouping)
  const showGroupHeadings = grouping !== 'none' && groups.length > 1
  return (
    <div>
      <h4 className="text-body-sm font-semibold text-text">
        {heading} <span className="font-normal text-muted tabular-nums">({exactCount(total)})</span>
      </h4>
      {note === undefined ? null : <p className="mt-1 text-body-sm text-text-2">{note}</p>}
      {loading && rows.length === 0 ? (
        <div className="mt-2">
          <Skeleton rows={3} label={`Loading ${heading.toLowerCase()}`} />
        </div>
      ) : error !== null ? (
        <p className="mt-1 text-body-sm text-text-2">
          {heading} did not load.{' '}
          <button
            type="button"
            className="underline"
            onClick={() => setRetryNonce((nonce) => nonce + 1)}
          >
            Retry
          </button>
        </p>
      ) : rows.length === 0 ? (
        <p className="mt-1 text-body-sm text-muted">
          {search.trim() === '' ? empty : `Nothing matches "${search.trim()}" at this level.`}
        </p>
      ) : (
        groups.map((group) => (
          <div key={group.key} className="mt-2">
            {showGroupHeadings && group.heading !== null ? (
              <h5 className="mb-1 text-caption font-semibold text-text-2">{group.heading}</h5>
            ) : null}
            <ul className="grid gap-1">
              {group.rows.map((child) => (
                <li
                  key={child.id}
                  className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-body-sm"
                >
                  <Button variant="link" onClick={() => onOpen(child.id)}>
                    {child.label}
                  </Button>
                  <span className="text-muted">{detail(child)}</span>
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
      {rows.length < total ? (
        <div className="mt-2">
          <Button
            variant="default"
            aria-label={`Load more ${heading.toLowerCase()}`}
            onClick={loadMore}
          >
            Load more ({exactCount(total - rows.length)} more)
          </Button>
        </div>
      ) : null}
    </div>
  )
}
