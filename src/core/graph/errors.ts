/** One edge whose endpoint is not a node of the build being written. */
export interface DanglingEdge {
  edgeId: string
  source: string
  target: string
  /** The endpoint ids that are missing, one or both of source and target. */
  missing: string[]
}

/** Base class for errors the graph store raises on purpose. */
export class GraphStoreError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GraphStoreError'
  }
}

/**
 * Thrown by `writeGraph` before anything is written. Carries up to ten
 * dangling edges for display plus the full count.
 */
export class DanglingEdgesError extends GraphStoreError {
  readonly dangling: readonly DanglingEdge[]
  readonly total: number

  constructor(dangling: readonly DanglingEdge[], total: number) {
    super(
      `${total} edge${total === 1 ? '' : 's'} reference nodes outside the build` +
        (total > dangling.length ? ` (showing ${dangling.length})` : ''),
    )
    this.name = 'DanglingEdgesError'
    this.dangling = dangling
    this.total = total
  }
}
