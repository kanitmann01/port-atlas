import { Handle, type Node, type NodeProps, Position } from '@xyflow/react'
import type { GraphNode } from '../api/types.ts'
import { Icon, type IconName } from '../kit/Icon.tsx'
import { type ConformanceOutcome, type NodeConformance, nodeTierLabels } from './port-map-view.ts'

/** What one canvas node draws: the graph row, its conformance, and focus state. */
export interface PortMapCanvasNodeData {
  [key: string]: unknown
  node: GraphNode
  conformance: NodeConformance
  focused: boolean
  selected: boolean
}

/** The flow node type this screen draws. */
export type PortMapFlowNode = Node<PortMapCanvasNodeData, 'portMap'>

/** The shape beside each conformance label: meaning is never colour alone. */
const CONFORMANCE_ICONS: Record<ConformanceOutcome, IconName> = {
  matched: 'pass',
  mismatched: 'fail',
  'genuinely-not-applicable': 'inapplicable',
  'extraction-unavailable': 'unavailable',
  missing: 'diamond',
  excepted: 'waive',
  'not-assessed': 'unassessed',
}

/** The conformance shape and its written label, shared by node and detail pane. */
export function ConformanceMark({ conformance }: { conformance: NodeConformance }) {
  return (
    <span className="inline-flex flex-none items-center gap-1.5">
      <span aria-hidden="true" className="inline-flex text-text-2">
        <Icon name={CONFORMANCE_ICONS[conformance.outcome]} />
      </span>
      <span>{conformance.label}</span>
    </span>
  )
}

/**
 * One drawn Port map node: its label, kind and tiers in words, and its
 * conformance as a shape plus a text label. Focus and selection add a
 * border shape on top of the words, never instead of them.
 */
export function PortMapCanvasNode({ data }: NodeProps<PortMapFlowNode>) {
  const { node, conformance, focused, selected } = data
  const tiers = nodeTierLabels(node)
  const tierText = tiers.length === 0 ? 'No tier' : tiers.join(', ')
  const border = focused ? 'border-focus' : selected ? 'border-accent' : 'border-rule-strong'
  return (
    <div className={`w-55 rounded-card border bg-surface-2 px-3 py-2 text-text ${border}`}>
      <Handle type="target" position={Position.Top} isConnectable={false} />
      <p className="truncate text-body-sm font-medium" title={node.label}>
        {node.label}
      </p>
      <p className="truncate text-caption text-muted" title={`${node.kind}, ${tierText}`}>
        {node.kind} · {tierText}
      </p>
      <div className="mt-1 text-caption text-text-2">
        <ConformanceMark conformance={conformance} />
      </div>
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
    </div>
  )
}
