import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ClaudeRunner } from './claude.ts'
import { BUNDLE_STDIN_LIMIT_BYTES, FILE_TRANSPORT_MESSAGE } from './cli-runner.ts'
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

const BASE_ARGV = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'plan']

describe('the Claude Code adapter', () => {
  it('pins its flags and sends the bundle on stdin, never on the command line', async () => {
    const stub = createRunnerStub({ names: ['claude'] })
    const cwd = runFolder()
    const runner = new ClaudeRunner({ env: stub.env })
    const bundle = { content: '{"slice":"s1","task":"ontology"}', fileName: 'bundle.json' }
    const events = await collect(runner.run(bundle, { cwd }))

    const calls = stub.calls()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.argv).toEqual(BASE_ARGV)
    expect(calls[0]?.stdin).toBe(bundle.content)
    expect(calls[0]?.argv.join('\n')).not.toContain(bundle.content)
    expect(calls[0]?.cwd).toBe(cwd)
    expect(events.map((event) => event.type)).toEqual(['started', 'result'])
    expect(readdirSync(cwd)).toEqual([])
  })

  it('streams assistant text blocks and reports usage and cost from the result record', async () => {
    const stub = createRunnerStub({
      names: ['claude'],
      behaviour: `
const emit = (value) => console.log(JSON.stringify(value))
emit({ type: 'system', subtype: 'init', session_id: 's1' })
emit({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text: 'hel' }] } })
emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'lo' }] } })
emit({ type: 'result', subtype: 'success', is_error: false, result: 'hello', total_cost_usd: 0.25, usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 10, cache_creation_input_tokens: 2 } })
`,
    })
    const runner = new ClaudeRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events).toEqual([
      { type: 'started', runner: 'claude' },
      { type: 'message', text: 'hel' },
      { type: 'message', text: 'lo' },
      {
        type: 'usage',
        tokens: {
          input: 100,
          output: 20,
          reasoning: 0,
          cacheRead: 10,
          cacheWrite: 2,
          total: 120,
          cost: 0.25,
        },
      },
      {
        type: 'result',
        text: 'hello',
        tokens: {
          input: 100,
          output: 20,
          reasoning: 0,
          cacheRead: 10,
          cacheWrite: 2,
          total: 120,
          cost: 0.25,
        },
      },
    ])
  })

  it('turns an error result into a coded error without echoing its text', async () => {
    const stub = createRunnerStub({
      names: ['claude'],
      behaviour: `console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'provider exploded SECRET_TOKEN_ABC' }))`,
    })
    const runner = new ClaudeRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: 'ATLAS_RUNNER_FAILED',
      message: 'Claude Code reported an error result',
    })
    expect(JSON.stringify(events)).not.toContain('SECRET_TOKEN_ABC')
    expect(events.some((event) => event.type === 'result')).toBe(false)
  })

  it('turns an assistant line without a message into an error event', async () => {
    const stub = createRunnerStub({
      names: ['claude'],
      behaviour: `console.log(JSON.stringify({ type: 'assistant', timestamp: 1 }))`,
    })
    const runner = new ClaudeRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'ATLAS_RUNNER_OUTPUT_INVALID' })
    expect(events.some((event) => event.type === 'result')).toBe(false)
  })

  it('records a garbage line mid-stream as a named warning and still yields the validated result (ticket #178)', async () => {
    const stub = createRunnerStub({
      names: ['claude'],
      behaviour: `
console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hel' }] } }))
console.log('not json at all')
console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'lo' }] } }))
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'hello' }))
`,
    })
    const runner = new ClaudeRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events.filter((event) => event.type === 'warning')).toEqual([
      expect.objectContaining({ name: 'malformed-line' }),
    ])
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'hello' })
    expect(events.some((event) => event.type === 'error')).toBe(false)
  })

  it('sends a bundle above the threshold as a file in the run folder, named on stdin', async () => {
    const stub = createRunnerStub({ names: ['claude'] })
    const cwd = runFolder()
    const runner = new ClaudeRunner({ env: stub.env })
    const large = 'x'.repeat(BUNDLE_STDIN_LIMIT_BYTES + 1)
    await collect(runner.run({ content: large, fileName: 'bundle.json' }, { cwd }))

    const call = stub.calls()[0]
    expect(call?.argv).toEqual(BASE_ARGV)
    expect(call?.argv.join('\n')).not.toContain(large)
    expect(call?.stdin).toContain(FILE_TRANSPORT_MESSAGE)
    expect(call?.stdin).toContain('bundle.json')
    expect(call?.stdin).not.toContain(large)
    expect(readFileSync(join(cwd, 'bundle.json'), 'utf8')).toBe(large)
    expect(readdirSync(cwd)).toEqual(['bundle.json'])
  })

  it('passes the model only when one is configured', async () => {
    const stub = createRunnerStub({ names: ['claude'] })
    const runner = new ClaudeRunner({ env: stub.env })
    await collect(
      runner.run(
        { content: 'bundle', fileName: 'bundle.json' },
        { cwd: runFolder(), model: 'claude-sonnet-4-6' },
      ),
    )
    expect(stub.calls()[0]?.argv).toEqual([...BASE_ARGV, '--model', 'claude-sonnet-4-6'])
  })

  it('reports a missing CLI as an error event', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'atlas-empty-'))
    const runner = new ClaudeRunner({ env: { PATH: emptyDir } })
    expect(await runner.detect()).toBe(false)
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', code: 'ATLAS_RUNNER_MISSING' })
  })

  it('cancel stops a running CLI', async () => {
    const stub = createRunnerStub({
      names: ['claude'],
      behaviour: `
console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } }))
setTimeout(() => {}, 60000)
`,
    })
    const runner = new ClaudeRunner({ env: stub.env })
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
    const stub = createRunnerStub({ names: ['claude'], behaviour: 'setTimeout(() => {}, 60000)' })
    const runner = new ClaudeRunner({ env: stub.env })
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
      names: ['claude'],
      behaviour: `console.error('provider exploded'); process.exit(3)`,
    })
    const runner = new ClaudeRunner({ env: stub.env })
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
})
