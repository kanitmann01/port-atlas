import { useId } from 'react'
import type { NodeDetail } from '../api/types.ts'
import { Chip } from './controls/Chip.tsx'
import { shortCommit } from './JobProgress.tsx'

/**
 * The provenance and edges of one graph node, rendered from whatever the
 * server returned: an unknown kind needs no console change.
 */
export function NodeFacts({
  detail,
  onOpen,
}: {
  detail: NodeDetail
  onOpen(nodeId: string): void
}) {
  const edgesId = useId()
  const { node, commit, edges } = detail
  return (
    <>
      <section aria-labelledby={`${edgesId}-facts`} className="border-b border-rule p-4">
        <p className="font-mono text-caption break-all text-muted">{node.id}</p>
        <h2 id={`${edgesId}-facts`} className="text-title font-semibold break-words text-text">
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
        </dl>
      </section>
      <section aria-labelledby={edgesId} className="p-4">
        <h3 id={edgesId} className="mb-2 text-body font-semibold text-text">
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
                <button
                  type="button"
                  onClick={() => onOpen(edge.other.id)}
                  className="min-h-6 min-w-6 rounded-inner text-left text-text underline decoration-rule-strong underline-offset-4 hover:decoration-muted"
                >
                  {edge.other.label}
                </button>
                <Chip muted>{edge.other.kind}</Chip>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  )
}
