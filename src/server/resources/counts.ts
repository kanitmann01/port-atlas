import type { Hono } from 'hono'
import type { ResourceContext } from '../context.ts'
import { openGraphStore } from '../graph-facts.ts'

/**
 * GET /api/counts
 * The rail's count slots, one key per destination:
 * { "counts": { overview, items, board, map, flows, checklist, tickets, review, runs } }
 * A number is shown only where it is real; null means unknown and stays empty.
 * This ticket knows the Port map count (nodes in the current build) and the
 * empty item registry (0). Later tickets fill the rest of the same object.
 */
export function countsResource(app: Hono, context: ResourceContext): void {
  app.get('/api/counts', (c) => {
    const store = openGraphStore(context.workspace)
    let map: number | null = null
    try {
      if (store !== null && store.currentBuild() !== null) map = store.stats().nodes.total
    } finally {
      store?.close()
    }
    return c.json({
      counts: {
        overview: null,
        items: 0,
        board: null,
        map,
        flows: null,
        checklist: null,
        tickets: null,
        review: null,
        runs: null,
      },
    })
  })
}
