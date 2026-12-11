import { useId } from 'react'
import type { NodeEdge } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { Chip } from '../kit/Chip.tsx'

/**
 * The edges of one node: where each goes, its relation and the kind at the
 * other end, each far node openable as a page.
 */
export function NodeEdges({
  edges,
  onOpen,
}: {
  edges: readonly NodeEdge[]
  onOpen(nodeId: string): void
}) {
  const headingId = useId()
  return (
    <section aria-labelledby={headingId} className="p-4">
      <h3 id={headingId} className="mb-2 text-body font-semibold text-text">
        Edges, {edges.length}
      </h3>
      {edges.length === 0 ? (
        <p className="text-body-sm text-muted">No edges for this node.</p>
      ) : (
        <ul className="grid gap-1.5">
          {edges.map((edge) => (
            <li key={edge.id} className="flex flex-wrap items-center gap-1.5 text-body-sm">
              <span className="text-muted">{edge.direction === 'out' ? 'to' : 'from'}</span>
              <Chip muted>{edge.relation}</Chip>
              <Button variant="link" onClick={() => onOpen(edge.other.id)}>
                {edge.other.label}
              </Button>
              <Chip muted>{edge.other.kind}</Chip>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
