import { join } from 'node:path'
import type { Hono } from 'hono'
import { EventLog } from '../../core/events/log.ts'
import {
  annotateEvent,
  loadEventAnnotations,
  loadIdentityStore,
} from '../../core/identity/store.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { failIdentity } from '../identity.ts'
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
    try {
      const all = new EventLog(join(context.workspace.registryDir, 'events.jsonl')).read()
      const rules = loadEventAnnotations(context.workspace.registryDir)
      const store = loadIdentityStore(context.workspace.registryDir)
      const annotated = all.map((event, index) => ({
        event,
        annotations: annotateEvent(event, index, rules, store),
      }))
      const events = annotated
        .slice(Math.max(0, annotated.length - limit))
        .reverse()
        .map(({ event, annotations }) => ({
          kind: event.kind,
          subjectId: event.subjectId,
          actor: event.actor,
          time: event.time,
          ...(event.tokens === undefined ? {} : { tokensTotal: event.tokens.total }),
          ...(event.identityId === undefined ? {} : { identityId: event.identityId }),
          ...(event.identityKind === undefined ? {} : { identityKind: event.identityKind }),
          ...(event.delegatedAuthority === undefined
            ? {}
            : { delegatedAuthority: event.delegatedAuthority }),
          ...(event.evidenceRevision === undefined
            ? {}
            : { evidenceRevision: event.evidenceRevision }),
          ...(event.validationOnly === undefined ? {} : { validationOnly: event.validationOnly }),
          ...(event.criteriaRevision === undefined
            ? {}
            : { criteriaRevision: event.criteriaRevision }),
          ...(event.decision === undefined ? {} : { decision: event.decision }),
          ...(event.workspaceClassification === undefined
            ? {}
            : { workspaceClassification: event.workspaceClassification }),
          ...(event.classificationAt === undefined
            ? {}
            : { classificationAt: event.classificationAt }),
          ...(event.classificationEvidence === undefined
            ? {}
            : { classificationEvidence: event.classificationEvidence }),
          annotations,
        }))
      return c.json({ events, total: all.length })
    } catch (error) {
      return failIdentity(c, error)
    }
  })
}
