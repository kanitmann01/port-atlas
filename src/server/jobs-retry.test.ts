import { writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createSeam, runInProcess, type Seam } from '../cli/seam.test-utils.ts'
import { addIdentity, setWorkspaceClassification } from '../core/identity/store.ts'
import { type JobRecord, type JobSlice, JobStore } from '../core/jobs/store.ts'
import { DB_FILE, initWorkspace, loadWorkspace, type Workspace } from '../core/workspace/config.ts'
import { statusReport } from '../extract/status.ts'
import { createRunnerStub, type RunnerStub } from '../swarm/stub.test-utils.ts'
import { createServerApp, type ServerApp } from './app.ts'

const PORT = 4372
const ORIGIN = `http://127.0.0.1:${PORT}`

const seams: Seam[] = []
const servers: ServerApp[] = []

const VALID_ANSWER = JSON.stringify({
  types: [{ name: 'Screen', definition: 'A product surface' }],
  relations: [{ name: 'renders', definition: 'A screen draws a panel' }],
  rationale: 'The GUI has screens.',
})

function emitValidAnswer(): string {
  return `
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: ${JSON.stringify(VALID_ANSWER)} } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`
}

const validBehaviour = emitValidAnswer()
const failingBehaviour = `
let key = ''
try { key = JSON.parse(stdin || '{}').slice || '' } catch {}
if (key.includes('/alpha')) {
${emitValidAnswer()}
} else {
  console.error('SECRET_RETRY_TOKEN stderr')
  console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: 'SECRET_RETRY_TOKEN not json' } }))
}
`
const slowValidBehaviour = `
setTimeout(() => {
${emitValidAnswer()}
}, 500)
`

function withRunner(s: Seam, stub: RunnerStub): NodeJS.ProcessEnv {
  return { ...s.env, PATH: `${stub.dir}${delimiter}${s.env.PATH ?? ''}` }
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

interface Fixture {
  seam: Seam
  workspace: Workspace
  original: JobRecord
  ownerCredential?: string | undefined
}

async function fixture(): Promise<Fixture> {
  const seam = createSeam({
    sourceFiles: {
      'src/alpha/a.py': 'def alpha():\n    return 1\n',
      'src/beta/b.py': 'def beta():\n    return 2\n',
    },
  })
  seams.push(seam)
  const initialized = await initWorkspace({
    root: seam.workspace,
    source: seam.source,
    target: seam.target,
    owner: 'kanitmann01',
    runner: 'opencode',
  })
  const build = await runInProcess(seam, ['build'])
  expect(build.code, build.stderr).toBe(0)
  const partial = await runInProcess(
    seam,
    ['run', 'ontology', '--yes', '--concurrency', '1', '--json'],
    withRunner(seam, createRunnerStub({ behaviour: failingBehaviour })),
  )
  expect(partial.code, partial.stderr).toBe(1)
  const store = new JobStore(join(seam.workspace, '.atlas', DB_FILE))
  try {
    const original = store.list().find((job) => job.type === 'swarm')
    if (original === undefined) throw new Error('partial fixture recorded no swarm job')
    return {
      seam,
      workspace: loadWorkspace(seam.workspace),
      original,
      ownerCredential: initialized.ownerCredential,
    }
  } finally {
    store.close()
  }
}

function makeServer(made: Fixture, env: NodeJS.ProcessEnv): ServerApp {
  const server = createServerApp({
    workspace: made.workspace,
    version: '0.1.0',
    port: PORT,
    env,
    status: () => statusReport(made.workspace, { env }),
  })
  servers.push(server)
  return server
}

async function sessionCookie(server: ServerApp): Promise<string> {
  const exchange = await server.app.request(`${ORIGIN}/api/session`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ token: server.session.token }),
  })
  expect(exchange.status).toBe(200)
  return (exchange.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
}

async function call(
  server: ServerApp,
  cookie: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return server.app.request(`${ORIGIN}${path}`, {
    ...init,
    headers: { origin: ORIGIN, cookie, ...(init.headers ?? {}) },
  })
}

function callsOf(stub: RunnerStub): ReturnType<RunnerStub['calls']> {
  try {
    return stub.calls()
  } catch {
    return []
  }
}

function jsonPath(path: string): string {
  return JSON.stringify(path).slice(1, -1)
}

