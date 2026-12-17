// biome-ignore-all lint/a11y/noNoninteractiveTabindex: the canvas container owns the Left, Right and E keys while the shell owns the rest.
import dagre from '@dagrejs/dagre'
import {
  Background,
  BackgroundVariant,
  Controls,
  type Edge,
  type OnNodesChange,
  ReactFlow,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ApiClient, ApiError } from '../api/client.ts'
import type { GraphNode, ItemReadView, MapEdgeRef, NodeDetail } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { NoResultsEmptyState } from '../kit/NoResultsEmptyState.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { exactCount } from '../shell/counts.ts'
import {
  FeatureAnnotations,
  isSelectableKind,
  SelectUnitAction,
} from '../shell/SelectUnitAction.tsx'
import type { ScreenKeyHandler } from '../shell/screen-props.ts'
import { ConformanceMark, PortMapCanvasNode, type PortMapFlowNode } from './PortMapCanvasNode.tsx'
import {
  CANVAS_NODE_CAP,
  canvasTierOf,
  filterDescription,
  linkedItemIdsOf,
  type NodeConformance,
  nodeConformance,
  nodeTierLabels,
  type PortMapViewState,
  tierLabelOf,
  tierRankOf,
} from './port-map-view.ts'

const NODE_WIDTH = 220
const NODE_HEIGHT = 84
const NODE_TYPES = { portMap: PortMapCanvasNode }

/** The drawn set: server page nodes plus one-hop expanded neighbours, deduped by id. */
function dedupeNodes(nodes: readonly GraphNode[]): GraphNode[] {
  const seen = new Set<string>()
  const out: GraphNode[] = []
  for (const node of nodes) {
    if (seen.has(node.id)) continue
    seen.add(node.id)
    out.push(node)
  }
  return out
}

/** Edges drawn only when both ends are drawn, self-loops skipped, deduped by ends and relation. */
function drawnEdges(edges: readonly MapEdgeRef[], drawnIds: ReadonlySet<string>): MapEdgeRef[] {
  const seen = new Set<string>()
  const out: MapEdgeRef[] = []
  for (const edge of edges) {
    if (edge.source === edge.target) continue
    if (!drawnIds.has(edge.source) || !drawnIds.has(edge.target)) continue
    const key = `${edge.source}|${edge.target}|${edge.relation}|${edge.id}`
    const pairKey = `${edge.source}|${edge.target}|${edge.relation}`
    if (seen.has(pairKey) || seen.has(key)) continue
    seen.add(pairKey)
    seen.add(key)
    out.push(edge)
  }
  return out
}

/** Dagre layered positions: rank by primary tier, edges as laid out relations. */
function layoutPositions(
  nodes: readonly GraphNode[],
  edges: readonly MapEdgeRef[],
): Map<string, { x: number; y: number }> {
  const graph = new dagre.graphlib.Graph()
  graph.setGraph({ rankdir: 'TB', nodesep: 36, ranksep: 64 })
  graph.setDefaultEdgeLabel(() => ({}))
  for (const node of nodes) {
    graph.setNode(node.id, {
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
      rank: tierRankOf(node),
    })
  }
  for (const edge of edges) graph.setEdge(edge.source, edge.target)
  dagre.layout(graph)
  const positions = new Map<string, { x: number; y: number }>()
  for (const node of nodes) {
    const laid = graph.node(node.id) as { x: number; y: number } | undefined
    positions.set(node.id, {
      x: (laid?.x ?? 0) - NODE_WIDTH / 2,
      y: (laid?.y ?? 0) - NODE_HEIGHT / 2,
    })
  }
  return positions
}

export interface PortMapCanvasProps {
  api: ApiClient
  view: PortMapViewState
  graphVersion: number
  keyHandler: RefObject<ScreenKeyHandler | null>
  onOpen(nodeId: string): void
  onOpenProof(itemId: string): void
  onRefreshCounts?: (() => Promise<void> | void) | undefined
  onClear(): void
  /** Move the person's hands to the search field to narrow the filter. */
  onNarrow(): void
  onSummary(summary: string): void
}

