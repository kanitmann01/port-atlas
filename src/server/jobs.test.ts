import { rmSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { createSeam, type Seam } from '../cli/seam.test-utils.ts'
import { addIdentity, setWorkspaceClassification } from '../core/identity/store.ts'
import {
  INTERRUPTED_ERROR,
  INTERRUPTED_SWARM_PRESERVED,
  type JobRecord,
  type JobSlice,
  JobStore,
} from '../core/jobs/store.ts'
import { DB_FILE, initWorkspace, loadWorkspace, type Workspace } from '../core/workspace/config.ts'
import { buildGraph } from '../extract/build.ts'
import { statusReport } from '../extract/status.ts'
import { createServerApp, type ServerApp } from './app.ts'

const PORT = 4311
const ORIGIN = `http://127.0.0.1:${PORT}`

interface Fixture {
  seam: Seam
  workspace: Workspace
  server: ServerApp
  cookie: string
  ownerCredential?: string | undefined
}

const fixtures: Fixture[] = []

function makeServer(workspace: Workspace, env: NodeJS.ProcessEnv): ServerApp {
  return createServerApp({
    workspace,
    version: '0.1.0',
    port: PORT,
    env,
    status: () => statusReport(workspace, { env }),
    runBuild: (onProgress) => buildGraph({ workspace, env, onProgress }),
  })
}

async function exchangeCookie(server: ServerApp): Promise<string> {
  const exchange = await server.app.request(`${ORIGIN}/api/session`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ token: server.session.token }),
  })
  expect(exchange.status).toBe(200)
  return (exchange.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
}

async function fixture(): Promise<Fixture> {
  const seam = createSeam()
  const initialized = await initWorkspace({
    root: seam.workspace,
    source: seam.source,
    target: seam.target,
    owner: 'kanitmann01',
  })
  const workspace = loadWorkspace(seam.workspace)
  const server = makeServer(workspace, seam.env)
  const cookie = await exchangeCookie(server)
  const made = {
    seam,
    workspace,
    server,
    cookie,
    ownerCredential: initialized.ownerCredential,
  }
  fixtures.push(made)
  return made
}

function jobSlice(overrides: Partial<JobSlice> & { key: string; index: number }): JobSlice {
  return {
    title: overrides.key.split('/').at(-1) ?? overrides.key,
    phase: 'Waiting',
    state: 'pending',
    itemId: null,
    module: null,
    targetFiles: [],
    attempts: 0,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    errorCode: null,
    reason: null,
    proposalId: null,
    originRunId: null,
    ...overrides,
  }
}

async function call(fixture: Fixture, path: string, init: RequestInit = {}): Promise<Response> {
  return fixture.server.app.request(`${ORIGIN}${path}`, {
    ...init,
    headers: { origin: ORIGIN, cookie: fixture.cookie, ...(init.headers ?? {}) },
  })
}

afterEach(() => {
  for (const made of fixtures.splice(0)) {
    made.server.close()
    made.seam.cleanup()
  }
})

