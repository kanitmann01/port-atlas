import type { Hono } from 'hono'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { failWithCode } from '../security.ts'

/**
 * The job resources, all JSON:
 * - POST /api/jobs/build  Start the build job; while one is queued or running
 *                         the same job comes back instead of a second one.
 *                         Answers { "job": JobRecord }
 * - GET  /api/jobs/active  The queued or running job, or { "job": null }
 * - GET  /api/jobs/:id     One job, or 404 CONSOLE_JOB_NOT_FOUND
 *
 * JobRecord is { id, name, type, state, startedBy, done, total, phase,
 * createdAt, startedAt, endedAt, error, preserved }: state is one of queued,
 * running, succeeded, failed, partial, cancelled; total is null until a real
 * one exists; error carries the code, message, why, fix and preserved.
 */
export function jobsResource(app: Hono, context: ResourceContext): void {
  app.post('/api/jobs/build', (c) => c.json({ job: context.jobs.startBuild('console') }))
  app.get('/api/jobs/active', (c) => c.json({ job: context.jobs.active() }))
  app.get('/api/jobs/:id', (c) => {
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
