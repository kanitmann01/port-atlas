import { readFileSync } from 'node:fs'
import type { MiddlewareHandler } from 'hono'
import { Hono } from 'hono'
import type { JobBuildHandler, JobSyncHandler, SwarmRetryHandler } from '../core/jobs/runner.ts'
import { JobRunner } from '../core/jobs/runner.ts'
import type { Workspace } from '../core/workspace/config.ts'
import { planSwarmRetry, startSwarmRetryRun } from '../swarm/retry.ts'
import { syncTickets } from '../tracker/sync.ts'
import { SERVER_CODES } from './codes.ts'
import type { ResourceContext, StatusView } from './context.ts'
import { failIdentity, requestIdentity } from './identity.ts'
import { defaultConsoleDir } from './paths.ts'
import { absorptionResource } from './resources/absorption.ts'
import { boardResource } from './resources/board.ts'
import { chartsResource } from './resources/charts.ts'
import { checklistResource } from './resources/checklist.ts'
import { countsResource } from './resources/counts.ts'
import { criteriaResource } from './resources/criteria.ts'
import { discoveryResource } from './resources/discovery.ts'
import { eventsResource } from './resources/events.ts'
import { featuresResource } from './resources/features.ts'
import { healthResource } from './resources/health.ts'
import { itemResource } from './resources/item.ts'
import { jobsResource } from './resources/jobs.ts'
import { closeCachedMapStore, mapResource } from './resources/map.ts'
import { queueResource } from './resources/queue.ts'
import { reviewResource } from './resources/review.ts'
import { scopePlansResource } from './resources/scope-plans.ts'
import { sessionResource } from './resources/session.ts'
import { statusResource } from './resources/status.ts'
import { ticketsResource } from './resources/tickets.ts'
import { failWithCode, originGuard, securityHeaders, setSecurityHeaders } from './security.ts'
import { SessionStore } from './session.ts'
import { lookupConsoleFile } from './static.ts'

export interface ServerAppOptions {
  workspace: Workspace
  /** The application version health reports. */
  version: string
  /** The status facts the Port map and banner read; wired by the CLI. */
  status: () => Promise<StatusView>
  /** The build a job runs; wired by the CLI so core never imports extract. */
  runBuild?: JobBuildHandler | undefined
  /**
   * The sync a job runs; defaults to the real tracker sync over the server
   * environment (gh on the PATH), so a stub gh in tests drives the real path.
   */
  runSync?: JobSyncHandler | undefined
  /**
   * The swarm retry starter; defaults to the real plan-and-run retry over the
   * server workspace and environment, so a stub runner on PATH drives it.
   */
  runSwarmRetry?: SwarmRetryHandler | undefined
  /** The built console folder; defaults to console/dist under the package root. */
  consoleDir?: string | undefined
  /** The bound port, when it is already known; set later with setPort. */
  port?: number | undefined
  /** The environment builds and git reads run with; defaults to the process's. */
  env?: NodeJS.ProcessEnv | undefined
}

export interface ServerApp {
  app: Hono
  session: SessionStore
  jobs: JobRunner
  /** Record the port once the server has bound it. */
  setPort(port: number): void
  origin(): string
  host(): string
  close(): void
}

/**
 * The one builder `atlas serve` and the tests share. It wires the security
 * middleware, then each resource: `RESOURCES` is the single registration list,
 * so a later ticket adds its resource in one line.
 *
 * Resources this ticket registers (all JSON under /api):
 * - session: POST /api/session (the handshake, see resources/session.ts)
 * - health:  GET /api/health (liveness, version, current build)
 * - status:  GET /api/status (the atlas status report plus the active job)
 * - jobs:    POST /api/jobs/build, POST /api/jobs/sync, POST /api/jobs/:id/retry, POST /api/jobs/:id/cancel,
 *            GET /api/jobs/active, GET /api/jobs (paged), GET /api/jobs/:id, GET /api/jobs/:id/result
 * - map:     GET /api/map (paged list), GET /api/map/:id (one node with edges)
 * - counts:  GET /api/counts (the rail's count slots)
 * - criteria: GET/PUT /api/items/:id/criteria, waive/convert/approve posts
 *             (the pre-porting criteria gate; see resources/criteria.ts)
 * - queue:    GET /api/queue, enqueue/delete/job-sheet/preview/assign/release
 *             (job sheets, dependency order and assignment; see resources/queue.ts)
 * - board:    GET /api/board, GET /api/items, return and owner gate posts
 *             (derived columns and checking gates; see resources/board.ts)
 * - item:     POST /api/items/seed-tier0 (seed items from Tier 0 capabilities),
 *             GET /api/items/:id (one item with proof, criteria, gate, queue
 *             state, both labelled status vocabularies and the proof digest
 *             this route solely issues; see resources/item.ts)
 * - absorption: GET /api/items/:id/absorption, POST /api/items/:id/absorb and
 *             POST /api/items/:id/dispose-absorbed (explicit absorbedBy
 *             provenance, criterion-level traceability, owner disposal;
 *             ticket #201; see resources/absorption.ts)
 * - checklist: GET/POST /api/checklist, rename/move/link/remove/tick posts
 *             (the proof-backed checklist tree; see resources/checklist.ts)
 * - review:   GET /api/review, GET /api/review/:runId/:proposalId,
 *             decide/edit/complete posts (the owner proposal decision
 *             queue over core review logic; see resources/review.ts)
 * - charts:   GET /api/overview/charts (scope and burn series replayed
 *             from the event log; read-only, ticket #31)
 * - tickets:  GET /api/tickets, GET /api/tickets/:number, and the read-only
 *             GET /api/tickets/:number/link-preview dry run (ticket #27;
 *             ledger over the sync store; see resources/tickets.ts)
 * - features: GET /api/features (discovered features with coverage;
 *             read-only, ticket #155; see resources/features.ts)
 * - discovery: GET /api/discovery, POST /api/discovery/run and
 *             POST /api/discovery/select (hybrid capability discovery
 *             records, structural run and read-only capability selection;
 *             ticket #212; see resources/discovery.ts)
 * - scope plans: GET /api/scope-plans, GET /api/scope-plans/:planId,
 *             POST /api/scope-plans/preview, /amend, /:planId/approve and
 *             /:planId/create (preview-first capability scope planning with
 *             immutable revisions, owner approval and atomic creation;
 *             ticket #213; see resources/scope-plans.ts)
 * - events:   GET /api/events (newest event-log records; read-only,
 *             ticket #155; see resources/events.ts)
 */
