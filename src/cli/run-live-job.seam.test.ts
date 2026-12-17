import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type JobRecord, JobStore } from '../core/jobs/store.ts'
import { DB_FILE, loadWorkspace } from '../core/workspace/config.ts'
import { statusReport } from '../extract/status.ts'
import { createServerApp, type ServerApp } from '../server/app.ts'
import { createRunnerStub, type RunnerStub } from '../swarm/stub.test-utils.ts'
import {
  type CommandResult,
  createSeam,
  runAsProcess,
  runInProcess,
  type Seam,
} from './seam.test-utils.ts'

const ORIGIN = 'http://127.0.0.1:4364'

const seams: Seam[] = []
const servers: ServerApp[] = []
const tempDirs: string[] = []

function seam(): Seam {
  const created = createSeam({
    sourceFiles: {
      'src/alpha/a.py': 'def alpha():\n    return 1\n',
      'src/beta/b.py': 'def beta():\n    return 2\n',
    },
  })
  seams.push(created)
  return created
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-live-job-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const created of seams.splice(0)) created.cleanup()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

function prepare(s: Seam): void {
  const init = runAsProcess(s, [
    'init',
    '--source',
    s.source,
    '--target',
    s.target,
    '--owner',
    'acme',
    '--runner',
    'opencode',
  ])
  expect(init.code, init.stderr).toBe(0)
  const build = runAsProcess(s, ['build'])
  expect(build.code, build.stderr).toBe(0)
}

function withRunner(s: Seam, stub: RunnerStub): NodeJS.ProcessEnv {
  return { ...s.env, PATH: `${stub.dir}${delimiter}${s.env.PATH ?? ''}` }
}

const VALID_ANSWER = JSON.stringify({
  types: [{ name: 'Screen', definition: 'A product surface' }],
  relations: [{ name: 'renders', definition: 'A screen draws a panel' }],
  rationale: 'The GUI has screens.',
})

function emitAnswerCode(answer: string): string {
  return `
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: ${JSON.stringify(answer)} } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`
}

/** Wait for an empty gate file per CLI call, so the test can observe live slice state. */
function gatedBehaviour(gateDir: string): string {
  return `
const path = require('node:path')
const calls = fs.readFileSync(logPath, 'utf8').trim().split('\\n').filter(Boolean).length
const gate = path.join(${JSON.stringify(gateDir)}, String(calls))
const emit = () => {${emitAnswerCode(VALID_ANSWER)}
}
const check = () => {
  if (fs.existsSync(gate)) {
    emit()
    return
  }
  setTimeout(check, 20)
}
check()
`
}

