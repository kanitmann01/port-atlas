import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BUNDLE_STDIN_LIMIT_BYTES } from './cli-runner.ts'
import { PI_PROMPT_MESSAGE, PiRunner } from './pi.ts'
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

const BASE_ARGV = ['--mode', 'json', '--tools', 'read,grep,find,ls', PI_PROMPT_MESSAGE]

describe('the pi adapter', () => {
  it('pins its flags and sends the bundle on stdin, never on the command line', async () => {
    const stub = createRunnerStub({ names: ['pi'] })
    const cwd = runFolder()
    const runner = new PiRunner({ env: stub.env })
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

  it('sends a bundle above the threshold on stdin too, with no file written', async () => {
    const stub = createRunnerStub({ names: ['pi'] })
    const cwd = runFolder()
    const runner = new PiRunner({ env: stub.env })
    const large = 'x'.repeat(BUNDLE_STDIN_LIMIT_BYTES + 1)
    await collect(runner.run({ content: large, fileName: 'bundle.json' }, { cwd }))

    const call = stub.calls()[0]
    expect(call?.argv).toEqual(BASE_ARGV)
    expect(call?.stdin).toBe(large)
    expect(readdirSync(cwd)).toEqual([])
  })

  it('assembles text deltas, then message_end replaces them with the authoritative text and usage', async () => {
    const stub = createRunnerStub({
      names: ['pi'],
      behaviour: `
const emit = (value) => console.log(JSON.stringify(value))
emit({ type: 'session', version: 3, id: 's1', timestamp: 't', cwd: '.' })
emit({ type: 'agent_start' })
emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'secret' } })
emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'hel' } })
emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'lo' } })
emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text: 'hello' }], stopReason: 'stop', usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 2, totalTokens: 132, cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 } } } })
emit({ type: 'agent_end', messages: [] })
`,
    })
    const runner = new PiRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events).toEqual([
      { type: 'started', runner: 'pi' },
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
          cost: 0.3,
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
          cost: 0.3,
        },
      },
    ])
  })

  it('fails the run with a coded error when message_end stopped in error', async () => {
    const stub = createRunnerStub({
      names: ['pi'],
      behaviour: `
console.log(JSON.stringify({ type: 'message_end', message: { content: [], stopReason: 'error', errorMessage: 'provider exploded SECRET_TOKEN_ABC' } }))
`,
    })
    const runner = new PiRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: 'ATLAS_RUNNER_FAILED',
      message: 'pi reported an error stop reason',
    })
    expect(JSON.stringify(events)).not.toContain('SECRET_TOKEN_ABC')
    expect(events.some((event) => event.type === 'result')).toBe(false)
  })

  it('turns a text delta without its delta into an error event', async () => {
    const stub = createRunnerStub({
      names: ['pi'],
      behaviour: `console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0 } }))`,
    })
    const runner = new PiRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'ATLAS_RUNNER_OUTPUT_INVALID' })
    expect(events.some((event) => event.type === 'result')).toBe(false)
  })

  it('records a garbage line mid-stream as a named warning and still yields the validated result (ticket #178)', async () => {
    const stub = createRunnerStub({
      names: ['pi'],
      behaviour: `
console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hel' } }))
console.log('not json at all')
console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'lo' } }))
console.log(JSON.stringify({ type: 'message_end', message: { content: [{ type: 'text', text: 'hello' }] } }))
`,
    })
    const runner = new PiRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events.filter((event) => event.type === 'warning')).toEqual([
      expect.objectContaining({ name: 'malformed-line' }),
    ])
    expect(events.at(-1)).toMatchObject({ type: 'result', text: 'hello' })
    expect(events.some((event) => event.type === 'error')).toBe(false)
  })

  it('passes the model only when one is configured', async () => {
    const stub = createRunnerStub({ names: ['pi'] })
    const runner = new PiRunner({ env: stub.env })
    await collect(
      runner.run(
        { content: 'bundle', fileName: 'bundle.json' },
        { cwd: runFolder(), model: 'openai/gpt-4o' },
      ),
    )
    expect(stub.calls()[0]?.argv).toEqual([
      '--mode',
      'json',
      '--tools',
      'read,grep,find,ls',
      '--model',
      'openai/gpt-4o',
      PI_PROMPT_MESSAGE,
    ])
  })

  it('reports a missing CLI as an error event', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'atlas-empty-'))
    const runner = new PiRunner({ env: { PATH: emptyDir } })
    expect(await runner.detect()).toBe(false)
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', code: 'ATLAS_RUNNER_MISSING' })
  })

  it('cancel stops a running CLI', async () => {
    const stub = createRunnerStub({
      names: ['pi'],
      behaviour: `
console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'working' } }))
setTimeout(() => {}, 60000)
`,
    })
    const runner = new PiRunner({ env: stub.env })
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
    const stub = createRunnerStub({ names: ['pi'], behaviour: 'setTimeout(() => {}, 60000)' })
    const runner = new PiRunner({ env: stub.env })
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
      names: ['pi'],
      behaviour: `console.error('provider exploded'); process.exit(3)`,
    })
    const runner = new PiRunner({ env: stub.env })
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
