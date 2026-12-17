import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BUNDLE_STDIN_LIMIT_BYTES } from './cli-runner.ts'
import { HermesRunner } from './hermes.ts'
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

describe('the Hermes adapter', () => {
  it('pins its flags and sends the bundle by --query-file -, never on the command line', async () => {
    const stub = createRunnerStub({ names: ['hermes'] })
    const cwd = runFolder()
    const runner = new HermesRunner({ env: stub.env })
    const bundle = { content: '{"slice":"s1","task":"ontology"}', fileName: 'bundle.json' }
    const events = await collect(runner.run(bundle, { cwd }))

    const calls = stub.calls()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.argv).toEqual(['chat', '--query-file', '-', '--format', 'stream-json'])
    expect(calls[0]?.stdin).toBe(bundle.content)
    expect(calls[0]?.argv.join('\n')).not.toContain(bundle.content)
    expect(calls[0]?.cwd).toBe(cwd)
    expect(events.map((event) => event.type)).toEqual(['started', 'result'])
    expect(readdirSync(cwd)).toEqual([])
  })

  it('streams text events, reports usage from the result record, and uses its text', async () => {
    const stub = createRunnerStub({
      names: ['hermes'],
      behaviour: `
const emit = (value) => console.log(JSON.stringify(value))
emit({ type: 'system', subtype: 'init', timestamp: 1, model: 'm1', session_id: 's1' })
emit({ type: 'text', timestamp: 2, text: 'hel' })
emit({ type: 'tool_use', timestamp: 3, name: 'read', input: {} })
emit({ type: 'text', timestamp: 4, text: 'lo' })
emit({ type: 'result', timestamp: 5, session_id: 's1', exit_code: 0, text: 'hello', tokens: { input: 100, output: 20, total: 120, cache_read: 10, cache_write: 2 }, duration_ms: 42 })
`,
    })
    const runner = new HermesRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events).toEqual([
      { type: 'started', runner: 'hermes' },
      { type: 'message', text: 'hel' },
      { type: 'message', text: 'lo' },
      {
        type: 'usage',
        tokens: { input: 100, output: 20, reasoning: 0, cacheRead: 10, cacheWrite: 2, total: 120 },
      },
      {
        type: 'result',
        text: 'hello',
        tokens: { input: 100, output: 20, reasoning: 0, cacheRead: 10, cacheWrite: 2, total: 120 },
      },
    ])
  })

  it('turns a result record that failed into a coded error without echoing its text', async () => {
    const stub = createRunnerStub({
      names: ['hermes'],
      behaviour: `console.log(JSON.stringify({ type: 'result', timestamp: 1, exit_code: 1, error: 'provider exploded SECRET_TOKEN_ABC' }))`,
    })
    const runner = new HermesRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: 'ATLAS_RUNNER_FAILED',
      message: 'Hermes reported an error (exit code 1)',
    })
    expect(JSON.stringify(events)).not.toContain('SECRET_TOKEN_ABC')
    expect(events.some((event) => event.type === 'result')).toBe(false)
  })

  it('turns a line that does not validate into an error event, never dropping it', async () => {
    const stub = createRunnerStub({
      names: ['hermes'],
      behaviour: `console.log(JSON.stringify({ type: 'text', timestamp: 1 }))`,
    })
    const runner = new HermesRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'ATLAS_RUNNER_OUTPUT_INVALID' })
    expect(events.some((event) => event.type === 'result')).toBe(false)
  })

  it('records a garbage line mid-stream as a named warning and still yields the validated result (ticket #178)', async () => {
    const stub = createRunnerStub({
      names: ['hermes'],
      behaviour: `
console.log(JSON.stringify({ type: 'text', text: 'hel' }))
console.log('not json at all')
console.log(JSON.stringify({ type: 'text', text: 'lo' }))
console.log(JSON.stringify({ type: 'result', text: 'hello', exit_code: 0 }))
`,
    })
    const runner = new HermesRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events.filter((event) => event.type === 'warning')).toEqual([
      expect.objectContaining({ name: 'malformed-line' }),
    ])
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'hello' })
    expect(events.some((event) => event.type === 'error')).toBe(false)
  })

  it('sends a bundle above the threshold as a file named by --query-file', async () => {
    const stub = createRunnerStub({ names: ['hermes'] })
    const cwd = runFolder()
    const runner = new HermesRunner({ env: stub.env })
    const large = 'x'.repeat(BUNDLE_STDIN_LIMIT_BYTES + 1)
    await collect(runner.run({ content: large, fileName: 'bundle.json' }, { cwd }))

    const call = stub.calls()[0]
    expect(call?.argv).toEqual(['chat', '--query-file', 'bundle.json', '--format', 'stream-json'])
    expect(call?.argv.join('\n')).not.toContain(large)
    expect(call?.stdin).toBe('')
    expect(readFileSync(join(cwd, 'bundle.json'), 'utf8')).toBe(large)
    expect(readdirSync(cwd)).toEqual(['bundle.json'])
  })

  it('passes the model only when one is configured', async () => {
    const stub = createRunnerStub({ names: ['hermes'] })
    const runner = new HermesRunner({ env: stub.env })
    await collect(
      runner.run(
        { content: 'bundle', fileName: 'bundle.json' },
        { cwd: runFolder(), model: 'openai/gpt-5.5' },
      ),
    )
    expect(stub.calls()[0]?.argv).toEqual([
      'chat',
      '--query-file',
      '-',
      '--format',
      'stream-json',
      '--model',
      'openai/gpt-5.5',
    ])
  })

  it('reports a missing CLI as an error event', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'atlas-empty-'))
    const runner = new HermesRunner({ env: { PATH: emptyDir } })
    expect(await runner.detect()).toBe(false)
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', code: 'ATLAS_RUNNER_MISSING' })
  })

  it('cancel stops a running CLI', async () => {
    const stub = createRunnerStub({
      names: ['hermes'],
      behaviour: `
console.log(JSON.stringify({ type: 'text', timestamp: 1, text: 'working' }))
setTimeout(() => {}, 60000)
`,
    })
    const runner = new HermesRunner({ env: stub.env })
    const events: RunnerEvent[] = []
    for await (const event of runner.run(
      { content: 'bundle', fileName: 'bundle.json' },
      { cwd: runFolder() },
    )) {
      events.push(event)
      if (event.type === 'message') runner.cancel()
    }
    expect(events.map((event) => event.type)).toEqual(['started', 'message'])
    expect(stub.calls()).toHaveLength(1)
  })

  it('ends a CLI that runs too long with a timeout error', async () => {
    const stub = createRunnerStub({ names: ['hermes'], behaviour: 'setTimeout(() => {}, 60000)' })
    const runner = new HermesRunner({ env: stub.env })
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
      names: ['hermes'],
      behaviour: `console.error('provider exploded'); process.exit(2)`,
    })
    const runner = new HermesRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    const last = events.at(-1)
    expect(last?.type).toBe('error')
    if (last?.type === 'error') {
      expect(last.code).toBe('ATLAS_RUNNER_FAILED')
      expect(last.message).toContain('2')
      expect(last.message).not.toContain('provider exploded')
    }
  })
})
