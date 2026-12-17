import type { Hono } from 'hono'
import { isValidationWorkspace } from '../../core/identity/store.ts'
import type { ResourceContext } from '../context.ts'
import { requestIdentity } from '../identity.ts'

/**
 * GET /api/status
 * The same facts `atlas status` reports (workspace, build, stale,
 * repositories with pins, heads and counts) plus "job": the active job or
 * null, and "runner": the workspace preferred runner from settings, so
 * the queue form can say plainly whether that runner can port at all
 * (ticket #155). The status provider is wired by the CLI, so this
 * resource only renders it. A validation identity never receives the active
 * production job: its answer carries job null instead.
 */
export function statusResource(app: Hono, context: ResourceContext): void {
  app.get('/api/status', async (c) => {
    const report = await context.status()
    const identity = requestIdentity(c, context)
    const validationWorkspace = isValidationWorkspace(context.workspace.registryDir)
    return c.json({
      ...report,
      job: identity.kind === 'validation' && !validationWorkspace ? null : context.jobs.active(),
      runner: context.workspace.config.runner,
    })
  })
}
