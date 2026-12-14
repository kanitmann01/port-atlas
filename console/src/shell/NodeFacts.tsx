import { useId } from 'react'
import type { Status } from '../../../src/shared/vocab.ts'
import type { ApiClient } from '../api/client.ts'
import type { LinkedItemRef, NodeDetail, NodeEdgeGroup } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { Chip } from '../kit/Chip.tsx'
import { STATUS_LABELS, StatusTag } from '../kit/StatusTag.tsx'
import { shortCommit } from './JobProgress.tsx'
import { NodeEdges } from './NodeEdges.tsx'
import { FeatureAnnotations, isSelectableKind, SelectUnitAction } from './SelectUnitAction.tsx'

/** Whether a server status word is one the StatusTag knows. */
function asStatus(value: string): Status | null {
  return (Object.keys(STATUS_LABELS) as string[]).includes(value) ? (value as Status) : null
}

/** The status word of one linked item, labelled, for the Part-of line. */
function statusWord(item: LinkedItemRef): string {
  const status = asStatus(item.status)
  return status === null ? item.status : STATUS_LABELS[status]
}

/**
 * The provenance and edges of one graph node, rendered from whatever the
 * server returned: an unknown kind needs no console change. Capability nodes
 * carry the port item selection (ticket 122); every other node shows its
 * Part-of context line instead, with no select action.
 */
export function NodeFacts({
  api,
  detail,
  onOpen,
  onOpenProof,
  onRefreshCounts,
  onShowAll,
}: {
  /** The select-as-migration-unit action needs the client (ticket 147). */
  api?: ApiClient | undefined
  detail: NodeDetail
  onOpen(nodeId: string): void
  /** Open the proof detail route for a linked port item (ticket 120). */
  onOpenProof?: ((itemId: string) => void) | undefined
  /** Re-read the rail counts after a successful migration-unit selection. */
  onRefreshCounts?: (() => Promise<void> | void) | undefined
  /** Open the paged list for one connection group (the full node page only). */
  onShowAll?: ((group: NodeEdgeGroup) => void) | undefined
}) {
  const factsId = useId()
  const { node, commit, edges } = detail
  const linkedItems =
    detail.linkedItems ?? (detail.linkedItemIds ?? []).map((id) => ({ id, status: '' }))
  const firstItem = linkedItems[0] ?? detail.contextItem ?? null
  const firstStatus = firstItem === null ? null : asStatus(firstItem.status)
  const ancestor = detail.ancestorCapability ?? null
  const contextText =
    ancestor === null
      ? 'Not under any capability'
      : `Part of ${ancestor.label}${detail.contextItem == null ? ' / No port item yet' : ''}`
  return (
    <>
      <section aria-labelledby={factsId} className="border-b border-rule p-4">
        <p className="font-mono text-caption break-all text-muted">{node.id}</p>
        <h2 id={factsId} className="text-title font-semibold break-words text-text">
          {node.label}
        </h2>
        <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-body-sm">
          <dt className="text-muted">Repository</dt>
          <dd className="text-text-2">{node.repo}</dd>
          <dt className="text-muted">Path</dt>
          <dd className="font-mono break-all text-text-2">{node.file ?? 'No file'}</dd>
          <dt className="text-muted">Commit</dt>
          <dd className="font-mono text-text-2">{shortCommit(commit)}</dd>
          <dt className="text-muted">Kind</dt>
          <dd>
            <Chip>{node.kind}</Chip>
          </dd>
          <dt className="text-muted">Provenance</dt>
          <dd className="text-text-2">{node.provenance}</dd>
          {node.kind === 'Capability' ? (
            <>
              <dt className="text-muted">Port item</dt>
              <dd className="flex flex-col gap-1">
                {firstItem === null || firstItem.id === '' ? (
                  <span className="text-text-2">No port item yet</span>
                ) : (
                  <span className="flex flex-wrap items-center gap-2 text-text-2">
                    <span>Port item {firstItem.id}</span>
                    {firstStatus === null ? null : <StatusTag status={firstStatus} />}
                    {onOpenProof === undefined ? null : (
                      <Button
                        variant="link"
                        aria-label={`Open proof detail for ${firstItem.id}`}
                        onClick={() => onOpenProof(firstItem.id)}
                      >
                        Open item
                      </Button>
                    )}
                  </span>
                )}
              </dd>
            </>
          ) : (
            <>
              <dt className="text-muted">Context</dt>
              <dd className="text-text-2">
                {contextText}
                {detail.contextItem != null
                  ? ` / Port item ${statusWord(detail.contextItem)}`
                  : null}
                {detail.contextItem != null && ancestor === null
                  ? ` (${detail.contextItem.id})`
                  : null}
              </dd>
            </>
          )}
          {api === undefined || onOpenProof === undefined || !isSelectableKind(node.kind) ? null : (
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
          )}
          {detail.features === undefined || detail.features.length === 0 ? null : (
            <>
              <dt className="text-muted">Discovered features</dt>
              <dd className="text-text-2">
                <FeatureAnnotations
                  features={detail.features}
                  featuresTotal={detail.featuresTotal}
                />
              </dd>
            </>
          )}
        </dl>
      </section>
      <NodeEdges groups={detail.edgeGroups} edges={edges} onOpen={onOpen} onShowAll={onShowAll} />
    </>
  )
}
