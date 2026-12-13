import { join } from 'node:path'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { AtlasError } from '../../core/errors.ts'
import { EventLog } from '../../core/events/log.ts'
import {
  completeProposal,
  decideProposal,
  editProposal,
  reviewQueue,
} from '../../core/review/decide.ts'
import { getProposal, loadProposals, recordedDecisions } from '../../core/review/queue.ts'
import { ontologyRelationSchema, ontologyTermSchema, proposalKey } from '../../shared/proposal.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { failWithCode } from '../security.ts'

/**
 * The review resource (ticket #97, decision D33): the owner decision queue
 * over the existing core review logic, and nothing else.
 * - GET  /api/review
 *     { items, next, total, remaining, incomplete, decidedCount }
 *     The core queue read: pending proposals in queue order, what remains
 *     by kind, and incomplete recorded decisions. Reading writes nothing.
 *     `decidedCount` counts cache proposals the event log has decided, so
 *     the screen can tell a decided empty queue from a first run.
 * - GET  /api/review/:runId/:proposalId
 *     { proposal } one proposal with content and evidence, decided or not.
 * - POST /api/review/:runId/:proposalId/decide
 *     { action: accept | reject | duplicate | snooze, duplicateOf? }
 *     Answers the core decision result. The approved-registry and
 *     mining effects stay in core; this resource only binds the route.
 * - POST /api/review/:runId/:proposalId/edit
 *     { note?, title?, types?, relations? } Answers { proposal }.
 * - POST /api/review/:runId/:proposalId/complete
 *     Repairs an incomplete recorded decision from the event log and
 *     writes no second event. Answers the core completion result.
 *
 * Records honesty (D33, with D5 and D8): a decision persists in the two
 * records core already uses, the proposal cache file rewritten with the
 * decision and the event log at registry/events.jsonl keyed by proposal.
 * The cache is ignored workspace state; the log is tracked registry
 * state, so a decision survives a restart through the log even when a
 * file write was lost, and complete is the explicit repair. Accepting an
 * advisor-kind proposal records the decision only: no criteria are
 * written here, because the criteria resource stays the only criteria
 * writer (D32) and disposition happens on the proof detail surface.
 * This resource takes no criteria action of its own.
 */

const decideBodySchema = z.object({
  action: z.enum(['accept', 'reject', 'duplicate', 'snooze']),
  duplicateOf: z.string().min(1).optional(),
})

const editBodySchema = z.object({
  note: z.string().optional(),
  title: z.string().min(1).optional(),
  types: z.array(ontologyTermSchema).optional(),
  relations: z.array(ontologyRelationSchema).optional(),
})

function badBody(c: Context, error: z.ZodError): Response {
  return failWithCode(c, {
    code: SERVER_CODES.badRequest,
    message: 'The review request body is not valid',
    why: error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; '),
    fix: 'Send action with accept, reject, duplicate or snooze for a decision, or the editable fields for an edit',
  })
}

function failFromError(c: Context, error: unknown): Response {
  if (error instanceof AtlasError) {
    return failWithCode(c, {
      code: error.code,
      message: error.message,
      why: error.why,
      fix: error.fix,
      preserved: error.preserved,
    })
  }
  throw error
}

async function parseJson(c: Context): Promise<unknown> {
  const text = await c.req.text()
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

export function reviewResource(app: Hono, context: ResourceContext): void {
  const registryDir = context.workspace.registryDir
  const cacheDir = context.workspace.cacheDir
  const options = () => ({
    cacheDir,
    registryDir,
    eventLog: new EventLog(join(registryDir, 'events.jsonl')),
  })

  app.get('/api/review', (c) => {
    try {
      const opts = options()
      const queue = reviewQueue(opts)
      const decisions = recordedDecisions(opts.eventLog)
      const decidedCount = loadProposals(cacheDir).filter((stored) =>
        decisions.has(proposalKey(stored.proposal.runId, stored.proposal.id)),
      ).length
      return c.json({ ...queue, decidedCount })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.get('/api/review/:runId/:proposalId', (c) => {
    try {
      const key = proposalKey(c.req.param('runId'), c.req.param('proposalId'))
      return c.json({ proposal: getProposal(options(), key) })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/review/:runId/:proposalId/decide', async (c) => {
    const parsed = decideBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const key = proposalKey(c.req.param('runId'), c.req.param('proposalId'))
      const result = decideProposal(options(), key, {
        action: parsed.data.action,
        ...(parsed.data.duplicateOf === undefined ? {} : { duplicateOf: parsed.data.duplicateOf }),
      })
      return c.json(result)
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/review/:runId/:proposalId/edit', async (c) => {
    const parsed = editBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const key = proposalKey(c.req.param('runId'), c.req.param('proposalId'))
      const opts = options()
      editProposal(opts, key, {
        ...(parsed.data.note === undefined ? {} : { note: parsed.data.note }),
        ...(parsed.data.title === undefined ? {} : { title: parsed.data.title }),
        ...(parsed.data.types === undefined ? {} : { types: parsed.data.types }),
        ...(parsed.data.relations === undefined ? {} : { relations: parsed.data.relations }),
      })
      return c.json({ proposal: getProposal(opts, key) })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/review/:runId/:proposalId/complete', async (c) => {
    try {
      const key = proposalKey(c.req.param('runId'), c.req.param('proposalId'))
      return c.json(completeProposal(options(), key))
    } catch (error) {
      return failFromError(c, error)
    }
  })
}
