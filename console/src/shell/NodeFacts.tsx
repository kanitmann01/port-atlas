import { useId } from 'react'
import type { NodeDetail } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { Chip } from '../kit/Chip.tsx'
import { shortCommit } from './JobProgress.tsx'
import { NodeEdges } from './NodeEdges.tsx'

/**
 * The provenance and edges of one graph node, rendered from whatever the
 * server returned: an unknown kind needs no console change.
 */
export function NodeFacts({
  detail,
  onOpen,
  onOpenProof,
}: {
  detail: NodeDetail
  onOpen(nodeId: string): void
  /** Open the proof detail route for a linked port item (ticket 120). */
  onOpenProof?: ((itemId: string) => void) | undefined
}) {
  const factsId = useId()
  const { node, commit, edges } = detail
  const linkedItemIds = detail.linkedItemIds ?? []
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
          {linkedItemIds.length === 0 ? null : (
            <>
              <dt className="text-muted">Port item</dt>
              <dd className="flex flex-col gap-1">
                {linkedItemIds.map((itemId) => (
                  <span key={itemId} className="flex flex-wrap items-center gap-2 text-text-2">
                    <span>Port item {itemId}</span>
                    {onOpenProof === undefined ? null : (
                      <Button
                        variant="link"
                        aria-label={`Open proof detail for ${itemId}`}
                        onClick={() => onOpenProof(itemId)}
                      >
                        Proof detail
                      </Button>
                    )}
                  </span>
                ))}
              </dd>
            </>
          )}
        </dl>
      </section>
      <NodeEdges edges={edges} onOpen={onOpen} />
    </>
  )
}
