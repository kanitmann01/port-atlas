import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EventLog } from '../core/events/log.ts'
import { SliceCache } from './cache.ts'
import { MAX_STREAM_WARNINGS, WARNINGS_TRUNCATED_NAME } from './cli-runner.ts'
import { OpenCodeRunner } from './opencode.ts'
import type { PlannedSlice } from './planning.ts'
import { MAX_CONCURRENCY, type RunProgress, startRun, workerCount } from './run.ts'
import type { Runner, RunnerEvent } from './runner.ts'
import { createRunnerStub } from './stub.test-utils.ts'

const SLICE: PlannedSlice = testSlice({
  key: 'ontology:agent-desk:Area/(root)',
  title: '(root)',
  nodeIds: ['agent-desk:File/app.py'],
  files: [{ path: 'app.py', text: 'class App:\n    pass\n' }],
})

/** A planned slice with an empty report: these tests never read the planning report. */
function testSlice(fields: Omit<PlannedSlice, 'report' | 'aliases'>): PlannedSlice {
  return {
    ...fields,
    report: {
      filesIncluded: 0,
      filesCut: 0,
      charsIncluded: 0,
      charsCut: 0,
      charsWindowCut: 0,
      missingPaths: [],
      pastEndCitations: [],
      truncated: false,
    },
    aliases: [],
  }
}

function workspaceDir(): string {
  return mkdtempSync(join(tmpdir(), 'atlas-run-'))
}

/** A stub answer: invalid on the first call, valid on the second. */
const RETRY_BEHAVIOUR = `
const calls = fs.readFileSync(logPath, 'utf8').trim().split('\\n').length
const answer = calls === 1
  ? JSON.stringify({ types: 'broken' })
  : JSON.stringify({ types: [{ name: 'Screen', definition: 'A product surface' }], relations: [], rationale: 'one window' })
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: answer } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`

/** A stub answer that validates on the first call. */
const VALID_BEHAVIOUR = `
const answer = JSON.stringify({ types: [{ name: 'Screen', definition: 'A product surface' }], relations: [] })
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: answer } }))
`

