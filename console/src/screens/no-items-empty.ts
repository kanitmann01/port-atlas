import type { StatusReport } from '../api/types.ts'
import { exactCount } from '../shell/counts.ts'

/**
 * The graph-built-but-no-items sentence (ticket 120), shared by the Items,
 * Board, Checklist and Review empty states: the graph is built and names
 * its node count, port items do not exist yet, and building or rebuilding
 * the graph does not create them. Null when no build exists, so callers
 * keep the build call to action in that state.
 */
export function noPortItemsSentence(status: StatusReport | null): string | null {
  if (status === null || status.build === null) return null
  return (
    `The graph is built (${exactCount(status.nodes)} nodes), but no port items exist yet, ` +
    'and building or rebuilding the graph does not create them.'
  )
}
