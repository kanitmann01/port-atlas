import type { Hono } from 'hono'
import type { ResourceContext } from '../context.ts'
import { buildPins, readCurrentBuild } from '../graph-facts.ts'

/**
 * GET /api/health, no cookie needed.
 * Answers { "status": "ok", "version": "<app version>",
 *           "build": { "id", "builtAt", "pins": { "<repository>": "<commit>" } } | null }
 * Liveness only: it reads the current build record and never runs git.
 */
export function healthResource(app: Hono, context: ResourceContext): void {
  app.get('/api/health', (c) => {
    const record = readCurrentBuild(context.workspace)
    return c.json({
      status: 'ok',
      version: context.version,
      build:
        record === null
          ? null
          : { id: record.id, builtAt: record.metadata.builtAt, pins: buildPins(record.metadata) },
    })
  })
}