describe('a swarm run', () => {
  it('clamps the workers to the concurrency cap whatever the caller passes', () => {
    expect(workerCount(2, 10)).toBe(2)
    expect(workerCount(100, 50)).toBe(MAX_CONCURRENCY)
    expect(workerCount(4, 2)).toBe(2)
    expect(workerCount(0, 5)).toBe(1)
    expect(workerCount(2, 0)).toBe(1)
  })

  it('retries a slice whose answer fails the schema exactly once, then records the proposal', async () => {
    const dir = workspaceDir()
    const cacheDir = join(dir, '.atlas')
    const cache = new SliceCache(join(cacheDir, 'graph.db'))
    const eventLog = new EventLog(join(dir, 'registry', 'events.jsonl'))
    const stub = createRunnerStub({ behaviour: RETRY_BEHAVIOUR })

    const handle = startRun({
      runId: 'run-1',
      task: 'ontology',
      slices: [SLICE],
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-1'),
      cacheDir,
      cache,
      eventLog,
    })
    const result = await handle.result

    expect(result.outcome).toBe('succeeded')
    expect(result.slices[0]?.state).toBe('succeeded')
    expect(result.slices[0]?.proposalId).toBe('P-001')
    expect(stub.calls()).toHaveLength(2)
    expect(readdirSync(join(cacheDir, 'proposals', 'ontology', 'run-1'))).toEqual(['P-001.json'])
    const written = JSON.parse(
      readFileSync(join(cacheDir, 'proposals', 'ontology', 'run-1', 'P-001.json'), 'utf8'),
    ) as { types: Array<{ name: string }> }
    expect(written.types[0]?.name).toBe('Screen')
    expect(cache.findByDigest('ontology', result.slices[0]?.digest ?? '')).not.toBe(null)
    expect(eventLog.read().map((event) => event.kind)).toEqual([
      'run.started',
      'swarm.call',
      'swarm.call',
      'run.finished',
    ])
    cache.close()
  })

  it('sends a bundle with the run id, slice key, task, vocabulary, schema and relative excerpts', async () => {
    const dir = workspaceDir()
    const cacheDir = join(dir, '.atlas')
    const cache = new SliceCache(join(cacheDir, 'graph.db'))
    const eventLog = new EventLog(join(dir, 'registry', 'events.jsonl'))
    const stub = createRunnerStub({ behaviour: VALID_BEHAVIOUR })
    await startRun({
      runId: 'run-1',
      task: 'ontology',
      slices: [SLICE],
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-1'),
      cacheDir,
      cache,
      eventLog,
    }).result

    const stdin = stub.calls()[0]?.stdin ?? ''
    const bundle = JSON.parse(stdin) as {
      runId: string
      slice: string
      task: string
      instruction: string
      vocabulary: { kinds: string[]; relations: string[] }
      content: Array<{ path: string; text: string }>
      outputSchema: { properties?: Record<string, unknown> }
    }
    expect(bundle.runId).toBe('run-1')
    expect(bundle.slice).toBe(SLICE.key)
    expect(bundle.task).toBe('ontology')
    expect(bundle.instruction).toContain('ontology')
    expect(bundle.vocabulary.kinds).toContain('Screen')
    expect(bundle.vocabulary.relations).toContain('renders')
    expect(bundle.content).toEqual([{ path: 'app.py', text: 'class App:\n    pass\n' }])
    expect(bundle.outputSchema.properties).toHaveProperty('types')
    expect(bundle.outputSchema.properties).toHaveProperty('relations')
    expect(Object.keys(bundle)).toEqual([...Object.keys(bundle)].sort())
    // The bundle names no repository or workspace path.
    expect(stdin).not.toContain(dir)
    cache.close()
  })

  it('skips a slice whose input digest already succeeded, with no CLI call', async () => {
    const dir = workspaceDir()
    const cacheDir = join(dir, '.atlas')
    const cache = new SliceCache(join(cacheDir, 'graph.db'))
    const eventLog = new EventLog(join(dir, 'registry', 'events.jsonl'))
    const stub = createRunnerStub({
      behaviour: `
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: JSON.stringify({ types: [{ name: 'Screen', definition: 'A surface' }], relations: [] }) } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`,
    })
    const start = (): ReturnType<typeof startRun> =>
      startRun({
        runId: 'run-1',
        task: 'ontology',
        slices: [SLICE],
        createRunner: () => new OpenCodeRunner({ env: stub.env }),
        runnerName: 'opencode',
        concurrency: 1,
        runFolder: join(cacheDir, 'runs', 'run-1'),
        cacheDir,
        cache,
        eventLog,
      })

    const first = await start().result
    expect(first.slices[0]?.state).toBe('succeeded')
    expect(first.tokensUsed).toBe(15)
    const callsAfterFirst = stub.calls().length

    const second = await start().result
    expect(second.slices[0]?.state).toBe('cached')
    expect(second.outcome).toBe('succeeded')
    expect(second.tokensUsed).toBe(0)
    // A cached hit names the origin proposal it serves (ticket #183): the
    // bare id plus the run that wrote it, its full proposal identity.
    expect(second.slices[0]?.proposalId).toBe('P-001')
    expect(second.slices[0]?.originRunId).toBe('run-1')
    expect(stub.calls()).toHaveLength(callsAfterFirst)
    cache.close()
  })

  it('attempts a busted digest fresh, then caches again with its origin proposal (ticket #183)', async () => {
    const dir = workspaceDir()
    const cacheDir = join(dir, '.atlas')
    const cache = new SliceCache(join(cacheDir, 'graph.db'))
    const eventLog = new EventLog(join(dir, 'registry', 'events.jsonl'))
    const stub = createRunnerStub({
      behaviour: `
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: JSON.stringify({ types: [{ name: 'Screen', definition: 'A surface' }], relations: [] }) } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`,
    })
    const start = (
      runId: string,
      cacheBustDigests?: ReadonlySet<string>,
    ): ReturnType<typeof startRun> =>
      startRun({
        runId,
        task: 'ontology',
        slices: [SLICE],
        createRunner: () => new OpenCodeRunner({ env: stub.env }),
        runnerName: 'opencode',
        concurrency: 1,
        runFolder: join(cacheDir, 'runs', runId),
        cacheDir,
        cache,
        eventLog,
        ...(cacheBustDigests === undefined ? {} : { cacheBustDigests }),
      })

    const first = await start('run-1').result
    expect(first.slices[0]?.state).toBe('succeeded')
    const digest = first.slices[0]?.digest ?? ''
    expect(stub.calls()).toHaveLength(1)

    const second = await start('run-2', new Set([digest])).result
    expect(second.slices[0]?.state).toBe('succeeded')
    expect(second.slices[0]?.attempts).toBe(1)
    expect(second.tokensUsed).toBe(15)
    expect(stub.calls()).toHaveLength(2)

    const third = await start('run-3').result
    expect(third.slices[0]?.state).toBe('cached')
    expect(third.slices[0]?.proposalId).toBe('P-001')
    // Served during run-3, written by run-2: the origin run travels with it.
    expect(third.slices[0]?.originRunId).toBe('run-2')
    expect(third.tokensUsed).toBe(0)
    expect(stub.calls()).toHaveLength(2)
    cache.close()
  })

  it('holds the concurrency cap: never more CLIs at once than allowed', async () => {
    const dir = workspaceDir()
    const cacheDir = join(dir, '.atlas')
    const cache = new SliceCache(join(cacheDir, 'graph.db'))
    const eventLog = new EventLog(join(dir, 'registry', 'events.jsonl'))
    const stub = createRunnerStub({
      behaviour: `
fs.appendFileSync(logPath + '.times', JSON.stringify({ at: Date.now(), phase: 'start' }) + '\\n')
setTimeout(() => {
  fs.appendFileSync(logPath + '.times', JSON.stringify({ at: Date.now(), phase: 'end' }) + '\\n')
  console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: JSON.stringify({ types: [{ name: 'Screen', definition: 'A surface' }], relations: [] }) } }))
}, 150)
`,
    })
    const slices = [1, 2, 3, 4].map((n) =>
      testSlice({
        key: `ontology:agent-desk:Area/area-${n}`,
        title: `area-${n}`,
        nodeIds: [`agent-desk:File/area-${n}.py`],
        files: [{ path: `area-${n}.py`, text: `# area ${n}\n` }],
      }),
    )
    const result = await startRun({
      runId: 'run-1',
      task: 'ontology',
      slices,
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 2,
      runFolder: join(cacheDir, 'runs', 'run-1'),
      cacheDir,
      cache,
      eventLog,
    }).result
    expect(result.outcome).toBe('succeeded')
    expect(stub.calls()).toHaveLength(4)

    const times = readFileSync(`${join(stub.dir, 'calls.jsonl')}.times`, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { at: number; phase: 'start' | 'end' })
    let active = 0
    let peak = 0
    for (const event of times.sort((a, b) => a.at - b.at || (a.phase === 'end' ? -1 : 1))) {
      active += event.phase === 'start' ? 1 : -1
      peak = Math.max(peak, active)
    }
    expect(peak).toBe(2)
    cache.close()
  })

  it('cancel starts no new slice, signals the running CLI and keeps completed slices', async () => {
    const dir = workspaceDir()
    const cacheDir = join(dir, '.atlas')
    const cache = new SliceCache(join(cacheDir, 'graph.db'))
    const eventLog = new EventLog(join(dir, 'registry', 'events.jsonl'))
    const stub = createRunnerStub({
      behaviour: `
const calls = fs.readFileSync(logPath, 'utf8').trim().split('\\n').length
if (calls === 1) {
  console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: JSON.stringify({ types: [{ name: 'Screen', definition: 'A surface' }], relations: [] }) } }))
} else {
  fs.writeFileSync(logPath + '.marker', 'running')
  console.log(JSON.stringify({ type: 'text', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'text', text: 'working' } }))
  setTimeout(() => {}, 60000)
}
`,
    })
    const slices = [1, 2, 3].map((n) =>
      testSlice({
        key: `ontology:agent-desk:Area/area-${n}`,
        title: `area-${n}`,
        nodeIds: [`agent-desk:File/area-${n}.py`],
        files: [{ path: `area-${n}.py`, text: `# area ${n}\n` }],
      }),
    )
    const handle = startRun({
      runId: 'run-1',
      task: 'ontology',
      slices,
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-1'),
      cacheDir,
      cache,
      eventLog,
    })
    const marker = join(stub.dir, 'calls.jsonl.marker')
    for (let i = 0; i < 500 && !existsSync(marker); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(existsSync(marker)).toBe(true)
    handle.cancel()
    const result = await handle.result

    expect(result.outcome).toBe('cancelled')
    expect(result.slices[0]?.state).toBe('succeeded')
    expect(result.slices[0]?.proposalId).toBe('P-001')
    expect(result.slices[1]?.state).toBe('failed')
    expect(result.slices[1]?.reason).toBe('cancelled')
    expect(result.slices[2]?.state).toBe('queued')
    expect(stub.calls()).toHaveLength(2)
    expect(eventLog.read().map((event) => event.kind)).toEqual([
      'run.started',
      'swarm.call',
      'swarm.call',
      'run.finished',
    ])
    cache.close()
  })

  it('ends partial when a slice fails twice, listing it, with progress capped until done', async () => {
    const dir = workspaceDir()
    const cacheDir = join(dir, '.atlas')
    const cache = new SliceCache(join(cacheDir, 'graph.db'))
    const eventLog = new EventLog(join(dir, 'registry', 'events.jsonl'))
    const stub = createRunnerStub({
      behaviour: `
const calls = fs.readFileSync(logPath, 'utf8').trim().split('\\n').length
const answer = calls === 1
  ? JSON.stringify({ types: [{ name: 'Screen', definition: 'A surface' }], relations: [] })
  : JSON.stringify({ types: 'broken' })
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: answer } }))
`,
    })
    const slices = [1, 2].map((n) =>
      testSlice({
        key: `ontology:agent-desk:Area/area-${n}`,
        title: `area-${n}`,
        nodeIds: [`agent-desk:File/area-${n}.py`],
        files: [{ path: `area-${n}.py`, text: `# area ${n}\n` }],
      }),
    )
    const snapshots: RunProgress[] = []
    const result = await startRun({
      runId: 'run-1',
      task: 'ontology',
      slices,
      createRunner: () => new OpenCodeRunner({ env: stub.env }),
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-1'),
      cacheDir,
      cache,
      eventLog,
      onProgress: (progress) => snapshots.push(progress),
    }).result

    expect(result.outcome).toBe('partial')
    expect(result.failed).toEqual(['ontology:agent-desk:Area/area-2'])
    expect(result.slices[1]?.state).toBe('failed')
    expect(result.slices[1]?.reason).toContain('proposal schema')
    expect(result.slices[1]?.attempts).toBe(2)
    expect(stub.calls()).toHaveLength(3)
    expect(readdirSync(join(cacheDir, 'proposals', 'ontology', 'run-1'))).toEqual(['P-001.json'])

    const running = snapshots.filter((progress) => progress.phase === 'running')
    expect(Math.max(...running.map((progress) => progress.percent))).toBeLessThanOrEqual(95)
    expect(snapshots.at(-1)?.percent).toBe(100)
    expect(snapshots.at(-1)?.phase).toBe('done')
    cache.close()
  })

  it('bounds slice warnings from a flooding custom runner with the shared cap (issue #186)', async () => {
    const dir = workspaceDir()
    const cacheDir = join(dir, '.atlas')
    const cache = new SliceCache(join(cacheDir, 'graph.db'))
    const eventLog = new EventLog(join(dir, 'registry', 'events.jsonl'))
    const runner: Runner = {
      name: 'opencode',
      detect: async () => true,
      cancel: () => {},
      async *run(): AsyncIterable<RunnerEvent> {
        for (let index = 0; index < MAX_STREAM_WARNINGS + 25; index += 1) {
          yield {
            type: 'warning',
            name: 'malformed-line',
            message: `a line of output is not JSON: garbage ${index}`,
          }
        }
        yield {
          type: 'result',
          text: JSON.stringify({
            types: [{ name: 'Screen', definition: 'A product surface' }],
            relations: [],
          }),
        }
      },
    }
    const result = await startRun({
      runId: 'run-1',
      task: 'ontology',
      slices: [SLICE],
      createRunner: () => runner,
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-1'),
      cacheDir,
      cache,
      eventLog,
    }).result

    expect(result.outcome).toBe('succeeded')
    const warnings = result.slices[0]?.warnings ?? []
    expect(warnings).toHaveLength(MAX_STREAM_WARNINGS + 1)
    expect(
      warnings.slice(0, MAX_STREAM_WARNINGS).every((entry) => entry.startsWith('malformed-line: ')),
    ).toBe(true)
    expect(warnings.at(-1)).toContain(`${WARNINGS_TRUNCATED_NAME}:`)
    cache.close()
  })

  it('caps merged slice warnings across a retry at one named limit and truncation note (issue #186)', async () => {
    const dir = workspaceDir()
    const cacheDir = join(dir, '.atlas')
    const cache = new SliceCache(join(cacheDir, 'graph.db'))
    const eventLog = new EventLog(join(dir, 'registry', 'events.jsonl'))
    let attempts = 0
    const runner: Runner = {
      name: 'opencode',
      detect: async () => true,
      cancel: () => {},
      async *run(): AsyncIterable<RunnerEvent> {
        attempts += 1
        for (let index = 0; index < MAX_STREAM_WARNINGS + 10; index += 1) {
          yield {
            type: 'warning',
            name: 'malformed-line',
            message: `a line of output is not JSON: garbage ${index}`,
          }
        }
        yield {
          type: 'result',
          text:
            attempts === 1
              ? JSON.stringify({ types: 'broken' })
              : JSON.stringify({
                  types: [{ name: 'Screen', definition: 'A product surface' }],
                  relations: [],
                }),
        }
      },
    }
    const result = await startRun({
      runId: 'run-1',
      task: 'ontology',
      slices: [SLICE],
      createRunner: () => runner,
      runnerName: 'opencode',
      concurrency: 1,
      runFolder: join(cacheDir, 'runs', 'run-1'),
      cacheDir,
      cache,
      eventLog,
    }).result

    expect(result.outcome).toBe('succeeded')
    expect(result.slices[0]?.attempts).toBe(2)
    const warnings = result.slices[0]?.warnings ?? []
    expect(warnings).toHaveLength(MAX_STREAM_WARNINGS + 1)
    expect(
      warnings.filter((entry) => entry.startsWith(`${WARNINGS_TRUNCATED_NAME}:`)),
    ).toHaveLength(1)
    cache.close()
  })
})