/**
 * The Port map canvas (ticket 5): the same filtered set as the list, drawn
 * by dagre in tier layers with real relation edges between drawn nodes.
 * At most CANVAS_NODE_CAP nodes: the request limit bounds the page and the
 * total names the subset when the filter admits more. One-hop expand rides
 * the parent query; the detail pane reads the node route and its item's
 * proof. Criteria editing stays on the proof detail route (decision D32):
 * the canvas only navigates there via Open item.
 */
export function PortMapCanvas(props: PortMapCanvasProps) {
  const { api, view, graphVersion, keyHandler, onOpen, onOpenProof, onRefreshCounts } = props
  const { onClear, onNarrow } = props
  const { onSummary } = props
  const [baseNodes, setBaseNodes] = useState<GraphNode[]>([])
  const [baseEdges, setBaseEdges] = useState<MapEdgeRef[]>([])
  const [proposedEdges, setProposedEdges] = useState<MapEdgeRef[]>([])
  const [showProposed, setShowProposed] = useState(false)
  const [extraNodes, setExtraNodes] = useState<GraphNode[]>([])
  const [extraEdges, setExtraEdges] = useState<MapEdgeRef[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<ApiError | null>(null)
  const [nonce, setNonce] = useState(0)
  const [proofs, setProofs] = useState<Map<string, ItemReadView>>(new Map())
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<NodeDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [expanded, setExpanded] = useState<Map<string, number>>(new Map())
  const [expandingId, setExpandingId] = useState<string | null>(null)
  const proofRequested = useRef<Set<string>>(new Set())

  const canvasTier = canvasTierOf(view)
  const queryKey = `${view.repo}|${view.kind}|${canvasTier}|${view.q}`

  // The canvas page: one bounded server request (limit is the cap), with the
  // among-page edges the route adds for edges=1. A late answer is dropped.
  // biome-ignore lint/correctness/useExhaustiveDependencies: nonce and graphVersion retrigger the fetch.
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    void api
      .map({
        repo: view.repo,
        kind: view.kind,
        tier: canvasTier,
        q: view.q,
        limit: CANVAS_NODE_CAP,
        offset: 0,
        edges: true,
        proposed: true,
      })
      .then((page) => {
        if (cancelled) return
        setBaseNodes(page.nodes)
        setBaseEdges(page.edges ?? [])
        setProposedEdges(page.proposedEdges ?? [])
        setExtraNodes([])
        setExtraEdges([])
        setExpanded(new Map())
        setTotal(page.total)
        setFocusedId(page.nodes[0]?.id ?? null)
        setSelectedId(null)
        setDetail(null)
        setLoading(false)
      })
      .catch((caught: unknown) => {
        if (cancelled) return
        setError(caught as ApiError)
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [api, view.repo, view.kind, canvasTier, view.q, nonce, graphVersion])

  const nodes = useMemo(() => dedupeNodes([...baseNodes, ...extraNodes]), [baseNodes, extraNodes])
  const drawnIds = useMemo(() => new Set(nodes.map((node) => node.id)), [nodes])
  const edges = useMemo(
    () => drawnEdges([...baseEdges, ...extraEdges], drawnIds),
    [baseEdges, extraEdges, drawnIds],
  )
  // Pending mapping proposals (ticket #18): hidden by default, dashed when
  // the owner turns on Show proposed links, and never over a confirmed edge.
  const proposedDrawn = useMemo(() => {
    if (!showProposed) return []
    const solidPairs = new Set(
      edges.map((edge) => `${edge.source}|${edge.target}|${edge.relation}`),
    )
    return drawnEdges(proposedEdges, drawnIds).filter(
      (edge) => !solidPairs.has(`${edge.source}|${edge.target}|${edge.relation}`),
    )
  }, [showProposed, proposedEdges, drawnIds, edges])

  // Proof reads for the linked items among drawn nodes: conformance words.
  const linkedIds = useMemo(() => linkedItemIdsOf(nodes), [nodes])
  useEffect(() => {
    for (const id of linkedIds) {
      if (proofRequested.current.has(id)) continue
      proofRequested.current.add(id)
      void api
        .item(id)
        .then((item) =>
          setProofs((current) => {
            const next = new Map(current)
            next.set(id, item)
            return next
          }),
        )
        .catch(() => undefined)
    }
  }, [api, linkedIds])

  const conformanceById = useMemo(() => {
    const map = new Map<string, NodeConformance>()
    for (const node of nodes) map.set(node.id, nodeConformance(node, proofs))
    return map
  }, [nodes, proofs])

  const positions = useMemo(
    () => layoutPositions(nodes, [...edges, ...proposedDrawn]),
    [nodes, edges, proposedDrawn],
  )

  const flowNodes = useMemo<PortMapFlowNode[]>(
    () =>
      nodes.map((node) => ({
        id: node.id,
        type: 'portMap',
        position: positions.get(node.id) ?? { x: 0, y: 0 },
        data: {
          node,
          conformance: conformanceById.get(node.id) ?? nodeConformance(node, proofs),
          focused: node.id === focusedId,
          selected: node.id === selectedId,
        },
      })),
    [nodes, positions, conformanceById, proofs, focusedId, selectedId],
  )
  // Dagre owns positions and the memo above owns the drawn set; the flow
  // renderer's own dimension changes are applied back so nodes measure and
  // edges anchor (dragging stays off).
  const [renderedNodes, setRenderedNodes] = useState<PortMapFlowNode[]>(flowNodes)
  useEffect(() => {
    setRenderedNodes(flowNodes)
  }, [flowNodes])
  const onNodesChange = useCallback<OnNodesChange<PortMapFlowNode>>((changes) => {
    setRenderedNodes((current) => changes.applyTo(current))
  }, [])

  const flowEdges = useMemo<Edge[]>(
    () => [
      ...edges.map((edge) => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        label: edge.relation === '' ? undefined : edge.relation,
      })),
      ...proposedDrawn.map((edge) => ({
        id: edge.id,
        source: edge.source,
        target: edge.target,
        label: edge.relation === '' ? 'ports_to proposed' : `${edge.relation} proposed`,
        style: { strokeDasharray: '6 4' },
        data: { proposed: true },
      })),
    ],
    [edges, proposedDrawn],
  )

  const focusedNode = nodes.find((node) => node.id === focusedId) ?? null
  const focusedConformance =
    focusedNode === null ? null : (conformanceById.get(focusedNode.id) ?? null)
  const announcement =
    focusedNode === null || focusedConformance === null
      ? ''
      : `Focused: ${focusedNode.label}, ${focusedNode.kind}, ${nodeTierLabels(focusedNode).join(', ') || 'No tier'}, conformance ${focusedConformance.label}`

  const moveFocus = useCallback(
    (delta: number): void => {
      if (nodes.length === 0) return
      const current = nodes.findIndex((node) => node.id === focusedId)
      const next = Math.min(Math.max((current === -1 ? 0 : current) + delta, 0), nodes.length - 1)
      setFocusedId(nodes[next]?.id ?? null)
    },
    [nodes, focusedId],
  )

  const selectNode = useCallback((nodeId: string): void => {
    setFocusedId(nodeId)
    setSelectedId(nodeId)
  }, [])

  const expandNode = useCallback(
    async (nodeId: string): Promise<void> => {
      if (expandingId === nodeId) return
      const remaining = CANVAS_NODE_CAP - nodes.length
      if (remaining <= 0) return
      setExpandingId(nodeId)
      try {
        const [neighbours, nodeDetail] = await Promise.all([
          api.map({
            repo: '',
            kind: '',
            tier: '',
            q: '',
            limit: remaining,
            offset: 0,
            parent: nodeId,
            direction: 'both',
          }),
          api.node(nodeId).catch(() => null),
        ])
        const relationByOther = new Map<string, string>()
        for (const edge of nodeDetail?.edges ?? []) {
          if (!relationByOther.has(edge.other.id)) relationByOther.set(edge.other.id, edge.relation)
        }
        const fresh = neighbours.nodes.filter((node) => !drawnIds.has(node.id))
        setExtraNodes((current) => dedupeNodes([...current, ...fresh]))
        setExtraEdges((current) => {
          const added: MapEdgeRef[] = []
          for (const neighbour of neighbours.nodes) {
            const relation = relationByOther.get(neighbour.id) ?? ''
            const source = relationByOther.has(neighbour.id)
              ? (nodeDetail?.edges.find((edge) => edge.other.id === neighbour.id)?.direction ??
                  'out') === 'out'
                ? nodeId
                : neighbour.id
              : nodeId
            added.push({
              id: `expand-${nodeId}-${neighbour.id}-${relation}`,
              source,
              target: source === nodeId ? neighbour.id : nodeId,
              relation,
            })
          }
          return [...current, ...added]
        })
        setExpanded((current) => {
          const next = new Map(current)
          next.set(nodeId, neighbours.total)
          return next
        })
      } catch {
        // The expand note stays absent; the detail pane keeps its actions.
      } finally {
        setExpandingId(null)
      }
    },
    [api, expandingId, nodes.length, drawnIds],
  )

  // The shell keys (arrows, j and k, Space, Enter) drive canvas focus while
  // it is mounted; Space expands the focused node one hop, Enter selects it.
  useEffect(() => {
    keyHandler.current = {
      move: (delta) => moveFocus(delta),
      peek: () => {
        if (focusedId !== null) void expandNode(focusedId)
      },
      open: () => {
        if (focusedId !== null) selectNode(focusedId)
      },
    }
    return () => {
      keyHandler.current = null
    }
  })

  // Left and right arrows and E ride the canvas container itself; the shell
  // owns up and down so a key never moves focus twice.
  const onCanvasKeyDown = (event: { key: string; preventDefault(): void }): void => {
    if (event.key === 'ArrowRight') {
      event.preventDefault()
      moveFocus(1)
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      moveFocus(-1)
    } else if (event.key === 'e' || event.key === 'E') {
      if (focusedId !== null) void expandNode(focusedId)
    }
  }

  // The selected node's detail: its context item speaks for conformance and
  // the Open item action when the node itself carries no linked item.
  useEffect(() => {
    if (selectedId === null) {
      setDetail(null)
      return
    }
    let cancelled = false
    setDetailLoading(true)
    void api
      .node(selectedId)
      .then((answer) => {
        if (cancelled) return
        setDetail(answer)
        setDetailLoading(false)
        const contextId = answer.contextItem?.id ?? answer.linkedItems?.[0]?.id ?? null
        if (contextId !== null && !proofRequested.current.has(contextId)) {
          proofRequested.current.add(contextId)
          void api
            .item(contextId)
            .then((item) =>
              setProofs((current) => {
                const next = new Map(current)
                next.set(contextId, item)
                return next
              }),
            )
            .catch(() => undefined)
        }
      })
      .catch(() => {
        if (!cancelled) setDetailLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [api, selectedId])

  const selectedNode = nodes.find((node) => node.id === selectedId) ?? null
  const paneItemId =
    selectedNode === null
      ? null
      : (detail?.linkedItems?.[0]?.id ??
        selectedNode.linkedItems?.[0]?.id ??
        detail?.contextItem?.id ??
        null)
  const paneConformance =
    selectedNode === null ? null : nodeConformance(selectedNode, proofs, () => paneItemId)

  useEffect(() => {
    if (nodes.length === 0) {
      onSummary('')
      return
    }
    onSummary(
      total > CANVAS_NODE_CAP
        ? `${exactCount(nodes.length)} of ${exactCount(total)} matching nodes drawn, first ${CANVAS_NODE_CAP} only`
        : `${exactCount(nodes.length)} nodes drawn`,
    )
  }, [nodes.length, total, onSummary])

  if (loading && nodes.length === 0) {
    return <Skeleton rows={8} label="Loading the Port map canvas" />
  }
  if (error !== null) {
    return (
      <ErrorPanel
        error={error}
        onRetry={() => setNonce((value) => value + 1)}
        title="The Port map canvas did not load"
      />
    )
  }
  if (!loading && nodes.length === 0) {
    return (
      <NoResultsEmptyState
        title="No nodes match these filters"
        description={`Nothing matches ${filterDescription(view) || 'the current filters'}. Clear them to see nodes on the canvas again.`}
        onClear={onClear}
      />
    )
  }

  const capped = total > CANVAS_NODE_CAP
  const queryForLayout = `${queryKey}|${graphVersion}|${nonce}`

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <p className="pb-2 text-caption text-muted">
        Canvas draws the filtered set, at most {CANVAS_NODE_CAP} nodes.{' '}
        {capped
          ? `The filter matches ${exactCount(total)} nodes, so this is a subset: the first ${CANVAS_NODE_CAP}.`
          : `All ${exactCount(nodes.length)} matching nodes are drawn, in tier layers.`}{' '}
        Arrow keys, j and k move focus; Space or E expands one hop; Enter selects.
      </p>
      <label className="flex items-center gap-2 pb-2 text-body-sm text-text-2">
        <input
          type="checkbox"
          checked={showProposed}
          onChange={(event) => setShowProposed(event.target.checked)}
        />
        Show proposed links
        {showProposed
          ? proposedDrawn.length === 0
            ? ' (none pending among drawn nodes)'
            : ` (${proposedDrawn.length} pending, dashed)`
          : ' (pending mapping proposals are hidden)'}
      </label>
      {capped ? (
        <div
          role="note"
          className="mb-3 flex flex-wrap items-center gap-3 rounded-card border border-rule-strong bg-surface-2 px-3 py-2 text-body-sm text-text-2"
        >
          <p className="min-w-0 flex-1">
            Cap reached: {exactCount(total)} nodes match, and the canvas never draws more than{' '}
            {CANVAS_NODE_CAP}. Narrow the filter to choose a different subset.
          </p>
          <Button variant="default" onClick={onNarrow}>
            Narrow the filter
          </Button>
        </div>
      ) : null}
      <div
        role="application"
        aria-label="Port map canvas"
        tabIndex={0}
        onKeyDown={onCanvasKeyDown}
        className="relative min-h-[320px] flex-1 overflow-hidden rounded-card border border-rule bg-surface"
      >
        <div aria-live="polite" role="status" className="sr-only">
          {announcement}
        </div>
        <ReactFlow
          key={queryForLayout}
          nodes={renderedNodes}
          edges={flowEdges}
          onNodesChange={onNodesChange}
          deleteKeyCode={null}
          onNodeClick={(_, node) => selectNode(node.id)}
          nodeTypes={NODE_TYPES}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          fitView
          fitViewOptions={{ padding: 0.15 }}
          minZoom={0.1}
          maxZoom={2}
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} gap={24} size={1} />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
      {selectedNode === null || paneConformance === null ? null : (
        <CanvasDetailPane
          api={api}
          node={selectedNode}
          detail={detail}
          conformance={paneConformance}
          itemId={paneItemId}
          loading={detailLoading}
          expanding={expandingId === selectedNode.id}
          expandedCount={expanded.get(selectedNode.id) ?? null}
          drawn={nodes.length}
          onExpand={() => void expandNode(selectedNode.id)}
          onOpen={() => onOpen(selectedNode.id)}
          onOpenProof={onOpenProof}
          onRefreshCounts={onRefreshCounts}
        />
      )}
    </div>
  )
}

/** The selected node's words under the canvas: facts, conformance, and its actions. */
function CanvasDetailPane({
  api,
  node,
  detail,
  conformance,
  itemId,
  loading,
  expanding,
  expandedCount,
  drawn,
  onExpand,
  onOpen,
  onOpenProof,
  onRefreshCounts,
}: {
  api: ApiClient
  node: GraphNode
  detail: NodeDetail | null
  conformance: NodeConformance
  itemId: string | null
  loading: boolean
  expanding: boolean
  expandedCount: number | null
  drawn: number
  onExpand(): void
  onOpen(): void
  onOpenProof(itemId: string): void
  onRefreshCounts?: (() => Promise<void> | void) | undefined
}) {
  const tiers = nodeTierLabels(node)
  return (
    <section aria-label={`Selected node ${node.label}`} className="border-t border-rule pt-3">
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="min-w-0 text-body font-semibold break-words text-text">{node.label}</h3>
        <span className="text-body-sm text-text-2">
          <ConformanceMark conformance={conformance} />
        </span>
        <span className="flex flex-wrap gap-2">
          <Button variant="default" onClick={onExpand} pending={expanding}>
            Expand one hop
          </Button>
          <Button variant="default" onClick={onOpen}>
            Open node page
          </Button>
        </span>
      </div>
      <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-body-sm">
        <dt className="text-muted">Kind</dt>
        <dd className="text-text-2">{node.kind}</dd>
        <dt className="text-muted">Repository</dt>
        <dd className="text-text-2">{node.repo}</dd>
        <dt className="text-muted">Tier</dt>
        <dd className="text-text-2">
          {tiers.length === 0 ? 'No tier' : tiers.join(', ')}
          {node.tiers.map((tier) => ` (${tierLabelOf(tier)})`).join('')}
        </dd>
        <dt className="text-muted">Conformance</dt>
        <dd className="text-text-2">{conformance.label}</dd>
        {conformance.proofTier === undefined ? null : (
          <>
            <dt className="text-muted">Source pointer</dt>
            <dd className="font-mono break-all text-text-2">
              {conformance.proofTier.sourcePointer}
            </dd>
            <dt className="text-muted">Target pointer</dt>
            <dd className="font-mono break-all text-text-2">
              {conformance.proofTier.targetPointer ?? 'No target pointer recorded'}
            </dd>
            {conformance.proofTier.rationale === undefined ? null : (
              <>
                <dt className="text-muted">Rationale</dt>
                <dd className="text-text-2">{conformance.proofTier.rationale}</dd>
              </>
            )}
            {conformance.legacyExtractionGap === true ? (
              <>
                <dt className="text-muted">Legacy outcome</dt>
                <dd className="text-text-2">
                  Stored as excepted for an extraction gap; kept readable and not reclassified. It
                  does not pass as a complete conformance claim or an approved exception.
                </dd>
              </>
            ) : null}
          </>
        )}
        {conformance.exception === undefined ? null : (
          <>
            <dt className="text-muted">Exception</dt>
            <dd className="text-text-2">
              {conformance.exception.sourceBehaviour} to {conformance.exception.targetDifference}{' '}
              (tier {conformance.exception.tier}: {conformance.exception.reason}
              {conformance.exception.approver === undefined
                ? ''
                : `, approved by ${conformance.exception.approver}`}
              )
            </dd>
          </>
        )}
        {conformance.outcome === 'excepted' && conformance.exception === undefined ? (
          <>
            <dt className="text-muted">Exception</dt>
            <dd className="text-text-2">
              Excepted on {itemId ?? 'its port item'}; the exception record is on its proof detail.
            </dd>
          </>
        ) : null}
        <dt className="text-muted">Port item</dt>
        <dd className="flex flex-wrap items-center gap-2 text-text-2">
          {itemId === null ? (
            <span>
              No port item yet. Seed one from the capability list; its criteria are edited on its
              proof detail.
            </span>
          ) : (
            <>
              <span>Port item {itemId}</span>
              <Button
                variant="link"
                aria-label={`Open item ${itemId}`}
                onClick={() => onOpenProof(itemId)}
              >
                Open item
              </Button>
              <span className="text-caption text-muted">
                Criteria are edited on the proof detail, never here.
              </span>
            </>
          )}
        </dd>
        {isSelectableKind(node.kind) ? (
          <>
            <dt className="text-muted">Migration unit</dt>
            <dd className="text-text-2">
              <SelectUnitAction
                api={api}
                nodeId={node.id}
                nodeKind={node.kind}
                onOpenProof={onOpenProof}
                onRefreshCounts={onRefreshCounts}
              />
            </dd>
          </>
        ) : null}
        {(detail?.features ?? node.features) === undefined ||
        (detail?.features ?? node.features)?.length === 0 ? null : (
          <>
            <dt className="text-muted">Discovered features</dt>
            <dd className="text-text-2">
              <FeatureAnnotations
                features={detail?.features ?? node.features}
                featuresTotal={detail?.featuresTotal ?? node.featuresTotal}
              />
            </dd>
          </>
        )}
      </dl>
      <p className="pt-2 text-caption text-muted">
        {loading ? 'Loading node details. ' : ''}
        {expandedCount === null
          ? 'One hop is not expanded yet.'
          : expandedCount === 0
            ? 'No neighbours are recorded one hop from this node.'
            : `${exactCount(expandedCount)} neighbour${expandedCount === 1 ? '' : 's'} one hop away (${exactCount(drawn)} nodes drawn in all).`}
      </p>
    </section>
  )
}

export default PortMapCanvas
