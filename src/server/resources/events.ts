import { join } from 'node:path'
import type { Hono } from 'hono'
import { EventLog } from '../../core/events/log.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { failWithCode } from '../security.ts'

const DEFAULT_LIMIT = 25
const MAX_LIMIT = 100

/**
 * GET /api/events?limit= (ticket #155): the newest records of the
 * append-only event log, newest first, for the Runs screen progress
 * surface. Each row carries kind, subject, actor, time and the token
 * total when the event recorded usage; the before and after payloads
 * stay in the log file, because they can be large and the job history
 * above already names each run. A malformed log line refuses coded
 * instead of silently dropping events, like the charts read. This
 * route only reads.
 */
export function eventsResource(app: Hono, context: ResourceContext): void {
  app.get('/api/events', (c) => {
    const rawLimit = c.req.query('limit')
    let limit = DEFAULT_LIMIT
    if (rawLimit !== undefined && rawLimit !== '') {
      if (!/^\d+$/.test(rawLimit)) {
        return failWithCode(c, {
          code: SERVER_CODES.badRequest,
          message: 'The events limit is not valid',
          why: 'limit must be a plain non-negative number',
          fix: 'Send limit as a plain number, for example limit=25',
        })
      }
      limit = Math.min(Number.parseInt(rawLimit, 10), MAX_LIMIT)
    }
    const all = new EventLog(join(context.workspace.registryDir, 'events.jsonl')).read()
    const events = all
      .slice(Math.max(0, all.length - limit))
      .reverse()
      .map((event) => ({
        kind: event.kind,
        subjectId: event.subjectId,
        actor: event.actor,
        time: event.time,
        ...(event.tokens === undefined ? {} : { tokensTotal: event.tokens.total }),
      }))
    return c.json({ events, total: all.length })
  })
}
