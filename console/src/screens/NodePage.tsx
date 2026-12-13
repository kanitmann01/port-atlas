import type { ApiError } from '../api/client.ts'
import type { NodeDetail } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { Icon } from '../kit/Icon.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { NodeFacts } from '../shell/NodeFacts.tsx'

/** The node as the page's focus: the peek promoted to a full page. */
export function NodePage({
  detail,
  error,
  onBack,
  onOpen,
  onRetry,
  onOpenProof,
}: {
  detail: NodeDetail | null
  error: ApiError | null
  onBack(): void
  onOpen(nodeId: string): void
  onRetry(): void
  onOpenProof?: ((itemId: string) => void) | undefined
}) {
  return (
    <div className="h-full overflow-auto">
      <div className="border-b border-rule px-6 py-2 max-[1000px]:px-4">
        <Button variant="quiet" onClick={onBack}>
          <Icon name="arrowLeft" />
          Back to list
        </Button>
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
          <NodeFacts detail={detail} onOpen={onOpen} onOpenProof={onOpenProof} />
        </div>
      )}
    </div>
  )
}