describe('the build job', () => {
  it('starts a build, reports named phases with a real total, and succeeds', async () => {
    const made = await fixture()
    const started = await call(made, '/api/jobs/build', { method: 'POST' })
    expect(started.status).toBe(200)
    const { job } = (await started.json()) as { job: { id: string; state: string } }
    expect(job.state).toMatch(/queued|running/)
    const finished = await made.server.jobs.waitFor(job.id)
    expect(finished.state).toBe('succeeded')
    expect(finished.total).toBe(6)
    expect(finished.done).toBe(6)
    expect(finished.phase).toMatch(/Built/)
    expect(finished.startedAt).not.toBeNull()
    expect(finished.endedAt).not.toBeNull()
    expect(finished.error).toBeNull()

    const health = (await (await call(made, '/api/health')).json()) as {
      build: { pins: Record<string, string> } | null
    }
    expect(health.build?.pins['agent-desk']).toMatch(/^[0-9a-f]{40}$/)
    expect(health.build?.pins['nexuus-bot']).toMatch(/^[0-9a-f]{40}$/)
  })

  it('starts one build at a time and returns the existing job', async () => {
    const made = await fixture()
    const first = (await (await call(made, '/api/jobs/build', { method: 'POST' })).json()) as {
      job: { id: string }
    }
    const second = (await (await call(made, '/api/jobs/build', { method: 'POST' })).json()) as {
      job: { id: string }
    }
    expect(second.job.id).toBe(first.job.id)
    await made.server.jobs.waitFor(first.job.id)
  })

  it('reads one job and the active job over HTTP', async () => {
    const made = await fixture()
    const { job } = (await (await call(made, '/api/jobs/build', { method: 'POST' })).json()) as {
      job: { id: string }
    }
    const one = (await (await call(made, `/api/jobs/${job.id}`)).json()) as {
      job: { id: string }
    }
    expect(one.job.id).toBe(job.id)
    const active = (await (await call(made, '/api/jobs/active')).json()) as {
      job: { id: string } | null
    }
    expect(active.job?.id).toBe(job.id)
    await made.server.jobs.waitFor(job.id)
    const after = (await (await call(made, '/api/jobs/active')).json()) as {
      job: { id: string } | null
    }
    expect(after.job).toBeNull()
  })

  it('answers 404 with a code for an unknown job', async () => {
    const made = await fixture()
    const response = await call(made, '/api/jobs/nope')
    expect(response.status).toBe(404)
    const body = (await response.json()) as { error: { code: string } }
    expect(body.error.code).toBe('CONSOLE_JOB_NOT_FOUND')
  })

  it('ends failed with the error anatomy when the build fails', async () => {
    const made = await fixture()
    rmSync(made.seam.source, { recursive: true, force: true })
    const { job } = (await (await call(made, '/api/jobs/build', { method: 'POST' })).json()) as {
      job: { id: string }
    }
    const finished = await made.server.jobs.waitFor(job.id)
    expect(finished.state).toBe('failed')
    expect(finished.error?.code).toBe('ATLAS_REPO_MISSING')
    expect(finished.error?.message).toMatch(/agent-desk/)
    expect(finished.preserved).toMatch(/no previous build|previous build/)
  })

  it('marks a job left running by an earlier process as interrupted on start', async () => {
    const made = await fixture()
    const store = new JobStore(join(made.workspace.cacheDir, DB_FILE))
    const leftover = store.create({ name: 'Build graph', type: 'build', startedBy: 'console' })
    store.update(leftover.id, { state: 'running', startedAt: '2026-12-10T00:00:00.000Z' })
    store.close()

    made.server.close()
    const restarted = makeServer(made.workspace, made.seam.env)
    made.server = restarted
    const reread = restarted.jobs.get(leftover.id)
    expect(reread?.state).toBe('failed')
    expect(reread?.error?.code).toBe('interrupted')
    expect(reread?.preserved).toMatch(/previous build is still current/i)
  })

  it('lists job history newest first by default (limit 100, offset 0) with totals', async () => {
    const made = await fixture()
    const store = new JobStore(join(made.workspace.cacheDir, DB_FILE))
    const ids: string[] = []
    try {
      for (let i = 0; i < 105; i++) {
        const job = store.create({
          name: `Job ${i}`,
          type: i % 2 === 0 ? 'build' : 'swarm',
          startedBy: 'console',
        })
        ids.push(job.id)
        store.update(job.id, {
          state: i % 3 === 0 ? 'failed' : 'succeeded',
          startedAt: '2026-12-13T00:00:00.000Z',
          endedAt: '2026-12-13T00:01:00.000Z',
          ...(i % 3 === 0
            ? {
                error: { code: 'demo-failed', message: 'Job failed in history' },
                preserved: 'the previous build is still current',
              }
            : {}),
        })
      }
    } finally {
      store.close()
    }
    const body = (await (await call(made, '/api/jobs')).json()) as {
      jobs: Array<{ id: string }>
      total: number
      offset: number
      limit: number
      hasMore: boolean
      states: Array<{ value: string; count: number }>
    }
    expect(body.limit).toBe(100)
    expect(body.offset).toBe(0)
    expect(body.total).toBe(105)
    expect(body.hasMore).toBe(true)
    expect(body.jobs).toHaveLength(100)
    // Newest first: the last created job leads the default page.
    expect(body.jobs[0]?.id).toBe(ids[104])
    expect(body.jobs[99]?.id).toBe(ids[5])
    expect(body.states).toContainEqual({ value: 'failed', count: 35 })
    expect(body.states).toContainEqual({ value: 'succeeded', count: 70 })
  })

  it('pages history by limit and offset so older jobs stay reachable', async () => {
    const made = await fixture()
    const store = new JobStore(join(made.workspace.cacheDir, DB_FILE))
    const ids: string[] = []
    try {
      for (let i = 0; i < 5; i++) {
        const job = store.create({ name: `Job ${i}`, type: 'build', startedBy: 'console' })
        ids.push(job.id)
        store.update(job.id, { state: 'succeeded' })
      }
    } finally {
      store.close()
    }
    const page = async (offset: number) =>
      (await (await call(made, `/api/jobs?limit=2&offset=${offset}`)).json()) as {
        jobs: Array<{ id: string }>
        total: number
        hasMore: boolean
      }
    const first = await page(0)
    expect(first.jobs.map((job) => job.id)).toEqual([ids[4], ids[3]])
    expect(first.total).toBe(5)
    expect(first.hasMore).toBe(true)
    const second = await page(2)
    expect(second.jobs.map((job) => job.id)).toEqual([ids[2], ids[1]])
    expect(second.hasMore).toBe(true)
    const third = await page(4)
    expect(third.jobs.map((job) => job.id)).toEqual([ids[0]])
    expect(third.hasMore).toBe(false)
    const beyond = await page(99)
    expect(beyond.jobs).toEqual([])
    expect(beyond.total).toBe(5)
    expect(beyond.hasMore).toBe(false)
  })

  it('filters history by state before paging, with the filtered total', async () => {
    const made = await fixture()
    const store = new JobStore(join(made.workspace.cacheDir, DB_FILE))
    try {
      for (const state of ['succeeded', 'failed', 'failed', 'queued'] as const) {
        const job = store.create({ name: `Job ${state}`, type: 'build', startedBy: 'console' })
        store.update(job.id, { state })
      }
    } finally {
      store.close()
    }
    const body = (await (await call(made, '/api/jobs?state=failed')).json()) as {
      jobs: Array<{ state: string }>
      total: number
      hasMore: boolean
    }
    expect(body.total).toBe(2)
    expect(body.hasMore).toBe(false)
    expect(body.jobs.every((job) => job.state === 'failed')).toBe(true)
    const unknown = (await (await call(made, '/api/jobs?state=bogus')).json()) as {
      jobs: unknown[]
      total: number
    }
    expect(unknown.jobs).toEqual([])
    expect(unknown.total).toBe(0)
  })

  it('refuses page parameters past the map route caps', async () => {
    const made = await fixture()
    for (const path of ['/api/jobs?limit=501', '/api/jobs?limit=abc', '/api/jobs?offset=-1']) {
      const response = await call(made, path)
      expect(response.status, path).toBe(400)
      const body = (await response.json()) as { error: { code: string } }
      expect(body.error.code).toBe('CONSOLE_BAD_REQUEST')
    }
    const atMax = await call(made, '/api/jobs?limit=500')
    expect(atMax.status).toBe(200)
  })

  it('answers 404 with a code for cancelling an unknown job', async () => {
    const made = await fixture()
    const response = await call(made, '/api/jobs/nope/cancel', { method: 'POST' })
    expect(response.status).toBe(404)
    const body = (await response.json()) as { error: { code: string } }
    expect(body.error.code).toBe('CONSOLE_JOB_NOT_FOUND')
  })

  it('returns a succeeded job unchanged from cancel, changing nothing', async () => {
    const made = await fixture()
    const { job } = (await (await call(made, '/api/jobs/build', { method: 'POST' })).json()) as {
      job: { id: string }
    }
    const finished = await made.server.jobs.waitFor(job.id)
    expect(finished.state).toBe('succeeded')
    const response = await call(made, `/api/jobs/${job.id}/cancel`, { method: 'POST' })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { job: typeof finished }
    expect(body.job).toEqual(finished)
    expect(made.server.jobs.get(job.id)).toEqual(finished)
  })

  it('cancels a running stubbed build: the signal fires and the job lands cancelled', async () => {
    const seam = createSeam()
    await initWorkspace({
      root: seam.workspace,
      source: seam.source,
      target: seam.target,
      owner: 'kanitmann01',
    })
    const workspace = loadWorkspace(seam.workspace)
    const seen: { signal: AbortSignal | null } = { signal: null }
    const server = createServerApp({
      workspace,
      version: '0.1.0',
      port: PORT,
      env: seam.env,
      status: () => statusReport(workspace, { env: seam.env }),
      runBuild: (_onProgress, signal) => {
        seen.signal = signal
        return new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve({ nodes: 1, edges: 1 }), { once: true })
        })
      },
    })
    const exchange = await server.app.request(`${ORIGIN}/api/session`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ token: server.session.token }),
    })
    const cookie = (exchange.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
    fixtures.push({ seam, workspace, server, cookie })
    const made = fixtures[fixtures.length - 1] as Fixture

    const { job } = (await (await call(made, '/api/jobs/build', { method: 'POST' })).json()) as {
      job: { id: string; state: string }
    }
    const response = await call(made, `/api/jobs/${job.id}/cancel`, { method: 'POST' })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      job: { id: string; state: string; endedAt: string | null }
    }
    expect(body.job.id).toBe(job.id)
    expect(body.job.state).toBe('cancelled')
    expect(body.job.endedAt).not.toBeNull()
    expect(seen.signal?.aborted).toBe(true)
    const finished = await made.server.jobs.waitFor(job.id)
    expect(finished.state).toBe('cancelled')
    expect(finished.endedAt).toBe(body.job.endedAt)
  })

  it('includes the active job in the status resource', async () => {
    const made = await fixture()
    const before = (await (await call(made, '/api/status')).json()) as { job: unknown }
    expect(before.job).toBeNull()
    const { job } = (await (await call(made, '/api/jobs/build', { method: 'POST' })).json()) as {
      job: { id: string }
    }
    const during = (await (await call(made, '/api/status')).json()) as {
      job: { id: string } | null
    }
    expect(during.job?.id).toBe(job.id)
    await made.server.jobs.waitFor(job.id)
  })
})

