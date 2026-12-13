import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createSeam, type Seam } from '../cli/seam.test-utils.ts'
import { JobStore } from '../core/jobs/store.ts'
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

async function fixture(): Promise<Fixture> {
  const seam = createSeam()
  await initWorkspace({
    root: seam.workspace,
    source: seam.source,
    target: seam.target,
    owner: 'kanitmann01',
  })
  const workspace = loadWorkspace(seam.workspace)
  const server = makeServer(workspace, seam.env)
  const exchange = await server.app.request(`${ORIGIN}/api/session`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ token: server.session.token }),
  })
  const cookie = (exchange.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  const made = { seam, workspace, server, cookie }
  fixtures.push(made)
  return made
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
