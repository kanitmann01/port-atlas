import type { Hono } from 'hono'
import { JOB_STATES } from '../../core/jobs/store.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { refuseValidationReader, refuseValidationWriter } from '../identity.ts'
import { failWithCode } from '../security.ts'

// The page caps follow the map list route: default 100, maximum 500, offset
// unbounded, so an older job is always reachable by paging instead of hidden.
const DEFAULT_LIMIT = 100
const MAX_LIMIT = 500

function parseIndex(
  value: string | undefined,
  fallback: number,
  max: number | null,
): number | null {
  if (value === undefined || value === '') return fallback
  if (!/^\d+$/.test(value)) return null
  const parsed = Number.parseInt(value, 10)
  if (max !== null && parsed > max) return null
  return parsed
}

/**
 * The job resources, all JSON:
 * - POST /api/jobs/build  Start the build job; while one is queued or running
 *                         the same job comes back instead of a second one.
 *                         Answers { "job": JobRecord }
 * - POST /api/jobs/sync   Start the ticket sync job (ticket #15); while one
 *                         job of either kind is queued or running the same
 *                         job comes back, so syncs never run beside a build
 *                         or each other. Answers { "job": JobRecord }
 * - GET  /api/jobs/active  The queued or running job, or { "job": null };
 *                         a live swarm job carries its phase, progress and
 *                         canonical per-slice state. Validation identities are
 *                         refused (403 ATLAS_IDENTITY_VALIDATION_READ_UNSUPPORTED)
 *                         so production job state never leaks into a simulation.
 * - GET  /api/jobs?limit=&offset=&state=
 *                         Stored job history, newest first (created_at and
 *                         rowid descending, the JobStore.list order), filtered
 *                         by one job state when `state` is a non-empty value
 *                         (an unknown state matches nothing, like an unknown
 *                         map kind). Answers { jobs, total, offset, limit,
 *                         hasMore, states: [{ value, count }] } where total
 *                         counts the filtered history, hasMore says another
 *                         page exists, and states counts every stored job by
 *                         state over the whole history. limit defaults to 100
 *                         and refuses values past 500; offset defaults to 0.
 *                         Validation identities are refused like the active read.
 * - GET  /api/jobs/:id     One job, or 404 CONSOLE_JOB_NOT_FOUND; validation
 *                         identities are refused like the active read.
 * - POST /api/jobs/:id/cancel
 *                         Stop a queued or running job: its signal aborts and
 *                         it lands cancelled. A live swarm job lands cancelled
 *                         with code ATLAS_RUN_CANCELLED and settles its running
 *                         slice, which its CLI process observes as the cancel
 *                         signal. A terminal job comes back unchanged. An
 *                         unknown id is 404 CONSOLE_JOB_NOT_FOUND. Validation
 *                         identities are refused. Answers { "job": JobRecord }
 *
 * JobRecord is { id, name, type, state, startedBy, done, total, phase,
 * runner, model, createdAt, startedAt, endedAt, error, preserved, slices,
 * failedSlices }: runner and model name the coding agent a swarm job ran
 * under, null when the job has none; state is one of queued, running,
 * succeeded, failed, partial, cancelled; total is null until a real one
 * exists; error carries the code, message, why, fix and preserved; slices is
 * the canonical ordered per-slice state of a swarm run (empty for other kinds
 * and historical rows) and failedSlices names its failed slice keys.
 */
export function jobsResource(app: Hono, context: ResourceContext): void {
  app.post('/api/jobs/build', (c) => {
    const refused = refuseValidationWriter(c, context, 'start build jobs')
    if (refused !== null) return refused
    return c.json({ job: context.jobs.startBuild('console') })
  })
  app.post('/api/jobs/sync', (c) => {
    const refused = refuseValidationWriter(c, context, 'start sync jobs')
    if (refused !== null) return refused
    return c.json({ job: context.jobs.startSync('console') })
  })
  app.get('/api/jobs/active', (c) => {
    const refused = refuseValidationReader(c, context)
    if (refused !== null) return refused
    return c.json({ job: context.jobs.active() })
  })
  app.get('/api/jobs', (c) => {
    const refused = refuseValidationReader(c, context)
    if (refused !== null) return refused
    const limit = parseIndex(c.req.query('limit'), DEFAULT_LIMIT, MAX_LIMIT)
    const offset = parseIndex(c.req.query('offset'), 0, null)
    if (limit === null || offset === null) {
      return failWithCode(c, {
        code: SERVER_CODES.badRequest,
        message: 'The page parameters are not valid',
        why: `limit must be 0 to ${MAX_LIMIT} and offset a non-negative number`,
        fix: 'Send limit and offset as plain numbers',
      })
    }
    const history = context.jobs.list()
    const counts = new Map<string, number>()
    for (const job of history) counts.set(job.state, (counts.get(job.state) ?? 0) + 1)
    const states = JOB_STATES.filter((state) => counts.has(state)).map((state) => ({
      value: state,
      count: counts.get(state) ?? 0,
    }))
    const state = c.req.query('state')
    const filtered =
      state === undefined || state === '' ? history : history.filter((job) => job.state === state)
    const jobs = filtered.slice(offset, offset + limit)
    return c.json({
      jobs,
      total: filtered.length,
      offset,
      limit,
      hasMore: offset + jobs.length < filtered.length,
      states,
    })
  })
  app.post('/api/jobs/:id/cancel', (c) => {
    const refused = refuseValidationWriter(c, context, 'cancel jobs')
    if (refused !== null) return refused
    const job = context.jobs.cancel(c.req.param('id'))
    if (job === null) {
      return failWithCode(c, {
        code: SERVER_CODES.jobNotFound,
        message: `No job ${c.req.param('id')}`,
        why: 'The job id is not in this workspace database',
        fix: 'List the jobs from the Runs screen, then retry the one you meant',
      })
    }
    return c.json({ job })
  })
  app.get('/api/jobs/:id', (c) => {
    const refused = refuseValidationReader(c, context)
    if (refused !== null) return refused
    const job = context.jobs.get(c.req.param('id'))
    if (job === null) {
      return failWithCode(c, {
        code: SERVER_CODES.jobNotFound,
        message: `No job ${c.req.param('id')}`,
        why: 'The job id is not in this workspace database',
        fix: 'List the jobs from the Runs screen, then retry the one you meant',
      })
    }
    return c.json({ job })
  })
}
