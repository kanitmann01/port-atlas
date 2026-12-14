import { useEffect, useState } from 'react'
import type { ApiClient, ApiError } from '../api/client.ts'
import type { GraphNode, NodeDetail, NodeEdgeGroup } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { Icon } from '../kit/Icon.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { exactCount } from '../shell/counts.ts'
import { NodeFacts } from '../shell/NodeFacts.tsx'
import { NeighborList, NodeChildren } from './NodeChildren.tsx'
import { connectionGroupHeading } from './port-map-view.ts'

/** One breadcrumb entry of the focused page stack. */
export interface NodeTrailEntry {
  id: string
  label: string
}

/**
 * The node as the page's focus: the peek promoted to a full page, and one
 * level of the drill-down stack (ticket 122). The breadcrumb returns to any
 * level, Back goes one level up, and a container page lists its children
 * one hop at a time below its facts and grouped connections.
 */
export function NodePage({
  api,
  detail,
  error,
  trail,
  backLabel,
  onBack,
  onCrumb,
  onOpen,
  onRetry,
  onOpenProof,
  onRefreshCounts,
}: {
  api?: ApiClient | undefined
  detail: NodeDetail | null
  error: ApiError | null
  trail?: readonly NodeTrailEntry[] | undefined
  backLabel?: string | undefined
  onBack(): void
  onCrumb?: ((index: number) => void) | undefined
  onOpen(nodeId: string): void
  onRetry(): void
  onOpenProof?: ((itemId: string) => void) | undefined
  onRefreshCounts?: (() => Promise<void> | void) | undefined
}) {
  const [expandedGroup, setExpandedGroup] = useState<NodeEdgeGroup | null>(null)
  const crumbs = trail ?? []
  const nodeId = detail?.node.id ?? null
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the node identity resets the list.
  useEffect(() => {
    setExpandedGroup(null)
  }, [nodeId])
  return (
    <div className="h-full overflow-auto">
      <div className="border-b border-rule px-6 py-2 max-[1000px]:px-4">
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="quiet" onClick={onBack}>
            <Icon name="arrowLeft" />
            {backLabel ?? 'Back'}
          </Button>
          {crumbs.length === 0 ? null : (
            <nav aria-label="Breadcrumb" className="flex flex-wrap items-center gap-1 text-body-sm">
              <Button variant="link" onClick={() => onCrumb?.(-1)} aria-label="Port map">
                Port map
              </Button>
              {crumbs.map((crumb, index) => {
                const isCurrent = index === crumbs.length - 1
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: a trail may revisit one node, so position is part of the key.
                  <span key={`${crumb.id}-${index}`} className="flex items-center gap-1">
                    <span aria-hidden="true" className="text-muted">
                      /
                    </span>
                    {isCurrent ? (
                      <span aria-current="page" className="text-text">
                        {crumb.label}
                      </span>
                    ) : (
                      <Button variant="link" onClick={() => onCrumb?.(index)}>
                        {crumb.label}
                      </Button>
                    )}
                  </span>
                )
              })}
            </nav>
          )}
        </div>
      </div>
      {error !== null ? (
        <div className="p-6">
          <ErrorPanel error={error} onRetry={onRetry} title="The node did not load" />
        </div>
      ) : detail === null ? (
        <div className="p-6">
          <Skeleton rows={4} label="Loading the node" />
        </div>
      ) : (
        <div className="max-w-[860px]">
          <NodeFacts
            api={api}
            detail={detail}
            onOpen={onOpen}
            onOpenProof={onOpenProof}
            onRefreshCounts={onRefreshCounts}
            onShowAll={(group) => setExpandedGroup(group)}
          />
          {api === undefined ? null : <NodeChildren api={api} node={detail.node} onOpen={onOpen} />}
          {api === undefined || expandedGroup === null ? null : (
            <ExpandedGroupList
              api={api}
              node={detail.node}
              group={expandedGroup}
              onOpen={onOpen}
              onClose={() => setExpandedGroup(null)}
            />
          )}
        </div>
      )}
    </div>
  )
}

/** The paged list behind one connection group's Show all: every neighbour, server-paged. */
function ExpandedGroupList({
  api,
  node,
  group,
  onOpen,
  onClose,
}: {
  api: ApiClient
  node: GraphNode
  group: NodeEdgeGroup
  onOpen(nodeId: string): void
  onClose(): void
}) {
  const heading = connectionGroupHeading(group)
  return (
    <section aria-label={`All ${group.count} ${heading}`} className="border-b border-rule p-4">
      <div className="mb-2 flex flex-wrap items-center gap-3">
        <h3 className="text-body font-semibold text-text">
          All {exactCount(group.count)} {heading.toLowerCase()}
        </h3>
        <Button variant="link" onClick={onClose}>
          Close list
        </Button>
      </div>
      <NeighborList
        api={api}
        parent={node.id}
        heading={heading}
        empty="None recorded"
        relation={group.relation}
        direction={group.direction}
        kind={group.otherKind}
        tier={group.tier === 'none' ? undefined : group.tier}
        grouping="none"
        detail={(child) => child.file ?? child.kind}
        search=""
        onOpen={onOpen}
      />
    </section>
  )
}
