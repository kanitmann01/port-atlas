import { existsSync, readFileSync, rmSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type JobRecord, type JobSlice, JobStore } from '../core/jobs/store.ts'
import { DB_FILE, loadWorkspace } from '../core/workspace/config.ts'
import { statusReport } from '../extract/status.ts'
import { createServerApp, type ServerApp } from '../server/app.ts'
import { createRunnerStub, type RunnerStub } from '../swarm/stub.test-utils.ts'
import { createSeam, runInProcess, type Seam, type SeamOptions } from './seam.test-utils.ts'

const seams: Seam[] = []
const servers: ServerApp[] = []
const ORIGIN = 'http://127.0.0.1:4371'

function seam(options: SeamOptions = {}): Seam {
  const created = createSeam({
    sourceFiles: {
      'src/alpha/a.py': 'def alpha():\n    return 1\n',
      'src/beta/b.py': 'def beta():\n    return 2\n',
    },
    ...options,
  })
  seams.push(created)
  return created
}

function withRunner(s: Seam, stub: RunnerStub): NodeJS.ProcessEnv {
  return { ...s.env, PATH: `${stub.dir}${delimiter}${s.env.PATH ?? ''}` }
}

async function prepare(s: Seam): Promise<void> {
  const init = await runInProcess(s, [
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
  const build = await runInProcess(s, ['build'])
  expect(build.code, build.stderr).toBe(0)
}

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

/** Alpha answers validly; beta fails with a secret marker that must never persist. */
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

/** Every complete JSON document in a stream, one per line or spread over lines. */
function jsonDocuments(text: string): unknown[] {
  const documents: unknown[] = []
  let buffer = ''
  for (const line of text.split('\n')) {
    buffer += `${line}\n`
    try {
      documents.push(JSON.parse(buffer))
      buffer = ''
    } catch {
      // Not complete yet: keep accumulating.
    }
  }
  return documents
}

function errorCode(result: { stderr: string }): string {
  return (JSON.parse(result.stderr) as { error: { code: string } }).error.code
}

/** The stub's recorded calls, or none before its first invocation. */
function callsOf(stub: RunnerStub): ReturnType<RunnerStub['calls']> {
  try {
    return stub.calls()
  } catch {
    return []
  }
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

async function runPartial(s: Seam, stub: RunnerStub): Promise<JobRecord> {
  const result = await runInProcess(
    s,
    ['run', 'ontology', '--yes', '--concurrency', '1', '--json'],
    withRunner(s, stub),
  )
  expect(result.code, result.stderr).toBe(1)
  const store = new JobStore(join(s.workspace, '.atlas', DB_FILE))
  try {
    const job = store.list().find((entry) => entry.type === 'swarm')
    if (job === undefined) throw new Error('partial run recorded no swarm job')
    return job
  } finally {
    store.close()
  }
}

function sliceOf(job: JobRecord, suffix: string): JobSlice {
  const slice = job.slices.find((entry) => entry.key.includes(suffix))
  if (slice === undefined) throw new Error(`no slice matching ${suffix} in ${job.id}`)
  return slice
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const created of seams.splice(0)) created.cleanup()
})

describe('atlas run retry (ticket #205)', { timeout: 60_000 }, () => {
  it('retries failed slices, skips cached succeeded slices, records provenance and opens the result', async () => {
    const s = seam()
    await prepare(s)
    const failing = createRunnerStub({ behaviour: failingBehaviour })
    const original = await runPartial(s, failing)
    const snapshot = JSON.stringify(original)
    expect(original).toMatchObject({ state: 'partial', done: 1, total: 2, task: 'ontology' })
    expect(sliceOf(original, '/alpha')).toMatchObject({ state: 'succeeded', proposalId: 'P-001' })
    expect(sliceOf(original, '/beta')).toMatchObject({ state: 'failed', attempts: 2 })
    expect(snapshot).not.toContain('SECRET_RETRY_TOKEN')

    const eventsFile = join(s.workspace, 'registry', 'events.jsonl')
    const eventsBefore = readFileSync(eventsFile, 'utf8')

    const retryStub = createRunnerStub({ behaviour: validBehaviour })
    const retryEnv = withRunner(s, retryStub)

    const dry = await runInProcess(
      s,
      ['run', 'retry', '--job', original.id, '--dry-run', '--json'],
      retryEnv,
    )
    expect(dry.code, dry.stderr).toBe(0)
    const dryDocuments = jsonDocuments(dry.stdout)
    expect(dryDocuments).toHaveLength(1)
    expect(dryDocuments[0]).toMatchObject({
      retryOf: original.id,
      task: 'ontology',
      dryRun: true,
      slices: 2,
      cached: 1,
      toRun: 1,
    })
    expect(readFileSync(eventsFile, 'utf8')).toBe(eventsBefore)
    expect(callsOf(retryStub)).toHaveLength(0)
    const store = new JobStore(join(s.workspace, '.atlas', DB_FILE))
    let retried: JobRecord
    try {
      expect(store.list()).toHaveLength(1)
      const run = await runInProcess(
        s,
        ['run', 'retry', '--job', original.id, '--yes', '--json'],
        retryEnv,
      )
      expect(run.code, run.stderr).toBe(0)
      const documents = jsonDocuments(run.stdout)
      expect(documents).toHaveLength(2)
      const payload = documents[1] as {
        outcome: string
        retryOf: string
        jobId: string
        runId: string
        slices: number
        cached: number
        failed: string[]
        proposals: string[]
        sliceResults: Array<{ key: string; state: string; proposalId?: string }>
      }
      expect(payload).toMatchObject({
        outcome: 'succeeded',
        retryOf: original.id,
        slices: 2,
        cached: 1,
        failed: [],
      })
      expect(payload.jobId).toBeDefined()
      expect(payload.runId).not.toBe(original.runId)
      expect(payload.proposals).toContain(`${original.runId}/P-001`)
      expect(payload.proposals).toContain('P-002')

      // Only the failed beta slice invoked the retry runner; alpha stayed cached.
      expect(callsOf(retryStub)).toHaveLength(1)
      expect(callsOf(retryStub)[0]?.stdin).toContain('/beta')
      expect(callsOf(retryStub)[0]?.stdin).not.toContain('/alpha')

      retried = store.get(payload.jobId) ?? ({} as JobRecord)
      expect(JSON.parse(snapshot)).toEqual(store.get(original.id))
      expect(retried).toMatchObject({
        id: payload.jobId,
        name: 'Ontology run',
        type: 'swarm',
        task: 'ontology',
        state: 'succeeded',
        startedBy: 'cli',
        runId: payload.runId,
        parentJobId: original.id,
        done: 2,
        total: 2,
        phase: 'Run succeeded',
        failedSlices: [],
        error: null,
      })
      expect(sliceOf(retried, '/alpha')).toMatchObject({
        state: 'cached',
        phase: 'Cached',
        attempts: 0,
        proposalId: 'P-001',
        originRunId: original.runId,
      })
      expect(sliceOf(retried, '/beta')).toMatchObject({
        state: 'succeeded',
        phase: 'Succeeded',
        attempts: 1,
        proposalId: 'P-002',
        originRunId: null,
      })
      expect(JSON.stringify(retried)).not.toContain('SECRET_RETRY_TOKEN')

      const eventsAfter = readFileSync(eventsFile, 'utf8')
      expect(eventsAfter.startsWith(eventsBefore)).toBe(true)
      expect(eventsAfter).not.toContain('SECRET_RETRY_TOKEN')

      const workspace = loadWorkspace(s.workspace)
      const server = createServerApp({
        workspace,
        version: '0.1.0',
        port: 4371,
        env: s.env,
        status: () => statusReport(workspace, { env: s.env }),
      })
      servers.push(server)
      const cookie = await sessionCookie(server)
      const resultResponse = await call(server, cookie, `/api/jobs/${retried.id}/result`)
      expect(resultResponse.status).toBe(200)
      const resultText = await resultResponse.text()
      expect(resultText).not.toContain('SECRET_RETRY_TOKEN')
      expect(resultText).not.toContain(s.root.replace(/\\/g, '\\\\'))
      const body = JSON.parse(resultText) as {
        schemaVersion: number
        jobId: string
        parentJobId: string
        runId: string
        state: string
        failedSlices: string[]
        slices: JobSlice[]
        proposals: Array<{
          key: string | null
          proposalId: string
          kind: string | null
          available: boolean
          proposal: unknown
        }>
      }
      expect(body).toMatchObject({
        schemaVersion: 1,
        jobId: retried.id,
        parentJobId: original.id,
        runId: retried.runId,
        state: 'succeeded',
        failedSlices: [],
      })
      expect(body.slices).toHaveLength(2)
      expect(body.proposals).toHaveLength(2)
      expect(body.proposals[0]).toMatchObject({
        key: `${original.runId}/P-001`,
        proposalId: 'P-001',
        kind: 'ontology',
        available: true,
      })
      expect(body.proposals[0]?.proposal).toMatchObject({ kind: 'ontology' })
      expect(body.proposals[1]).toMatchObject({
        key: `${retried.runId}/P-002`,
        proposalId: 'P-002',
        kind: 'ontology',
        available: true,
      })
    } finally {
      store.close()
    }
  })

  it('resumes an interrupted job: retries unstarted pending slices and skips cached succeeded ones', async () => {
    const s = seam()
    await prepare(s)
    const seedStub = createRunnerStub({ behaviour: failingBehaviour })
    const seedOriginal = await runPartial(s, seedStub)
    const store = new JobStore(join(s.workspace, '.atlas', DB_FILE))
    try {
      const interrupted = store.createSwarmJob(
        {
          name: 'Ontology run',
          type: 'swarm',
          startedBy: 'cli',
          runner: 'opencode',
          model: 'test-model',
          task: 'ontology',
          runId: 'run-interrupted-origin',
        },
        {
          phase: 'Running slices',
          total: 2,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: [
            {
              ...sliceOf(seedOriginal, '/alpha'),
              state: 'succeeded',
              phase: 'Succeeded',
            },
            {
              ...sliceOf(seedOriginal, '/beta'),
              state: 'pending',
              phase: 'Waiting',
              attempts: 0,
              startedAt: null,
              finishedAt: null,
              durationMs: null,
              errorCode: null,
              reason: null,
              proposalId: null,
              originRunId: null,
            },
          ],
        },
      )
      const changed = store.interruptUnfinished()
      expect(changed.map((job) => job.id)).toEqual([interrupted.id])
      const beforeRetry = store.get(interrupted.id)
      expect(beforeRetry).toMatchObject({
        state: 'failed',
        error: { code: 'interrupted' },
        slices: [
          expect.objectContaining({ state: 'succeeded' }),
          expect.objectContaining({ state: 'pending' }),
        ],
      })
      const retryStub = createRunnerStub({ behaviour: validBehaviour })
      const result = await runInProcess(
        s,
        ['run', 'retry', '--job', interrupted.id, '--yes', '--json'],
        withRunner(s, retryStub),
      )
      expect(result.code, result.stderr).toBe(0)
      const payload = jsonDocuments(result.stdout).at(-1) as { jobId: string; outcome: string }
      expect(payload.outcome).toBe('succeeded')
      expect(payload.jobId).not.toBe(interrupted.id)
      expect(callsOf(retryStub)).toHaveLength(1)
      expect(callsOf(retryStub)[0]?.stdin).toContain('/beta')
      expect(store.get(interrupted.id)).toEqual(beforeRetry)
      const retried = store.get(payload.jobId)
      expect(retried).toMatchObject({
        parentJobId: interrupted.id,
        state: 'succeeded',
        done: 2,
        total: 2,
      })
      expect(sliceOf(retried as JobRecord, '/alpha')).toMatchObject({
        state: 'cached',
        proposalId: 'P-001',
        originRunId: seedOriginal.runId,
      })
      expect(sliceOf(retried as JobRecord, '/beta')).toMatchObject({
        state: 'succeeded',
        attempts: 1,
      })
    } finally {
      store.close()
    }
  })

  it('refuses unknown, active, non-retryable and duplicate-retry jobs with coded errors and writes nothing', async () => {
    const s = seam()
    await prepare(s)
    const original = await runPartial(s, createRunnerStub({ behaviour: failingBehaviour }))
    const retryStub = createRunnerStub({ behaviour: validBehaviour })
    const env = withRunner(s, retryStub)
    const store = new JobStore(join(s.workspace, '.atlas', DB_FILE))
    try {
      const before = store.list().map((job) => JSON.stringify(job))

      const unknown = await runInProcess(
        s,
        ['run', 'retry', '--job', 'no-such-job', '--yes', '--json'],
        env,
      )
      expect(unknown.code).toBe(1)
      expect(errorCode(unknown)).toBe('ATLAS_JOB_NOT_FOUND')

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
          slices: original.slices.map((entry) => ({ ...entry, state: 'pending' })),
        },
      )
      const activeResult = await runInProcess(
        s,
        ['run', 'retry', '--job', active.id, '--yes', '--json'],
        env,
      )
      expect(activeResult.code).toBe(1)
      expect(errorCode(activeResult)).toBe('ATLAS_JOB_RETRY_ACTIVE')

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
          slices: original.slices.map((entry) => ({
            ...entry,
            state: 'succeeded',
            phase: 'Succeeded',
            proposalId: entry.proposalId ?? 'P-001',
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
      const succeededResult = await runInProcess(
        s,
        ['run', 'retry', '--job', succeeded.id, '--yes', '--json'],
        env,
      )
      expect(succeededResult.code).toBe(1)
      expect(errorCode(succeededResult)).toBe('ATLAS_JOB_NOT_RETRYABLE')

      const build = store.create({ name: 'Build graph', type: 'build', startedBy: 'console' })
      store.update(build.id, {
        state: 'failed',
        endedAt: '2026-12-16T00:00:05.000Z',
        error: { code: 'ATLAS_REPO_MISSING', message: 'missing' },
      })
      const buildResult = await runInProcess(
        s,
        ['run', 'retry', '--job', build.id, '--yes', '--json'],
        env,
      )
      expect(buildResult.code).toBe(1)
      expect(errorCode(buildResult)).toBe('ATLAS_JOB_NOT_RETRYABLE')

      const historical = store.create({ name: 'Old swarm run', type: 'swarm', startedBy: 'cli' })
      store.update(historical.id, { state: 'failed' })
      const historicalResult = await runInProcess(
        s,
        ['run', 'retry', '--job', historical.id, '--yes', '--json'],
        env,
      )
      expect(historicalResult.code).toBe(1)
      expect(errorCode(historicalResult)).toBe('ATLAS_JOB_NOT_RETRYABLE')

      const child = store.createSwarmJob(
        {
          name: 'Ontology run',
          type: 'swarm',
          startedBy: 'cli',
          runner: 'opencode',
          task: 'ontology',
          parentJobId: original.id,
        },
        {
          phase: 'Starting 2 slices',
          total: 2,
          startedAt: '2026-12-16T00:00:00.000Z',
          slices: original.slices.map((entry) => ({ ...entry, state: 'pending' })),
        },
      )
      const duplicateResult = await runInProcess(
        s,
        ['run', 'retry', '--job', original.id, '--yes', '--json'],
        env,
      )
      expect(duplicateResult.code).toBe(1)
      expect(errorCode(duplicateResult)).toBe('ATLAS_JOB_RETRY_IN_PROGRESS')
      expect(store.get(child.id)?.state).toBe('running')

      const after = store.list().map((job) => JSON.stringify(job))
      expect(after.slice(before.length)).toEqual(
        after.slice(before.length).filter((text) => !text.includes('SECRET_RETRY_TOKEN')),
      )
      expect(JSON.parse(before.at(-1) ?? '{}')).toEqual(store.get(original.id))
      expect(callsOf(retryStub)).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('refuses a retry when the source or target repository is missing, writing nothing', async () => {
    const s = seam()
    await prepare(s)
    const original = await runPartial(s, createRunnerStub({ behaviour: failingBehaviour }))
    const before = new JobStore(join(s.workspace, '.atlas', DB_FILE))
    let originalBefore: JobRecord | null
    let countBefore: number
    try {
      originalBefore = before.get(original.id)
      countBefore = before.list().length
    } finally {
      before.close()
    }
    const targetPath = s.target
    rmSync(targetPath, { recursive: true, force: true })
    expect(existsSync(targetPath)).toBe(false)
    const retryStub = createRunnerStub({ behaviour: validBehaviour })
    const result = await runInProcess(
      s,
      ['run', 'retry', '--job', original.id, '--yes', '--json'],
      withRunner(s, retryStub),
    )
    expect(result.code).toBe(1)
    expect(errorCode(result)).toBe('ATLAS_REPO_MISSING')
    const after = new JobStore(join(s.workspace, '.atlas', DB_FILE))
    try {
      expect(after.get(original.id)).toEqual(originalBefore)
      expect(after.list()).toHaveLength(countBefore)
    } finally {
      after.close()
    }
    expect(callsOf(retryStub)).toHaveLength(0)
  })

  it('refuses a retry when the recorded runner is missing, naming the runner and writing nothing', async () => {
    const s = seam()
    await prepare(s)
    const original = await runPartial(s, createRunnerStub({ behaviour: failingBehaviour }))
    const store = new JobStore(join(s.workspace, '.atlas', DB_FILE))
    let countBefore: number
    let originalBefore: JobRecord | null
    try {
      countBefore = store.list().length
      originalBefore = store.get(original.id)
      const result = await runInProcess(
        s,
        ['run', 'retry', '--job', original.id, '--yes', '--json'],
        { ...s.env, PATH: '' },
      )
      expect(result.code).toBe(1)
      expect(errorCode(result)).toBe('ATLAS_RUNNER_UNAVAILABLE')
      expect(result.stderr).toContain('opencode')
      expect(store.list()).toHaveLength(countBefore)
      expect(store.get(original.id)).toEqual(originalBefore)
    } finally {
      store.close()
    }
  })

  it('refuses a retry when the graph build or target pinned export is missing', async () => {
    const s = seam()
    await prepare(s)
    const original = await runPartial(s, createRunnerStub({ behaviour: failingBehaviour }))
    const dbPath = join(s.workspace, '.atlas', DB_FILE)
    const store = new JobStore(dbPath)
    try {
      const runs = join(s.workspace, '.atlas', 'repos')
      rmSync(runs, { recursive: true, force: true })
      const retryStub = createRunnerStub({ behaviour: validBehaviour })
      const missingExport = await runInProcess(
        s,
        ['run', 'retry', '--job', original.id, '--yes', '--json'],
        withRunner(s, retryStub),
      )
      expect(missingExport.code).toBe(1)
      expect(errorCode(missingExport)).toBe('ATLAS_NO_BUILD')
      expect(store.get(original.id)?.state).toBe('partial')
      expect(callsOf(retryStub)).toHaveLength(0)
    } finally {
      store.close()
    }
  })
})