export function createServerApp(options: ServerAppOptions): ServerApp {
  let port = options.port ?? 0
  const origin = (): string => `http://127.0.0.1:${port}`
  const host = (): string => `127.0.0.1:${port}`
  const session = new SessionStore()
  const jobs = new JobRunner({
    workspace: options.workspace,
    env: options.env,
    runBuild: options.runBuild,
    runSync:
      options.runSync ??
      (async () => {
        const summary = await syncTickets({ workspace: options.workspace, env: options.env })
        return { fetched: summary.fetched, total: summary.tickets.total }
      }),
    runSwarmRetry:
      options.runSwarmRetry ??
      (({ parentJobId, startedBy, signal }) => {
        const planned = planSwarmRetry({
          workspace: options.workspace,
          env: options.env,
          parentJobId,
        })
        const run = startSwarmRetryRun(planned, {
          startedBy,
          env: options.env,
          signal,
        })
        return { job: run.job, done: run.done }
      }),
  })
  const sessionGuard: MiddlewareHandler = async (c, next) => {
    const path = c.req.path
    if (path === '/api/session' || path === '/api/health') return next()
    if (!session.isAuthenticated(c.req.header('cookie'))) {
      return failWithCode(c, {
        code: SERVER_CODES.unauthenticated,
        message: 'This request needs the console session',
        why: 'No valid session cookie was sent',
        fix: 'Open the console at the URL atlas serve printed, which sets the cookie',
      })
    }
    return next()
  }

  const app = new Hono()
  app.use('*', securityHeaders)
  app.use('*', originGuard({ origin, host }))
  app.use('/api/*', sessionGuard)

  const context: ResourceContext = {
    workspace: options.workspace,
    session,
    jobs,
    status: options.status,
    version: options.version,
    consoleDir: options.consoleDir ?? defaultConsoleDir(),
    env: options.env,
    port: () => port,
  }
  app.use('/api/*', async (c, next) => {
    const header = c.req.header('x-atlas-identity')
    if (header !== undefined && header.trim() !== '') {
      try {
        requestIdentity(c, context)
      } catch (error) {
        return failIdentity(c, error)
      }
    }
    return next()
  })
  const resources = [
    sessionResource,
    healthResource,
    statusResource,
    jobsResource,
    mapResource,
    countsResource,
    criteriaResource,
    queueResource,
    boardResource,
    itemResource,
    absorptionResource,
    checklistResource,
    reviewResource,
    ticketsResource,
    chartsResource,
    featuresResource,
    discoveryResource,
    scopePlansResource,
    eventsResource,
  ]
  for (const register of resources) register(app, context)

  // The console itself: files from the console folder only, with the index
  // page for client-side paths. API paths never fall through to it.
  app.get('*', (c) => {
    if (c.req.path.startsWith('/api')) {
      return failWithCode(c, {
        code: SERVER_CODES.notFound,
        message: `No resource at ${c.req.path}`,
        why: 'The path is not one this console serves',
        fix: 'Check the path, or open the console at the URL atlas serve printed',
      })
    }
    const lookup = lookupConsoleFile(context.consoleDir, c.req.path)
    if (lookup.kind === 'outside') {
      return failWithCode(c, {
        code: SERVER_CODES.notFound,
        message: 'The path leaves the console folder',
        why: `${c.req.path} resolves outside ${context.consoleDir}`,
        fix: 'Request a file that the console build wrote',
      })
    }
    if (lookup.kind === 'missing') {
      return failWithCode(c, {
        code: SERVER_CODES.consoleMissing,
        message: 'The console is not built',
        why: `No console files were found in ${context.consoleDir}`,
        fix: 'Run pnpm build in the Port Atlas folder, then reload this page',
      })
    }
    const data = readFileSync(lookup.path)
    const body = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
    return c.body(body as ArrayBuffer, 200, { 'Content-Type': lookup.contentType })
  })

  app.notFound((c) =>
    failWithCode(c, {
      code: SERVER_CODES.notFound,
      message: `No resource at ${c.req.path}`,
      why: 'The path is not one this console serves',
      fix: 'Check the path, or open the console at the URL atlas serve printed',
    }),
  )

  // A resource that throws keeps the same anatomy as every other error: the
  // code, what failed, why, what to do and what was preserved, never a bare
  // "Internal Server Error". The security headers are set here too, because
  // the middleware's own post-next code does not run for a thrown error.
  app.onError((error, c) => {
    const response = failWithCode(c, {
      code: SERVER_CODES.internal,
      message: 'The server failed to answer this request',
      why: `An unexpected error was thrown: ${error.message}`,
      fix: 'Retry the request; if it keeps failing, restart atlas serve',
      preserved: 'The console is still running and the workspace was not changed',
    })
    setSecurityHeaders(response)
    return response
  })

  return {
    app,
    session,
    jobs,
    setPort(next) {
      port = next
    },
    origin,
    host,
    close() {
      jobs.close()
      closeCachedMapStore()
    },
  }
}
