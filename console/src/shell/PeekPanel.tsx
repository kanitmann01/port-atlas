import type { ApiClient, ApiError } from '../api/client.ts'
import type { NodeDetail } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { Icon } from '../kit/Icon.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { NodeFacts } from './NodeFacts.tsx'

/** What the peek is showing: a node id, and its detail or its error. */
export interface PeekState {
  id: string
  detail: NodeDetail | null
  error: ApiError | null
}

/**
 * The right peek panel: a preview over the list, never a destination. It
 * shows one node's provenance and edges, and can promote to a full page.
 */
export function PeekPanel({
  api,
  state,
  onClose,
  onOpen,
  onRetry,
  onPromote,
  onOpenProof,
  onRefreshCounts,
}: {
  api?: ApiClient | undefined
  state: PeekState
  onClose(): void
  onOpen(nodeId: string): void
  onRetry(): void
  onPromote(): void
  onOpenProof?: ((itemId: string) => void) | undefined
  onRefreshCounts?: (() => Promise<void> | void) | undefined
}) {
  return (
    <aside
      aria-label="Details"
      className="flex min-h-0 w-[420px] flex-col overflow-hidden border-l border-rule bg-surface max-[1240px]:w-[360px] max-[1000px]:w-[320px]"
    >
      <header className="flex flex-none items-center gap-2 border-b border-rule px-4 py-2">
        <h2 className="grow text-body font-semibold text-text">Details</h2>
        {state.detail === null ? null : (
          <Button variant="quiet" onClick={onPromote}>
            Open page
          </Button>
        )}
        <Button variant="quiet" onClick={onClose} aria-label="Close details">
          <Icon name="close" />
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-auto">
        {state.error !== null ? (
          <div className="p-4">
            <ErrorPanel error={state.error} onRetry={onRetry} title="The details did not load" />
          </div>
        ) : state.detail === null ? (
          <div className="p-4">
            <Skeleton rows={4} label="Loading the details" />
          </div>
        ) : (
          <NodeFacts
            api={api}
            detail={state.detail}
            onOpen={onOpen}
            onOpenProof={onOpenProof}
            onRefreshCounts={onRefreshCounts}
          />
        )}
      </div>
    </aside>
  )
}
