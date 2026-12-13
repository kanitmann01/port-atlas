import { join } from 'node:path'
import type { Hono } from 'hono'
import { buildScopeBurnCharts, leafItemIds } from '../../core/events/charts.ts'
import { EventLog } from '../../core/events/log.ts'
import { loadPortItems } from '../../core/registry/items.ts'
import type { ResourceContext } from '../context.ts'

/**
 * GET /api/overview/charts (ticket #31)
 * The scope and burn series for Overview, replayed from the append-only
 * event log at registry/events.jsonl over the leaf item population. This
 * route only reads: it adds no logging, and a fixed log gives fixed
 * points. A malformed log line throws and the app error anatomy answers,
 * exactly as the other log-reading resources behave.
 */
export function chartsResource(app: Hono, context: ResourceContext): void {
  app.get('/api/overview/charts', (c) => {
    const registryDir = context.workspace.registryDir
    const events = new EventLog(join(registryDir, 'events.jsonl')).read()
    const charts = buildScopeBurnCharts(events, leafItemIds(loadPortItems(registryDir)))
    return c.json(charts)
  })
}