describe('live swarm job records over HTTP (ticket #204)', () => {
  it('serves live per-slice state on active, detail and history and cancels an active swarm job', async () => {
    const made = await fixture()
    const store = new JobStore(join(made.workspace.cacheDir, DB_FILE))
    try {
      const initial = [
        jobSlice({
          key: 'ontology:agent-desk:Area/alpha',
          index: 0,
          state: 'running',
          phase: 'Running',
          attempts: 1,
          startedAt: '2026-12-16T00:00:01.000Z',
        }),
        jobSlice({ key: 'ontology:agent-desk:Area/beta', index: 1 }),
      ]
      const created = store.createSwarmJob(
        {
          name: 'Ontology run',
          type: 'swarm',
          startedBy: 'cli',
          runner: 'opencode',
          model: 'test-model',
        },
        {
          phase: 'Running ontology:agent-desk:Area/alpha',
          total: 2,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: initial,
        },
      )

      const active = (await (await call(made, '/api/jobs/active')).json()) as { job: JobRecord }
      expect(active.job).toMatchObject({
        id: created.id,
        name: 'Ontology run',
        type: 'swarm',
        state: 'running',
        phase: 'Running ontology:agent-desk:Area/alpha',
        runner: 'opencode',
        model: 'test-model',
        done: 0,
        total: 2,
        failedSlices: [],
      })
      expect(active.job.slices).toEqual(created.slices)
      const detail = (await (await call(made, `/api/jobs/${created.id}`)).json()) as {
        job: JobRecord
      }
      expect(detail.job).toEqual(active.job)
      const status = (await (await call(made, '/api/status')).json()) as { job: JobRecord | null }
      expect(status.job?.id).toBe(created.id)

      const progressed = store.updateSwarmProgress(created.id, {
        phase: 'Running ontology:agent-desk:Area/beta',
        done: 1,
        total: 2,
        slices: [
          {
            ...(initial[0] as JobSlice),
            state: 'succeeded',
            phase: 'Succeeded',
            finishedAt: '2026-12-16T00:00:03.000Z',
            durationMs: 2000,
            proposalId: 'P-001',
          },
          {
            ...(initial[1] as JobSlice),
            state: 'running',
            phase: 'Running attempt 1 of 2',
            attempts: 1,
            startedAt: '2026-12-16T00:00:03.000Z',
          },
        ],
      })
      expect(progressed?.done).toBe(1)
      const liveAgain = (await (await call(made, '/api/jobs/active')).json()) as {
        job: JobRecord
      }
      expect(liveAgain.job.phase).toBe('Running ontology:agent-desk:Area/beta')
      expect(liveAgain.job.done).toBe(1)
      expect(liveAgain.job.slices.map((slice) => slice.state)).toEqual(['succeeded', 'running'])
      expect(liveAgain.job.slices[0]?.proposalId).toBe('P-001')

      const cancelledResponse = await call(made, `/api/jobs/${created.id}/cancel`, {
        method: 'POST',
      })
      expect(cancelledResponse.status).toBe(200)
      const cancelled = (await cancelledResponse.json()) as { job: JobRecord }
      expect(cancelled.job).toMatchObject({
        id: created.id,
        state: 'cancelled',
        phase: 'Cancelled',
        error: { code: 'ATLAS_RUN_CANCELLED' },
        done: 1,
        total: 2,
        failedSlices: ['ontology:agent-desk:Area/beta'],
      })
      expect(cancelled.job.endedAt).not.toBeNull()
      expect(cancelled.job.slices[0]).toMatchObject({
        state: 'succeeded',
        proposalId: 'P-001',
      })
      expect(cancelled.job.slices[1]).toMatchObject({
        state: 'failed',
        phase: 'Cancelled',
        errorCode: 'ATLAS_RUN_CANCELLED',
        reason: 'cancelled',
      })
      expect(cancelled.job.slices[1]?.finishedAt).toBe(cancelled.job.endedAt)

      const activeAfter = (await (await call(made, '/api/jobs/active')).json()) as {
        job: JobRecord | null
      }
      expect(activeAfter.job).toBeNull()
      const statusAfter = (await (await call(made, '/api/status')).json()) as {
        job: JobRecord | null
      }
      expect(statusAfter.job).toBeNull()
      const history = (await (await call(made, '/api/jobs')).json()) as { jobs: JobRecord[] }
      const listed = history.jobs.find((job) => job.id === created.id)
      expect(listed?.state).toBe('cancelled')
      expect(listed?.slices).toHaveLength(2)
      expect(listed?.failedSlices).toEqual(['ontology:agent-desk:Area/beta'])
      // Cancelling a terminal job returns it unchanged, slices included.
      const again = (await (
        await call(made, `/api/jobs/${created.id}/cancel`, { method: 'POST' })
      ).json()) as { job: JobRecord }
      expect(again.job).toEqual(cancelled.job)
    } finally {
      store.close()
    }
  })

  it('marks unfinished swarm jobs interrupted on restart while preserving per-slice state and historical records', async () => {
    const made = await fixture()
    const store = new JobStore(join(made.workspace.cacheDir, DB_FILE))
    const succeededSlice = jobSlice({
      key: 'mapping:agent-desk:Item/F-001',
      index: 0,
      title: 'Expense capability',
      state: 'succeeded',
      phase: 'Succeeded',
      itemId: 'F-001',
      targetFiles: ['src/app.ts'],
      attempts: 1,
      startedAt: '2026-12-16T00:00:01.000Z',
      finishedAt: '2026-12-16T00:00:04.000Z',
      durationMs: 3000,
      proposalId: 'P-001',
    })
    const failedSlice = jobSlice({
      key: 'mapping:agent-desk:Item/F-002',
      index: 1,
      itemId: 'F-002',
      state: 'failed',
      phase: 'Failed',
      attempts: 2,
      startedAt: '2026-12-16T00:00:04.000Z',
      finishedAt: '2026-12-16T00:00:09.000Z',
      durationMs: 5000,
      errorCode: 'ATLAS_RUNNER_FAILED',
      reason: 'ATLAS_RUNNER_FAILED: the runner exited before answering',
    })
    const cachedSlice = jobSlice({
      key: 'mapping:agent-desk:Item/F-003',
      index: 2,
      itemId: 'F-003',
      state: 'cached',
      phase: 'Cached',
      attempts: 0,
      finishedAt: '2026-12-16T00:00:10.000Z',
      durationMs: 0,
      proposalId: 'P-002',
      originRunId: 'run-origin',
    })
    const runningSlice = jobSlice({
      key: 'mapping:agent-desk:Item/F-004',
      index: 3,
      itemId: 'F-004',
      state: 'running',
      phase: 'Running attempt 2 of 2',
      attempts: 2,
      startedAt: '2026-12-16T00:00:10.000Z',
    })
    const pendingSlice = jobSlice({
      key: 'mapping:agent-desk:Item/F-005',
      index: 4,
      itemId: 'F-005',
    })
    let swarmId = ''
    let buildId = ''
    try {
      const swarm = store.createSwarmJob(
        {
          name: 'Mapping run',
          type: 'swarm',
          startedBy: 'cli',
          runner: 'opencode',
          model: 'test-model',
        },
        {
          phase: 'Running mapping:agent-desk:Item/F-004',
          total: 5,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: [succeededSlice, failedSlice, cachedSlice, runningSlice, pendingSlice],
        },
      )
      swarmId = swarm.id
      store.updateSwarmProgress(swarm.id, {
        phase: 'Running mapping:agent-desk:Item/F-004',
        done: 2,
        total: 5,
        slices: [succeededSlice, failedSlice, cachedSlice, runningSlice, pendingSlice],
      })
      const build = store.create({ name: 'Build graph', type: 'build', startedBy: 'console' })
      buildId = build.id
      store.update(build.id, { state: 'running', startedAt: '2026-12-16T00:00:00.000Z' })
    } finally {
      store.close()
    }
    // A pre-v10 row: only the historical columns, slices and failed_slices NULL.
    const raw = new Database(join(made.workspace.cacheDir, DB_FILE))
    try {
      raw
        .prepare(
          `INSERT INTO jobs
             (id, name, type, state, started_by, done, total, phase, created_at, started_at, ended_at, error, preserved)
           VALUES ('legacy-job', 'Legacy swarm run', 'swarm', 'partial', 'cli', 1, 2, 'Run partial',
             '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:01.000Z', '2026-12-01T00:00:05.000Z',
             '{"code":"ATLAS_RUN_PARTIAL","message":"old"}', 'old note')`,
        )
        .run()
    } finally {
      raw.close()
    }

    made.server.close()
    const restarted = makeServer(made.workspace, made.seam.env)
    made.server = restarted
    made.cookie = await exchangeCookie(restarted)

    const swarmJob = restarted.jobs.get(swarmId)
    expect(swarmJob).toMatchObject({
      id: swarmId,
      state: 'failed',
      done: 2,
      total: 5,
      error: { code: 'interrupted' },
      preserved: INTERRUPTED_SWARM_PRESERVED,
    })
    expect(swarmJob?.error?.preserved).toBe(INTERRUPTED_SWARM_PRESERVED)
    expect(swarmJob?.endedAt).not.toBeNull()
    expect(swarmJob?.slices.map((slice) => slice.state)).toEqual([
      'succeeded',
      'failed',
      'cached',
      'failed',
      'pending',
    ])
    expect(swarmJob?.slices[0]).toEqual(succeededSlice)
    expect(swarmJob?.slices[1]).toEqual(failedSlice)
    expect(swarmJob?.slices[2]).toEqual(cachedSlice)
    expect(swarmJob?.slices[3]).toMatchObject({
      key: runningSlice.key,
      index: runningSlice.index,
      title: runningSlice.title,
      itemId: runningSlice.itemId,
      state: 'failed',
      phase: 'Interrupted',
      attempts: runningSlice.attempts,
      startedAt: runningSlice.startedAt,
      finishedAt: swarmJob?.endedAt,
      errorCode: 'interrupted',
      reason: INTERRUPTED_ERROR.message,
    })
    expect(swarmJob?.slices[3]?.durationMs).toBe(
      Date.parse(swarmJob?.endedAt ?? '') - Date.parse(runningSlice.startedAt ?? ''),
    )
    expect(swarmJob?.slices[4]).toEqual(pendingSlice)
    expect(swarmJob?.failedSlices).toEqual([
      'mapping:agent-desk:Item/F-002',
      'mapping:agent-desk:Item/F-004',
    ])

    const buildJob = restarted.jobs.get(buildId)
    expect(buildJob).toMatchObject({
      state: 'failed',
      error: { code: 'interrupted' },
      slices: [],
      failedSlices: [],
    })
    expect(buildJob?.preserved).toMatch(/previous build is still current/i)

    // Historical rows stay readable with empty slice arrays, over HTTP too.
    const legacyResponse = await call(made, '/api/jobs/legacy-job')
    expect(legacyResponse.status).toBe(200)
    const legacy = (await legacyResponse.json()) as { job: JobRecord }
    expect(legacy.job).toMatchObject({
      id: 'legacy-job',
      name: 'Legacy swarm run',
      state: 'partial',
      done: 1,
      total: 2,
      phase: 'Run partial',
      slices: [],
      failedSlices: [],
      error: { code: 'ATLAS_RUN_PARTIAL', message: 'old' },
      preserved: 'old note',
    })
    const swarmResponse = await call(made, `/api/jobs/${swarmId}`)
    const swarmBody = (await swarmResponse.json()) as { job: JobRecord }
    expect(swarmBody.job.state).toBe('failed')
    expect(swarmBody.job.error?.code).toBe('interrupted')
    expect(swarmBody.job.slices).toHaveLength(5)
    expect(swarmBody.job.failedSlices).toEqual([
      'mapping:agent-desk:Item/F-002',
      'mapping:agent-desk:Item/F-004',
    ])
    const history = (await (await call(made, '/api/jobs')).json()) as {
      jobs: JobRecord[]
      total: number
    }
    expect(history.total).toBe(3)
    expect(history.jobs.find((job) => job.id === 'legacy-job')?.slices).toEqual([])
  })

  it('settles pending slices skipped and keeps failed keys honest when cancelling a leftover swarm job', async () => {
    const made = await fixture()
    const store = new JobStore(join(made.workspace.cacheDir, DB_FILE))
    let jobId = ''
    try {
      const job = store.createSwarmJob(
        { name: 'Ontology run', type: 'swarm', startedBy: 'cli', runner: 'opencode' },
        {
          phase: 'Running ontology:agent-desk:Area/alpha',
          total: 2,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: [
            jobSlice({
              key: 'ontology:agent-desk:Area/alpha',
              index: 0,
              state: 'running',
              phase: 'Running',
              attempts: 1,
              startedAt: '2026-12-16T00:00:01.000Z',
            }),
            jobSlice({ key: 'ontology:agent-desk:Area/beta', index: 1 }),
          ],
        },
      )
      jobId = job.id
    } finally {
      store.close()
    }
    const response = await call(made, `/api/jobs/${jobId}/cancel`, { method: 'POST' })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { job: JobRecord }
    expect(body.job).toMatchObject({
      id: jobId,
      state: 'cancelled',
      phase: 'Cancelled',
      error: { code: 'ATLAS_RUN_CANCELLED' },
      done: 0,
      total: 2,
      failedSlices: ['ontology:agent-desk:Area/alpha'],
    })
    expect(body.job.endedAt).not.toBeNull()
    expect(body.job.slices[0]).toMatchObject({
      state: 'failed',
      phase: 'Cancelled',
      errorCode: 'ATLAS_RUN_CANCELLED',
      reason: 'cancelled',
    })
    expect(body.job.slices[1]).toMatchObject({
      state: 'skipped',
      phase: 'Skipped',
      errorCode: 'ATLAS_RUN_CANCELLED',
      reason: 'not started: run cancelled',
      finishedAt: body.job.endedAt,
    })
  })

  it('keeps the jobs list readable when one stored row has corrupt slice columns', async () => {
    const made = await fixture()
    const store = new JobStore(join(made.workspace.cacheDir, DB_FILE))
    let jobId = ''
    try {
      const job = store.createSwarmJob(
        { name: 'Ontology run', type: 'swarm', startedBy: 'cli', runner: 'opencode' },
        {
          phase: 'Starting 1 slice',
          total: 1,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: [jobSlice({ key: 'ontology:agent-desk:Area/alpha', index: 0 })],
        },
      )
      jobId = job.id
    } finally {
      store.close()
    }
    const raw = new Database(join(made.workspace.cacheDir, DB_FILE))
    try {
      raw
        .prepare('UPDATE jobs SET slices = ?, failed_slices = ?, error = ? WHERE id = ?')
        .run('not json', '{"bad":true}', 'not json', jobId)
    } finally {
      raw.close()
    }
    const response = await call(made, '/api/jobs')
    expect(response.status).toBe(200)
    const body = (await response.json()) as { jobs: JobRecord[]; total: number }
    expect(body.total).toBe(1)
    const row = body.jobs.find((job) => job.id === jobId)
    expect(row).toMatchObject({
      id: jobId,
      state: 'running',
      slices: [],
      failedSlices: [],
      error: { code: 'ATLAS_INTERNAL', message: 'The stored job error is unreadable' },
    })
    const detail = await call(made, `/api/jobs/${jobId}`)
    expect(detail.status).toBe(200)
    const detailBody = (await detail.json()) as { job: JobRecord }
    expect(detailBody.job.slices).toEqual([])
    expect(detailBody.job.failedSlices).toEqual([])
  })

  it('refuses validation identities reading or cancelling production job state', async () => {
    const made = await fixture()
    if (made.ownerCredential === undefined) throw new Error('missing owner credential')
    const validator = addIdentity({
      registryDir: made.workspace.registryDir,
      credential: made.ownerCredential,
      id: 'validator',
      kind: 'validation',
    }).credential
    setWorkspaceClassification(made.workspace.registryDir, 'validation', made.ownerCredential)
    const store = new JobStore(join(made.workspace.cacheDir, DB_FILE))
    let jobId = ''
    try {
      const job = store.createSwarmJob(
        { name: 'Ontology run', type: 'swarm', startedBy: 'cli', runner: 'opencode' },
        {
          phase: 'Running ontology:agent-desk:Area/alpha',
          total: 2,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: [
            jobSlice({
              key: 'ontology:agent-desk:Area/alpha',
              index: 0,
              state: 'running',
              phase: 'Running',
              attempts: 1,
              startedAt: '2026-12-16T00:00:01.000Z',
            }),
            jobSlice({ key: 'ontology:agent-desk:Area/beta', index: 1 }),
          ],
        },
      )
      jobId = job.id
    } finally {
      store.close()
    }
    const switched = await call(made, '/api/session/identity', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identityId: 'validator', credential: validator }),
    })
    expect(switched.status).toBe(200)

    for (const path of ['/api/jobs/active', '/api/jobs']) {
      const response = await call(made, path)
      expect(response.status, path).toBe(200)
      const text = await response.text()
      expect(text).not.toContain(jobId)
      expect(text).not.toContain('ontology:agent-desk:Area/alpha')
    }
    const detail = await call(made, `/api/jobs/${jobId}`)
    expect(detail.status).toBe(404)
    expect(await detail.text()).toContain('CONSOLE_JOB_NOT_FOUND')
    const status = await call(made, '/api/status')
    expect(status.status).toBe(200)
    const statusBody = (await status.json()) as { job: JobRecord | null }
    expect(statusBody.job).toBeNull()

    const cancel = await call(made, `/api/jobs/${jobId}/cancel`, { method: 'POST' })
    expect(cancel.status).toBe(404)
    const cancelText = await cancel.text()
    expect(cancelText).not.toContain('ontology:agent-desk:Area/alpha')
    const jobs = new JobStore(join(made.workspace.cacheDir, DB_FILE))
    try {
      expect(jobs.get(jobId)?.state).toBe('running')
    } finally {
      jobs.close()
    }
  })

  it('refuses a validation identity header in a production workspace before any job read', async () => {
    const made = await fixture()
    if (made.ownerCredential === undefined) throw new Error('missing owner credential')
    const validator = addIdentity({
      registryDir: made.workspace.registryDir,
      credential: made.ownerCredential,
      id: 'validator',
      kind: 'validation',
    }).credential
    const store = new JobStore(join(made.workspace.cacheDir, DB_FILE))
    let jobId = ''
    try {
      const job = store.createSwarmJob(
        { name: 'Ontology run', type: 'swarm', startedBy: 'cli', runner: 'opencode' },
        {
          phase: 'Starting 1 slice',
          total: 1,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: [jobSlice({ key: 'ontology:agent-desk:Area/alpha', index: 0 })],
        },
      )
      jobId = job.id
    } finally {
      store.close()
    }
    const response = await call(made, '/api/jobs/active', {
      headers: {
        'x-atlas-identity': 'validator',
        'x-atlas-identity-credential': validator,
      },
    })
    expect(response.status).toBe(403)
    const text = await response.text()
    expect(text).toContain('ATLAS_IDENTITY_VALIDATION_WORKSPACE_REQUIRED')
    expect(text).not.toContain(jobId)
    const status = await call(made, '/api/status', {
      headers: {
        'x-atlas-identity': 'validator',
        'x-atlas-identity-credential': validator,
      },
    })
    expect(status.status).toBe(200)
    const statusBody = (await status.json()) as { job: JobRecord | null }
    expect(statusBody.job).toBeNull()
  })
})
