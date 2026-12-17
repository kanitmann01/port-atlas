import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SWARM_ENV_ALLOWLIST } from './env.ts'
import { BUNDLE_STDIN_LIMIT_BYTES, FILE_TRANSPORT_MESSAGE, OpenCodeRunner } from './opencode.ts'
import type { RunnerEvent } from './runner.ts'
import { createRunnerStub } from './stub.test-utils.ts'

function runFolder(): string {
  return mkdtempSync(join(tmpdir(), 'atlas-run-'))
}

async function collect(events: AsyncIterable<RunnerEvent>): Promise<RunnerEvent[]> {
  const collected: RunnerEvent[] = []
  for await (const event of events) collected.push(event)
  return collected
}

describe('the OpenCode adapter', () => {
  it('pins its flags and sends the bundle on stdin, never on the command line', async () => {
    const stub = createRunnerStub()
    const cwd = runFolder()
    const runner = new OpenCodeRunner({ env: stub.env })
    const bundle = { content: '{"slice":"s1","task":"ontology"}', fileName: 'bundle.json' }
    const events = await collect(runner.run(bundle, { cwd }))

    const calls = stub.calls()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.argv).toEqual(['run', '--format', 'json'])
    expect(calls[0]?.stdin).toBe(bundle.content)
    expect(calls[0]?.argv.join('\n')).not.toContain(bundle.content)
    expect(calls[0]?.cwd).toBe(cwd)
    expect(events.map((event) => event.type)).toEqual(['started', 'result'])
  })

  it('streams text and usage events and validates every line against the event schema', async () => {
    const stub = createRunnerStub({
      behaviour: `
const emit = (value) => console.log(JSON.stringify(value))
emit({ type: 'step_start', timestamp: 1, sessionID: 'ses_1', part: { id: 'prt_1', type: 'step-start' } })
emit({ type: 'text', timestamp: 2, sessionID: 'ses_1', part: { id: 'prt_2', type: 'text', text: 'hello' } })
emit({ type: 'text', timestamp: 3, sessionID: 'ses_1', part: { id: 'prt_2', type: 'text', text: ' world' } })
emit({ type: 'step_finish', timestamp: 4, sessionID: 'ses_1', part: { id: 'prt_3', type: 'step-finish', reason: 'stop', cost: 0.25, tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 2 } } } })
emit({ type: 'step_finish', timestamp: 5, sessionID: 'ses_1', part: { id: 'prt_4', type: 'step-finish', reason: 'stop', tokens: { input: 50, output: 5 } } })
emit({ type: 'tool_use', timestamp: 6, sessionID: 'ses_1', part: { id: 'prt_5', type: 'tool', tool: 'read' } })
`,
    })
    const runner = new OpenCodeRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events).toEqual([
      { type: 'started', runner: 'opencode' },
      { type: 'message', text: 'hello' },
      { type: 'message', text: ' world' },
      {
        type: 'usage',
        tokens: {
          input: 100,
          output: 20,
          reasoning: 5,
          cacheRead: 10,
          cacheWrite: 2,
          total: 125,
          cost: 0.25,
        },
      },
      {
        type: 'usage',
        tokens: {
          input: 50,
          output: 5,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
          total: 55,
        },
      },
      {
        type: 'result',
        text: 'hello world',
        tokens: {
          input: 150,
          output: 25,
          reasoning: 5,
          cacheRead: 10,
          cacheWrite: 2,
          total: 180,
          cost: 0.25,
        },
      },
    ])
  })

  it('records malformed lines as named warnings and continues on validated events (ticket #178)', async () => {
    const stub = createRunnerStub({
      behaviour: `
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 'ses_1', part: { id: 'prt_1' } }))
console.log('not json at all')
console.log(JSON.stringify({ type: 'text', timestamp: 2, sessionID: 'ses_1', part: { id: 'prt_2', type: 'text', text: 'after' } }))
`,
    })
    const runner = new OpenCodeRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events[0]?.type).toBe('started')
    const warnings = events.filter((event) => event.type === 'warning')
    expect(warnings).toHaveLength(2)
    expect(warnings[0]).toMatchObject({ name: 'malformed-text' })
    expect(warnings[1]).toMatchObject({ name: 'malformed-line' })
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'after' })
    expect(events.some((event) => event.type === 'error')).toBe(false)
  })

  it('refuses a garbage-only stream coded, with no validated result to trust (ticket #178)', async () => {
    const stub = createRunnerStub({
      behaviour: `
console.log('not json at all')
console.log('still not json')
`,
    })
    const runner = new OpenCodeRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events.filter((event) => event.type === 'warning')).toHaveLength(2)
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: 'ATLAS_RUNNER_OUTPUT_INVALID',
    })
    expect(events.some((event) => event.type === 'result')).toBe(false)
  })

  it('sends a bundle above the threshold as a file in the run folder, never on the command line', async () => {
    const stub = createRunnerStub()
    const cwd = runFolder()
    const runner = new OpenCodeRunner({ env: stub.env })
    const large = 'x'.repeat(BUNDLE_STDIN_LIMIT_BYTES + 1)
    await collect(runner.run({ content: large, fileName: 'bundle.json' }, { cwd }))

    const call = stub.calls()[0]
    expect(call?.argv).toEqual(['run', '--format', 'json', '--file', 'bundle.json'])
    expect(call?.argv.join('\n')).not.toContain(large)
    expect(readFileSync(join(cwd, 'bundle.json'), 'utf8')).toBe(large)
    // The run folder holds the bundle and nothing else.
    expect(readdirSync(cwd)).toEqual(['bundle.json'])
    expect(call?.stdin).toBe(FILE_TRANSPORT_MESSAGE)

    // Below the threshold nothing is written: the bundle travels on stdin alone.
    const smallCwd = runFolder()
    await collect(runner.run({ content: 'small', fileName: 'bundle.json' }, { cwd: smallCwd }))
    expect(readdirSync(smallCwd)).toEqual([])
    expect(stub.calls()[1]?.argv).toEqual(['run', '--format', 'json'])
    expect(stub.calls()[1]?.stdin).toBe('small')

    // Exactly the limit still goes on stdin; one byte more goes to the file.
    const exact = 'x'.repeat(BUNDLE_STDIN_LIMIT_BYTES)
    const exactCwd = runFolder()
    await collect(runner.run({ content: exact, fileName: 'bundle.json' }, { cwd: exactCwd }))
    expect(stub.calls()[2]?.argv).toEqual(['run', '--format', 'json'])
    expect(stub.calls()[2]?.stdin.length).toBe(BUNDLE_STDIN_LIMIT_BYTES)
    expect(readdirSync(exactCwd)).toEqual([])
  })

  it('runs in the run folder with an allowlisted environment and no repository or workspace path', async () => {
    const stub = createRunnerStub()
    const workspace = mkdtempSync(join(tmpdir(), 'atlas-ws-'))
    const source = join(workspace, 'agent-desk')
    const target = join(workspace, 'nexuus-bot')
    mkdirSync(source)
    mkdirSync(target)
    const cwd = join(workspace, '.atlas', 'runs', 'run-1')
    const runner = new OpenCodeRunner({
      env: { ...stub.env, ATLAS_SECRET_TOKEN: 'shh', SOURCE_REPO: source },
    })
    await collect(runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd }))

    const call = stub.calls()[0]
    expect(call?.cwd).toBe(cwd)
    expect(readdirSync(cwd)).toEqual([])

    // The stub is a shim, and a shim's shell adds variables of its own to the
    // child's environment: cmd.exe on Windows, /bin/sh on POSIX (which sets
    // PWD). They are the shell's, never the runner's, so they are excluded.
    const shellInjected =
      process.platform === 'win32'
        ? ['PROMPT', 'HOMEDRIVE', 'HOMEPATH', 'USERDOMAIN', 'LOGONSERVER', 'USERNAME']
        : ['PWD']
    const runnerPassed = new Set(
      [...SWARM_ENV_ALLOWLIST, 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_CONFIG_PROJECT_DISABLE'].map(
        (name) => name.toLowerCase(),
      ),
    )
    const inherited = Object.keys(call?.env ?? {}).filter(
      (name) =>
        !runnerPassed.has(name.toLowerCase()) &&
        !shellInjected.some((injected) => injected.toLowerCase() === name.toLowerCase()),
    )
    expect(inherited).toEqual([])
    // The two variables only the parent had are gone, so nothing leaked through.
    expect(call?.env.ATLAS_SECRET_TOKEN).toBeUndefined()
    expect(call?.env.SOURCE_REPO).toBeUndefined()
    // Only the environment the runner passed is checked for paths: the shim's
    // shell may set PWD (POSIX) to the run folder, which sits under the workspace.
    const passed = Object.fromEntries(
      Object.entries(call?.env ?? {}).filter(([name]) => runnerPassed.has(name.toLowerCase())),
    )
    const seen = JSON.stringify({ argv: call?.argv, env: passed })
    for (const path of [workspace, source, target]) expect(seen).not.toContain(path)
    expect(seen).not.toContain('shh')

    // Tools are disabled through the CLI's own permission config.
    const config = JSON.parse(call?.env.OPENCODE_CONFIG_CONTENT ?? '{}') as {
      permissions: Array<{ action: string; effect: string }>
    }
    expect(config.permissions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'edit', effect: 'deny' }),
        expect.objectContaining({ action: 'shell', effect: 'deny' }),
      ]),
    )
  })

  it('cancel stops a running CLI', async () => {
    const stub = createRunnerStub({
      behaviour: `
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: 'working' } }))
setTimeout(() => {}, 60000)
`,
    })
    const runner = new OpenCodeRunner({ env: stub.env })
    const events: RunnerEvent[] = []
    for await (const event of runner.run(
      { content: 'bundle', fileName: 'bundle.json' },
      { cwd: runFolder() },
    )) {
      events.push(event)
      // Cancel once the CLI has started and produced output: it is running.
      if (event.type === 'message') runner.cancel()
    }
    expect(events.map((event) => event.type)).toEqual(['started', 'message'])
    expect(stub.calls()).toHaveLength(1)
  })

  it('ends a CLI that runs too long with a timeout error', async () => {
    const stub = createRunnerStub({ behaviour: 'setTimeout(() => {}, 60000)' })
    const runner = new OpenCodeRunner({ env: stub.env })
    const events = await collect(
      runner.run(
        { content: 'bundle', fileName: 'bundle.json' },
        { cwd: runFolder(), timeoutMs: 1000 },
      ),
    )
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'ATLAS_RUNNER_TIMEOUT' })
  })

  it('reports a non-zero exit as a coded error without echoing CLI output', async () => {
    const stub = createRunnerStub({
      behaviour: `console.error('provider exploded'); process.exit(3)`,
    })
    const runner = new OpenCodeRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    const last = events.at(-1)
    expect(last?.type).toBe('error')
    if (last?.type === 'error') {
      expect(last.code).toBe('ATLAS_RUNNER_FAILED')
      expect(last.message).toContain('3')
      expect(last.message).not.toContain('provider exploded')
    }
  })

  it('runs a shim whose path has a space and an exclamation mark literally', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'atlas stub with space !bang! '))
    const stub = createRunnerStub({ dir })
    const runner = new OpenCodeRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events.at(-1)?.type).toBe('result')
    expect(stub.calls()).toHaveLength(1)
  })

  it.runIf(process.platform === 'win32')(
    'refuses a cmd tool path with a percent sign before anything runs',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'atlas-stub-%PATH%-'))
      const stub = createRunnerStub({ dir })
      const runner = new OpenCodeRunner({ env: stub.env })
      const events = await collect(
        runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
      )
      expect(events.at(-1)).toMatchObject({ type: 'error', code: 'ATLAS_TOOL_ARGUMENT' })
      expect(existsSync(join(dir, 'calls.jsonl'))).toBe(false)
    },
  )

  it('passes the model only when one is configured', async () => {
    const stub = createRunnerStub()
    const runner = new OpenCodeRunner({ env: stub.env })
    await collect(
      runner.run(
        { content: 'bundle', fileName: 'bundle.json' },
        { cwd: runFolder(), model: 'provider/model' },
      ),
    )
    expect(stub.calls()[0]?.argv).toEqual(['run', '--format', 'json', '--model', 'provider/model'])
  })

  it('reports a missing CLI as an error event', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'atlas-empty-'))
    const runner = new OpenCodeRunner({ env: { PATH: emptyDir } })
    expect(await runner.detect()).toBe(false)
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', code: 'ATLAS_RUNNER_MISSING' })
  })

  it('turns an error event from the CLI into a coded error without echoing its message', async () => {
    const stub = createRunnerStub({
      behaviour: `console.log(JSON.stringify({ type: 'error', timestamp: 1, sessionID: 's', error: { message: 'provider exploded SECRET_TOKEN_ABC' } }))`,
    })
    const runner = new OpenCodeRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: 'ATLAS_RUNNER_FAILED',
      message: 'OpenCode reported an error',
    })
    expect(JSON.stringify(events)).not.toContain('SECRET_TOKEN_ABC')
    expect(events.some((event) => event.type === 'result')).toBe(false)
  })
})
