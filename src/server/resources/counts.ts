import type { Hono } from 'hono'
import { loadPortItems } from '../../core/registry/items.ts'
import { countStatuses, deriveStatus, isExceptedProof } from '../../core/status/engine.ts'
import type { ResourceContext } from '../context.ts'
import { openGraphStore } from '../graph-facts.ts'

/**
 * GET /api/counts
 * The rail's count slots, one key per destination:
 * { "counts": { overview, items, board, map, flows, checklist, tickets, review, runs } }
 * A number is shown only where it is real; null means unknown and stays empty.
 * This ticket knows the Port map count (nodes in the current build) and the
 * registry item count, with `itemCounts` beside it so excepted-but-done work
 * stays visible. Later tickets fill the rest of the same object.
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
    const items = loadPortItems(context.workspace.registryDir)
    const itemCounts = countStatuses(
      items.map((item) => {
        const derived = deriveStatus(item, [])
        const done = derived.status === 'verified'
        return { status: derived.status, excepted: done && isExceptedProof(item.proof) }
      }),
    )
    return c.json({
      counts: {
        overview: null,
        items: items.length,
        board: null,
        map,
        flows: null,
        checklist: null,
        tickets: null,
        review: null,
        runs: null,
      },
      itemCounts,
    })
  })
}