/** One area succeeds, the beta area always answers a schema-invalid payload. */
function partialBehaviour(): string {
  return `
const answer = ${JSON.stringify(VALID_ANSWER)}
let slice = ''
try {
  slice = JSON.parse(stdin || '{}').slice || ''
} catch {}
const text = slice.includes('/beta') ? ${JSON.stringify(JSON.stringify({ types: 'broken' }))} : answer
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForSwarm(
  store: JobStore,
  predicate: (job: JobRecord) => boolean,
  label: string,
  timeoutMs = 15_000,
): Promise<JobRecord> {
  const deadline = Date.now() + timeoutMs
  let last: JobRecord[] = []
  while (Date.now() < deadline) {
    last = store.list().filter((job) => job.type === 'swarm')
    const match = last.find(predicate)
    if (match !== undefined) return match
    await delay(25)
  }
  throw new Error(
    `timed out waiting for ${label}; swarm jobs: ${JSON.stringify(
      last.map((job) => ({
        id: job.id,
        state: job.state,
        phase: job.phase,
        done: job.done,
        slices: job.slices.map((slice) => [slice.key, slice.state, slice.attempts]),
      })),
    )}`,
  )
}

async function waitForStubCalls(
  stub: RunnerStub,
  expected: number,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      if (stub.calls().length >= expected) return
    } catch {
      // The stub writes its call log on its first invocation; keep waiting.
    }
    await delay(25)
  }
  throw new Error(`timed out waiting for ${expected} runner stub call(s)`)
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

async function sessionCookie(server: ServerApp): Promise<string> {
  const exchange = await server.app.request(`${ORIGIN}/api/session`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ token: server.session.token }),
  })
  expect(exchange.status).toBe(200)
  return (exchange.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
}

describe('live swarm job records (ticket #204)', { timeout: 60_000 }, () => {
  it('creates the job running and moves slices through running to succeeded, then cached on rerun', async () => {
    const s = seam()
    prepare(s)
    const gates = tempDir()
    const stub = createRunnerStub({ behaviour: gatedBehaviour(gates) })
    const env = withRunner(s, stub)
    const jobs = new JobStore(join(s.workspace, '.atlas', DB_FILE))
    try {
      const running = runInProcess(
        s,
        ['run', 'ontology', '--yes', '--concurrency', '1', '--model', 'test-model'],
        env,
      )
      const live = await waitForSwarm(
        jobs,
        (job) => job.state === 'running' && job.slices.some((slice) => slice.state === 'running'),
        'first slice running',
      )
      expect(live).toMatchObject({
        name: 'Ontology run',
        type: 'swarm',
        state: 'running',
        startedBy: 'cli',
        runner: 'opencode',
        model: 'test-model',
        done: 0,
        total: 2,
        failedSlices: [],
      })
      expect(live.slices).toHaveLength(2)
      expect(live.slices.map((slice) => slice.index)).toEqual([0, 1])
      expect(live.slices[0]).toMatchObject({ state: 'running', attempts: 1, phase: 'Running' })
      expect(live.slices[0]?.startedAt).not.toBeNull()
      expect(live.slices[0]?.finishedAt).toBeNull()
      expect(live.slices[1]).toMatchObject({
        state: 'pending',
        attempts: 0,
        startedAt: null,
        finishedAt: null,
        phase: 'Waiting',
      })
      expect(live.slices[0]?.key).toContain('/alpha')
      expect(live.slices[1]?.key).toContain('/beta')
      expect(live.phase).toBe(`Running ${live.slices[0]?.key}`)
      expect(live.startedAt).not.toBeNull()

      writeFileSync(join(gates, '1'), 'go')
      const second = await waitForSwarm(
        jobs,
        (job) =>
          job.id === live.id &&
          job.state === 'running' &&
          job.slices[0]?.state === 'succeeded' &&
          job.slices[1]?.state === 'running',
        'second slice running',
      )
      expect(second.done).toBe(1)
      expect(second.slices[0]).toMatchObject({
        state: 'succeeded',
        attempts: 1,
        errorCode: null,
        reason: null,
        phase: 'Succeeded',
        proposalId: 'P-001',
      })
      expect(second.slices[0]?.finishedAt).not.toBeNull()
      expect(second.slices[0]?.durationMs).not.toBeNull()
      expect(second.phase).toBe(`Running ${second.slices[1]?.key}`)

      writeFileSync(join(gates, '2'), 'go')
      const finished = await running
      expect(finished.code, finished.stderr).toBe(0)
      const settled = jobs.get(live.id)
      expect(settled).toMatchObject({
        state: 'succeeded',
        done: 2,
        total: 2,
        phase: 'Run succeeded',
        error: null,
        preserved: null,
        failedSlices: [],
      })
      expect(settled?.slices.map((slice) => slice.state)).toEqual(['succeeded', 'succeeded'])
      expect(settled?.slices[1]).toMatchObject({
        attempts: 1,
        proposalId: 'P-002',
        phase: 'Succeeded',
      })
      expect(settled?.endedAt).not.toBeNull()
      expect(settled?.slices[1]?.finishedAt).not.toBeNull()
      expect(settled?.slices[1]?.durationMs).not.toBeNull()

      // A second run serves both slices from the cache with no CLI call and
      // still lands a complete terminal job record.
      const calls = stub.calls().length
      const again = runInProcess(s, ['run', 'ontology', '--yes'], env)
      const cached = await waitForSwarm(
        jobs,
        (job) => job.id !== live.id && job.state === 'succeeded',
        'cached run settled',
      )
      expect((await again).code).toBe(0)
      expect(stub.calls()).toHaveLength(calls)
      expect(cached).toMatchObject({
        state: 'succeeded',
        done: 2,
        total: 2,
        phase: 'Run succeeded',
        failedSlices: [],
      })
      expect(cached.slices.map((slice) => slice.state)).toEqual(['cached', 'cached'])
      expect(
        cached.slices.every(
          (slice) =>
            slice.phase === 'Cached' &&
            slice.errorCode === null &&
            slice.attempts === 0 &&
            slice.finishedAt !== null,
        ),
      ).toBe(true)
      expect(cached.slices.map((slice) => slice.proposalId)).toEqual(['P-001', 'P-002'])
      expect(cached.slices.every((slice) => slice.originRunId !== null)).toBe(true)
    } finally {
      jobs.close()
    }
  })

  it('persists failed slices and failed keys, then caches the succeeded slice on a rerun', async () => {
    const s = seam()
    prepare(s)
    const stub = createRunnerStub({ behaviour: partialBehaviour() })
    const env = withRunner(s, stub)
    const jobs = new JobStore(join(s.workspace, '.atlas', DB_FILE))
    try {
      const first = await runInProcess(s, ['run', 'ontology', '--yes', '--concurrency', '1'], env)
      expect(first.code).toBe(1)
      expect(first.stderr).toContain('ATLAS_RUN_PARTIAL')
      const job = jobs.list().find((entry) => entry.type === 'swarm')
      expect(job).toBeDefined()
      const alpha = job?.slices.find((slice) => slice.key.includes('/alpha'))
      const beta = job?.slices.find((slice) => slice.key.includes('/beta'))
      expect(beta?.key).toBeDefined()
      expect(job).toMatchObject({
        state: 'partial',
        done: 1,
        total: 2,
        phase: 'Run partial',
        failedSlices: [beta?.key],
        error: { code: 'ATLAS_RUN_PARTIAL' },
      })
      expect(alpha).toMatchObject({
        state: 'succeeded',
        attempts: 1,
        phase: 'Succeeded',
        errorCode: null,
        reason: null,
        proposalId: 'P-001',
      })
      expect(beta).toMatchObject({
        state: 'failed',
        attempts: 2,
        phase: 'Failed',
        errorCode: 'ATLAS_RUNNER_OUTPUT_INVALID',
        proposalId: null,
      })
      expect(beta?.reason).toContain('does not match the proposal schema')
      expect(beta?.startedAt).not.toBeNull()
      expect(beta?.finishedAt).not.toBeNull()
      expect(beta?.durationMs).not.toBeNull()
      expect(alpha?.module).toBeNull()
      expect(alpha?.itemId).toBeNull()

      const callsBefore = stub.calls().length
      const second = await runInProcess(s, ['run', 'ontology', '--yes', '--concurrency', '1'], env)
      expect(second.code).toBe(1)
      const rerun = jobs.list().find((entry) => entry.type === 'swarm' && entry.id !== job?.id)
      expect(rerun).toBeDefined()
      const alphaAgain = rerun?.slices.find((slice) => slice.key.includes('/alpha'))
      const betaAgain = rerun?.slices.find((slice) => slice.key.includes('/beta'))
      expect(rerun).toMatchObject({
        state: 'partial',
        done: 1,
        total: 2,
        failedSlices: [betaAgain?.key],
      })
      expect(alphaAgain).toMatchObject({
        state: 'cached',
        phase: 'Cached',
        attempts: 0,
        errorCode: null,
        proposalId: 'P-001',
      })
      expect(betaAgain).toMatchObject({
        state: 'failed',
        attempts: 2,
        errorCode: 'ATLAS_RUNNER_OUTPUT_INVALID',
      })
      expect(stub.calls()).toHaveLength(callsBefore + 2)
    } finally {
      jobs.close()
    }
  })

  it('persists only sanitized coded summaries and never leaks answer or runner stderr secrets', async () => {
    const s = seam()
    prepare(s)
    const behaviour = `
let key = ''
try { key = JSON.parse(stdin || '{}').slice || '' } catch {}
if (key.includes('/alpha')) {
  console.log('SECRET_TOKEN_ABC not json output')
  console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: 'SECRET_TOKEN_ABC' } }))
} else {
  console.error('STDERR_SECRET_XYZ SECRET_TOKEN_ABC')
  process.exit(3)
}
`
    const stub = createRunnerStub({ behaviour })
    const env = withRunner(s, stub)
    const result = await runInProcess(
      s,
      ['run', 'ontology', '--yes', '--concurrency', '1', '--json'],
      env,
    )
    expect(result.code).toBe(1)
    const combined = result.stdout + result.stderr
    expect(combined).not.toContain('SECRET_TOKEN_ABC')
    expect(combined).not.toContain('STDERR_SECRET_XYZ')
    const jobs = new JobStore(join(s.workspace, '.atlas', DB_FILE))
    let job: JobRecord
    try {
      const found = jobs.list().find((entry) => entry.type === 'swarm')
      if (found === undefined) throw new Error('swarm job missing')
      job = found
      const serialized = JSON.stringify(job)
      expect(serialized).not.toContain('SECRET_TOKEN_ABC')
      expect(serialized).not.toContain('STDERR_SECRET_XYZ')
      const alpha = job.slices.find((slice) => slice.key.includes('/alpha'))
      const beta = job.slices.find((slice) => slice.key.includes('/beta'))
      expect(alpha).toMatchObject({
        state: 'failed',
        attempts: 2,
        errorCode: 'ATLAS_RUNNER_OUTPUT_INVALID',
        reason: 'ATLAS_RUNNER_OUTPUT_INVALID: the answer is not valid JSON',
      })
      expect(beta).toMatchObject({
        state: 'failed',
        attempts: 2,
        errorCode: 'ATLAS_RUNNER_FAILED',
        reason: 'ATLAS_RUNNER_FAILED: the runner exited without a valid answer',
      })
      expect(job).toMatchObject({
        state: 'partial',
        error: {
          code: 'ATLAS_RUN_PARTIAL',
          message: 'The run finished with 2 failed slices',
        },
        failedSlices: [alpha?.key, beta?.key],
      })
      expect(job.error?.why).toContain('see each slice error code')
      expect(job.error?.why).not.toContain('SECRET_TOKEN_ABC')
    } finally {
      jobs.close()
    }
    const raw = new Database(join(s.workspace, '.atlas', DB_FILE))
    try {
      const row = raw.prepare('SELECT * FROM jobs WHERE id = ?').get(job.id) as unknown
      const rowText = JSON.stringify(row)
      expect(rowText).not.toContain('SECRET_TOKEN_ABC')
      expect(rowText).not.toContain('STDERR_SECRET_XYZ')
    } finally {
      raw.close()
    }
    const eventsText = readFileSync(join(s.workspace, 'registry', 'events.jsonl'), 'utf8')
    expect(eventsText).not.toContain('SECRET_TOKEN_ABC')
    expect(eventsText).not.toContain('STDERR_SECRET_XYZ')
    expect(eventsText).toContain(
      'malformed-line: a line of output is not valid JSON for the runner',
    )
    const workspace = loadWorkspace(s.workspace)
    const server = createServerApp({
      workspace,
      version: '0.1.0',
      port: 4364,
      env: s.env,
      status: () => statusReport(workspace, { env: s.env }),
    })
    servers.push(server)
    const cookie = await sessionCookie(server)
    for (const path of ['/api/jobs', `/api/jobs/${job.id}`, '/api/jobs/active', '/api/status']) {
      const response = await call(server, cookie, path)
      expect(response.status, path).toBe(200)
      const text = await response.text()
      expect(text, path).not.toContain('SECRET_TOKEN_ABC')
      expect(text, path).not.toContain('STDERR_SECRET_XYZ')
    }
  })

  it('cancels a live run through the server, watches its state and lands the honest cancelled record', async () => {
    const s = seam()
    prepare(s)
    const workspace = loadWorkspace(s.workspace)
    const server = createServerApp({
      workspace,
      version: '0.1.0',
      port: 4364,
      env: s.env,
      status: () => statusReport(workspace, { env: s.env }),
    })
    servers.push(server)
    const cookie = await sessionCookie(server)
    const gates = tempDir()
    const stub = createRunnerStub({ behaviour: gatedBehaviour(gates) })
    const jobs = new JobStore(join(s.workspace, '.atlas', DB_FILE))
    let running: Promise<CommandResult> | undefined
    try {
      running = runInProcess(
        s,
        ['run', 'ontology', '--yes', '--concurrency', '1'],
        withRunner(s, stub),
      )
      const live = await waitForSwarm(
        jobs,
        (job) => job.state === 'running' && job.slices.some((slice) => slice.state === 'running'),
        'live running slice',
      )
      // Make sure the gated runner process is actually running before the
      // cancel lands, so the test cancels mid-slice rather than mid-spawn.
      await waitForStubCalls(stub, 1)

      const activeResponse = await call(server, cookie, '/api/jobs/active')
      expect(activeResponse.status).toBe(200)
      const active = (await activeResponse.json()) as { job: JobRecord }
      expect(active.job.id).toBe(live.id)
      expect(active.job.total).toBe(2)
      expect(active.job.done).toBe(0)
      expect(active.job.phase).toBe(`Running ${live.slices[0]?.key}`)
      expect(active.job.slices.map((slice) => slice.state)).toEqual(['running', 'pending'])
      expect(active.job.slices[0]?.key).toBe(live.slices[0]?.key)

      const status = (await (await call(server, cookie, '/api/status')).json()) as {
        job: JobRecord | null
      }
      expect(status.job?.id).toBe(live.id)

      const cancelledResponse = await call(server, cookie, `/api/jobs/${live.id}/cancel`, {
        method: 'POST',
      })
      expect(cancelledResponse.status).toBe(200)
      const cancelled = (await cancelledResponse.json()) as { job: JobRecord }
      expect(cancelled.job.id).toBe(live.id)
      expect(cancelled.job.state).toBe('cancelled')
      expect(cancelled.job.error?.code).toBe('ATLAS_RUN_CANCELLED')
      expect(cancelled.job.phase).toBe('Cancelled')
      expect(cancelled.job.slices[0]).toMatchObject({
        state: 'failed',
        phase: 'Cancelled',
        errorCode: 'ATLAS_RUN_CANCELLED',
        reason: 'cancelled',
      })

      const result = await running
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('ATLAS_RUN_CANCELLED')
      const settled = jobs.get(live.id)
      expect(settled).toMatchObject({
        state: 'cancelled',
        phase: 'Cancelled',
        done: 0,
        total: 2,
        failedSlices: [settled?.slices[0]?.key],
        error: { code: 'ATLAS_RUN_CANCELLED' },
      })
      expect(settled?.slices[0]).toMatchObject({
        state: 'failed',
        phase: 'Cancelled',
        errorCode: 'ATLAS_RUN_CANCELLED',
        reason: 'cancelled',
      })
      expect(settled?.slices[1]).toMatchObject({ state: 'skipped', phase: 'Skipped' })
      expect(settled?.slices[1]?.reason).toContain('not started')
      expect(settled?.endedAt).not.toBeNull()
      expect(stub.calls()).toHaveLength(1)

      const after = (await (await call(server, cookie, '/api/jobs/active')).json()) as {
        job: JobRecord | null
      }
      expect(after.job).toBeNull()
      const history = (await (await call(server, cookie, '/api/jobs')).json()) as {
        jobs: JobRecord[]
      }
      const listed = history.jobs.find((job) => job.id === live.id)
      expect(listed?.slices).toHaveLength(2)
      expect(listed?.state).toBe('cancelled')
    } finally {
      writeFileSync(join(gates, '1'), 'go')
      writeFileSync(join(gates, '2'), 'go')
      if (running !== undefined) await running.catch(() => undefined)
      jobs.close()
    }
  })

  it('cancels a live run cooperatively when SIGINT fires', async () => {
    const s = seam()
    prepare(s)
    const gates = tempDir()
    const stub = createRunnerStub({ behaviour: gatedBehaviour(gates) })
    const env = withRunner(s, stub)
    const jobs = new JobStore(join(s.workspace, '.atlas', DB_FILE))
    let captured: (() => void) | undefined
    const originalOnce = process.once.bind(process)
    const onceSpy = vi.spyOn(process, 'once').mockImplementation(((
      event: string | symbol,
      listener: (...args: unknown[]) => void,
    ) => {
      if (event === 'SIGINT') {
        captured = listener as () => void
        return process
      }
      return originalOnce(event, listener as never)
    }) as typeof process.once)
    let running: Promise<CommandResult> | undefined
    try {
      running = runInProcess(s, ['run', 'ontology', '--yes', '--concurrency', '1'], env)
      const live = await waitForSwarm(
        jobs,
        (job) => job.state === 'running' && job.slices.some((slice) => slice.state === 'running'),
        'live running slice before SIGINT',
      )
      await waitForStubCalls(stub, 1)
      expect(captured).toBeDefined()
      captured?.()
      const result = await running
      expect(result.code).toBe(1)
      const settled = jobs.get(live.id)
      expect(settled).toMatchObject({
        state: 'cancelled',
        phase: 'Cancelled',
        done: 0,
        total: 2,
        failedSlices: [settled?.slices[0]?.key],
        error: { code: 'ATLAS_RUN_CANCELLED' },
      })
      expect(settled?.slices[0]).toMatchObject({
        state: 'failed',
        phase: 'Cancelled',
        reason: 'cancelled',
        errorCode: 'ATLAS_RUN_CANCELLED',
      })
      expect(settled?.slices[1]).toMatchObject({
        state: 'skipped',
        phase: 'Skipped',
        reason: 'not started: run cancelled',
        errorCode: 'ATLAS_RUN_CANCELLED',
      })
      expect(stub.calls()).toHaveLength(1)
    } finally {
      onceSpy.mockRestore()
      writeFileSync(join(gates, '1'), 'go')
      writeFileSync(join(gates, '2'), 'go')
      if (running !== undefined) await running.catch(() => undefined)
      jobs.close()
    }
  })
})