async function waitForJob(
  store: JobStore,
  id: string,
  predicate: (job: JobRecord) => boolean,
  timeoutMs = 15_000,
): Promise<JobRecord> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const job = store.get(id)
    if (job !== null && predicate(job)) return job
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for job ${id}`)
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const seam of seams.splice(0)) seam.cleanup()
})

describe('job retry and result routes (ticket #205)', { timeout: 60_000 }, () => {
  it('retries a failed swarm job over HTTP, links it to the original and serves the safe result', async () => {
    const made = await fixture()
    const retryStub = createRunnerStub({ behaviour: validBehaviour })
    const server = makeServer(made, withRunner(made.seam, retryStub))
    const cookie = await sessionCookie(server)
    const store = new JobStore(join(made.workspace.cacheDir, DB_FILE))
    try {
      const originalBefore = store.get(made.original.id)
      writeFileSync(join(made.seam.root, 'secret.txt'), 'SECRET_OUTSIDE_FILE')

      const response = await call(server, cookie, `/api/jobs/${made.original.id}/retry`, {
        method: 'POST',
      })
      expect(response.status).toBe(200)
      const body = (await response.json()) as { job: JobRecord }
      expect(body.job.id).not.toBe(made.original.id)
      expect(body.job).toMatchObject({
        type: 'swarm',
        task: 'ontology',
        state: 'running',
        parentJobId: made.original.id,
        startedBy: 'console',
        done: 0,
        total: 2,
        failedSlices: [],
      })
      expect(body.job.runId).not.toBeNull()
      expect(body.job.runId).not.toBe(made.original.runId)

      const settled = await server.jobs.waitFor(body.job.id)
      expect(settled).toMatchObject({
        id: body.job.id,
        state: 'succeeded',
        done: 2,
        total: 2,
        phase: 'Run succeeded',
        failedSlices: [],
        error: null,
      })
      expect(settled.slices.map((slice) => slice.state)).toEqual(['cached', 'succeeded'])
      expect(callsOf(retryStub)).toHaveLength(1)
      expect(callsOf(retryStub)[0]?.stdin).toContain('/beta')
      expect(store.get(made.original.id)).toEqual(originalBefore)

      const resultResponse = await call(server, cookie, `/api/jobs/${body.job.id}/result`)
      expect(resultResponse.status).toBe(200)
      const resultText = await resultResponse.text()
      expect(resultText).not.toContain('SECRET_RETRY_TOKEN')
      expect(resultText).not.toContain('SECRET_OUTSIDE_FILE')
      expect(resultText).not.toContain(jsonPath(made.seam.root))
      const result = JSON.parse(resultText) as {
        schemaVersion: number
        jobId: string
        parentJobId: string
        runId: string
        state: string
        slices: JobSlice[]
        proposals: Array<{
          key: string | null
          proposalId: string
          kind: string | null
          available: boolean
          proposal: { kind?: string } | null
        }>
      }
      expect(result).toMatchObject({
        schemaVersion: 1,
        jobId: body.job.id,
        parentJobId: made.original.id,
        runId: body.job.runId,
        state: 'succeeded',
      })
      expect(result.slices.map((slice) => slice.state)).toEqual(['cached', 'succeeded'])
      expect(result.proposals).toHaveLength(2)
      expect(result.proposals[0]).toMatchObject({
        key: `${made.original.runId}/P-001`,
        proposalId: 'P-001',
        kind: 'ontology',
        available: true,
      })
      expect(result.proposals[1]).toMatchObject({
        key: `${body.job.runId}/P-002`,
        proposalId: 'P-002',
        kind: 'ontology',
        available: true,
        proposal: { kind: 'ontology' },
      })

      const historical = await call(server, cookie, `/api/jobs/${made.original.id}/result`)
      expect(historical.status).toBe(200)
      const originalResult = (await historical.json()) as {
        parentJobId: string | null
        state: string
        proposals: Array<{ proposalId: string; available: boolean }>
      }
      expect(originalResult.parentJobId).toBeNull()
      expect(originalResult.state).toBe('partial')
      expect(originalResult.proposals).toHaveLength(1)
      expect(originalResult.proposals[0]?.available).toBe(true)
    } finally {
      store.close()
    }
  })

  it('refuses a duplicate concurrent retry with a coded conflict and keeps the original untouched', async () => {
    const made = await fixture()
    const slowStub = createRunnerStub({ behaviour: slowValidBehaviour })
    const server = makeServer(made, withRunner(made.seam, slowStub))
    const cookie = await sessionCookie(server)
    const store = new JobStore(join(made.workspace.cacheDir, DB_FILE))
    try {
      const originalBefore = store.get(made.original.id)
      const first = await call(server, cookie, `/api/jobs/${made.original.id}/retry`, {
        method: 'POST',
      })
      expect(first.status).toBe(200)
      const firstBody = (await first.json()) as { job: JobRecord }
      expect(firstBody.job.state).toBe('running')

      const second = await call(server, cookie, `/api/jobs/${made.original.id}/retry`, {
        method: 'POST',
      })
      expect(second.status).toBe(409)
      const secondBody = (await second.json()) as { error: { code: string } }
      expect(secondBody.error.code).toBe('ATLAS_JOB_RETRY_IN_PROGRESS')

      const settled = await server.jobs.waitFor(firstBody.job.id)
      expect(settled.state).toBe('succeeded')
      expect(store.get(made.original.id)).toEqual(originalBefore)
      expect(callsOf(slowStub)).toHaveLength(1)
      const children = store.list().filter((job) => job.parentJobId === made.original.id)
      expect(children).toHaveLength(1)
    } finally {
      store.close()
    }
  })

  it('cancels a running retry through the server, keeping the original untouched', async () => {
    const made = await fixture()
    const hangingStub = createRunnerStub({
      behaviour: `setInterval(() => {}, 1000)`,
    })
    const server = makeServer(made, withRunner(made.seam, hangingStub))
    const cookie = await sessionCookie(server)
    const store = new JobStore(join(made.workspace.cacheDir, DB_FILE))
    try {
      const originalBefore = store.get(made.original.id)
      const started = await call(server, cookie, `/api/jobs/${made.original.id}/retry`, {
        method: 'POST',
      })
      expect(started.status).toBe(200)
      const { job } = (await started.json()) as { job: JobRecord }
      const live = await waitForJob(
        store,
        job.id,
        (entry) =>
          entry.state === 'running' &&
          entry.slices.some((slice) => slice.state === 'running') &&
          entry.slices.some((slice) => slice.state === 'cached' || slice.state === 'succeeded'),
      )
      const cancelled = await call(server, cookie, `/api/jobs/${live.id}/cancel`, {
        method: 'POST',
      })
      expect(cancelled.status).toBe(200)
      const cancelledBody = (await cancelled.json()) as { job: JobRecord }
      expect(cancelledBody.job).toMatchObject({
        id: live.id,
        state: 'cancelled',
        parentJobId: made.original.id,
        error: { code: 'ATLAS_RUN_CANCELLED' },
      })
      const settled = await server.jobs.waitFor(live.id)
      expect(settled.state).toBe('cancelled')
      expect(settled.phase).toBe('Cancelled')
      expect(settled.slices.some((slice) => slice.state === 'failed')).toBe(true)
      expect(settled.slices.some((slice) => slice.state === 'cached')).toBe(true)
      expect(store.get(made.original.id)).toEqual(originalBefore)
      const result = await call(server, cookie, `/api/jobs/${live.id}/result`)
      expect(result.status).toBe(200)
      expect(((await result.json()) as { state: string }).state).toBe('cancelled')
    } finally {
      store.close()
    }
  })

  it('refuses unknown, active, non-retryable and precondition-failing retries with coded errors', async () => {
    const made = await fixture()
    const retryStub = createRunnerStub({ behaviour: validBehaviour })
    const server = makeServer(made, withRunner(made.seam, retryStub))
    const cookie = await sessionCookie(server)
    const store = new JobStore(join(made.workspace.cacheDir, DB_FILE))
    try {
      const unknown = await call(server, cookie, '/api/jobs/nope/retry', { method: 'POST' })
      expect(unknown.status).toBe(404)
      expect(((await unknown.json()) as { error: { code: string } }).error.code).toBe(
        'CONSOLE_JOB_NOT_FOUND',
      )

      const build = store.create({ name: 'Build graph', type: 'build', startedBy: 'console' })
      store.update(build.id, { state: 'failed' })
      const buildRetry = await call(server, cookie, `/api/jobs/${build.id}/retry`, {
        method: 'POST',
      })
      expect(buildRetry.status).toBe(409)
      expect(((await buildRetry.json()) as { error: { code: string } }).error.code).toBe(
        'ATLAS_JOB_NOT_RETRYABLE',
      )

      const succeeded = store.createSwarmJob(
        {
          name: 'Ontology run',
          type: 'swarm',
          startedBy: 'cli',
          runner: 'opencode',
          task: 'ontology',
        },
        {
          phase: 'Starting 2 slices',
          total: 2,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: made.original.slices.map((slice) => ({
            ...slice,
            state: 'succeeded',
            phase: 'Succeeded',
            proposalId: 'P-001',
          })),
        },
      )
      store.finishSwarmJob(succeeded.id, {
        state: 'succeeded',
        done: 2,
        total: 2,
        phase: 'Run succeeded',
        endedAt: '2026-12-16T00:00:05.000Z',
        error: null,
        preserved: null,
        slices: store.get(succeeded.id)?.slices ?? [],
      })
      const succeededRetry = await call(server, cookie, `/api/jobs/${succeeded.id}/retry`, {
        method: 'POST',
      })
      expect(succeededRetry.status).toBe(409)
      expect(((await succeededRetry.json()) as { error: { code: string } }).error.code).toBe(
        'ATLAS_JOB_NOT_RETRYABLE',
      )

      const active = store.createSwarmJob(
        {
          name: 'Ontology run',
          type: 'swarm',
          startedBy: 'cli',
          runner: 'opencode',
          task: 'ontology',
        },
        {
          phase: 'Running slices',
          total: 2,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: made.original.slices.map((slice) => ({ ...slice, state: 'pending' })),
        },
      )
      const activeRetry = await call(server, cookie, `/api/jobs/${active.id}/retry`, {
        method: 'POST',
      })
      expect(activeRetry.status).toBe(409)
      expect(((await activeRetry.json()) as { error: { code: string } }).error.code).toBe(
        'ATLAS_JOB_RETRY_ACTIVE',
      )

      // Missing runner precondition on the real retry path: a server without the
      // stub sees the recorded opencode runner as unavailable.
      const noRunnerServer = makeServer(made, { ...made.seam.env, PATH: '' })
      const noRunnerCookie = await sessionCookie(noRunnerServer)
      const missingRunner = await call(
        noRunnerServer,
        noRunnerCookie,
        `/api/jobs/${made.original.id}/retry`,
        { method: 'POST' },
      )
      expect(missingRunner.status).toBeGreaterThanOrEqual(400)
      expect(((await missingRunner.json()) as { error: { code: string } }).error.code).toBe(
        'ATLAS_RUNNER_UNAVAILABLE',
      )
      expect(callsOf(retryStub)).toHaveLength(0)
      expect(store.get(made.original.id)?.state).toBe('partial')
    } finally {
      store.close()
    }
  })

  it('confines proposal reads, refuses missing results and keeps validation identities out', async () => {
    const made = await fixture()
    const server = makeServer(made, made.seam.env)
    const cookie = await sessionCookie(server)
    const store = new JobStore(join(made.workspace.cacheDir, DB_FILE))
    try {
      writeFileSync(join(made.workspace.cacheDir, 'secret-outside.json'), '{"secret":"OUTSIDE"}')
      const maliciousSlices = [
        jobSlice({
          key: 'ontology:agent-desk:Area/src/alpha',
          index: 0,
          state: 'succeeded',
          phase: 'Succeeded',
          proposalId: '../secret-outside',
          originRunId: '..',
        }),
      ]
      const malicious = store.createSwarmJob(
        {
          name: 'Ontology run',
          type: 'swarm',
          startedBy: 'cli',
          runner: 'opencode',
          task: 'ontology',
        },
        {
          phase: 'Starting 1 slice',
          total: 1,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: maliciousSlices,
        },
      )
      store.finishSwarmJob(malicious.id, {
        state: 'succeeded',
        done: 1,
        total: 1,
        phase: 'Run succeeded',
        endedAt: '2026-12-16T00:00:05.000Z',
        error: null,
        preserved: null,
        slices: maliciousSlices,
      })
      const maliciousResponse = await call(server, cookie, `/api/jobs/${malicious.id}/result`)
      expect(maliciousResponse.status).toBe(200)
      const maliciousText = await maliciousResponse.text()
      expect(maliciousText).not.toContain('OUTSIDE')
      const maliciousBody = JSON.parse(maliciousText) as {
        proposals: Array<{
          key: string | null
          runId: string | null
          available: boolean
          proposal: unknown
        }>
      }
      expect(maliciousBody.proposals).toEqual([
        expect.objectContaining({
          key: null,
          runId: null,
          proposalId: '../secret-outside',
          available: false,
          proposal: null,
        }),
      ])

      const missingSlices = [
        jobSlice({
          key: 'ontology:agent-desk:Area/src/alpha',
          index: 0,
          state: 'succeeded',
          phase: 'Succeeded',
          proposalId: 'P-404',
          originRunId: 'run-missing',
        }),
      ]
      const missingProposal = store.createSwarmJob(
        {
          name: 'Ontology run',
          type: 'swarm',
          startedBy: 'cli',
          runner: 'opencode',
          task: 'ontology',
        },
        {
          phase: 'Starting 1 slice',
          total: 1,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: missingSlices,
        },
      )
      store.finishSwarmJob(missingProposal.id, {
        state: 'succeeded',
        done: 1,
        total: 1,
        phase: 'Run succeeded',
        endedAt: '2026-12-16T00:00:05.000Z',
        error: null,
        preserved: null,
        slices: missingSlices,
      })
      const missingProposalResult = await call(
        server,
        cookie,
        `/api/jobs/${missingProposal.id}/result`,
      )
      expect(missingProposalResult.status).toBe(200)
      const missingProposalBody = (await missingProposalResult.json()) as {
        proposals: Array<{
          key: string | null
          runId: string | null
          available: boolean
          proposal: unknown
        }>
      }
      expect(missingProposalBody.proposals).toEqual([
        expect.objectContaining({
          key: null,
          runId: 'run-missing',
          available: false,
          proposal: null,
        }),
      ])

      const running = store.createSwarmJob(
        {
          name: 'Ontology run',
          type: 'swarm',
          startedBy: 'cli',
          runner: 'opencode',
          task: 'ontology',
        },
        {
          phase: 'Starting 1 slice',
          total: 1,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: [jobSlice({ key: 'ontology:agent-desk:Area/src/alpha', index: 0 })],
        },
      )
      const runningResult = await call(server, cookie, `/api/jobs/${running.id}/result`)
      expect(runningResult.status).toBe(404)
      expect(((await runningResult.json()) as { error: { code: string } }).error.code).toBe(
        'CONSOLE_JOB_RESULT_NOT_FOUND',
      )
      const build = store.create({ name: 'Build graph', type: 'build', startedBy: 'console' })
      store.update(build.id, { state: 'succeeded' })
      const buildResult = await call(server, cookie, `/api/jobs/${build.id}/result`)
      expect(buildResult.status).toBe(404)
      expect(((await buildResult.json()) as { error: { code: string } }).error.code).toBe(
        'CONSOLE_JOB_RESULT_NOT_FOUND',
      )
      const historical = store.create({ name: 'Old swarm run', type: 'swarm', startedBy: 'cli' })
      store.update(historical.id, { state: 'failed' })
      const historicalResult = await call(server, cookie, `/api/jobs/${historical.id}/result`)
      expect(historicalResult.status).toBe(404)
      expect(((await historicalResult.json()) as { error: { code: string } }).error.code).toBe(
        'CONSOLE_JOB_RESULT_NOT_FOUND',
      )

      if (made.ownerCredential === undefined) throw new Error('missing owner credential')
      const validator = addIdentity({
        registryDir: made.workspace.registryDir,
        credential: made.ownerCredential,
        id: 'validator',
        kind: 'validation',
      }).credential
      setWorkspaceClassification(made.workspace.registryDir, 'validation', made.ownerCredential)
      const switched = await call(server, cookie, '/api/session/identity', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identityId: 'validator', credential: validator }),
      })
      expect(switched.status).toBe(200)
      const readResult = await call(server, cookie, `/api/jobs/${made.original.id}/result`)
      expect(readResult.status).toBe(403)
      expect(await readResult.text()).toContain('ATLAS_IDENTITY_VALIDATION_READ_UNSUPPORTED')
      const retryResult = await call(server, cookie, `/api/jobs/${made.original.id}/retry`, {
        method: 'POST',
      })
      expect(retryResult.status).toBe(403)
      expect(await retryResult.text()).toContain('ATLAS_IDENTITY_VALIDATION_WRITE_UNSUPPORTED')
      expect(store.get(made.original.id)?.state).toBe('partial')
    } finally {
      store.close()
    }
  })
})
