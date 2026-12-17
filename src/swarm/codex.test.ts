import { mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BUNDLE_STDIN_LIMIT_BYTES } from './cli-runner.ts'
import { CodexRunner } from './codex.ts'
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

const BASE_ARGV = ['exec', '--json', '--sandbox', 'read-only', '--skip-git-repo-check', '-']

describe('the Codex adapter', () => {
  it('pins its flags and sends the bundle on stdin behind the - sentinel, never as an argument', async () => {
    const stub = createRunnerStub({ names: ['codex'] })
    const cwd = runFolder()
    const runner = new CodexRunner({ env: stub.env })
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
    const stub = createRunnerStub({ names: ['codex'] })
    const cwd = runFolder()
    const runner = new CodexRunner({ env: stub.env })
    const large = 'x'.repeat(BUNDLE_STDIN_LIMIT_BYTES + 1)
    await collect(runner.run({ content: large, fileName: 'bundle.json' }, { cwd }))

    const call = stub.calls()[0]
    expect(call?.argv).toEqual(BASE_ARGV)
    expect(call?.stdin).toBe(large)
    expect(readdirSync(cwd)).toEqual([])
  })

  it('streams completed agent messages and reports turn usage', async () => {
    const stub = createRunnerStub({
      names: ['codex'],
      behaviour: `
const emit = (value) => console.log(JSON.stringify(value))
emit({ type: 'thread.started', thread_id: 't1' })
emit({ type: 'turn.started' })
emit({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'hel' } })
emit({ type: 'item.completed', item: { id: 'i2', type: 'command_execution', command: 'ls', aggregated_output: '' } })
emit({ type: 'item.completed', item: { id: 'i3', type: 'agent_message', text: 'lo' } })
emit({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 10, output_tokens: 20, reasoning_output_tokens: 5 } })
`,
    })
    const runner = new CodexRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events).toEqual([
      { type: 'started', runner: 'codex' },
      { type: 'message', text: 'hel' },
      { type: 'message', text: 'lo' },
      {
        type: 'usage',
        tokens: { input: 100, output: 20, reasoning: 5, cacheRead: 10, cacheWrite: 0, total: 125 },
      },
      {
        type: 'result',
        text: 'hello',
        tokens: { input: 100, output: 20, reasoning: 5, cacheRead: 10, cacheWrite: 0, total: 125 },
      },
    ])
  })

  it('turns a failed turn into a coded error without echoing its message', async () => {
    const stub = createRunnerStub({
      names: ['codex'],
      behaviour: `console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'provider exploded SECRET_TOKEN_ABC' } }))`,
    })
    const runner = new CodexRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      code: 'ATLAS_RUNNER_FAILED',
      message: 'Codex reported an error',
    })
    expect(JSON.stringify(events)).not.toContain('SECRET_TOKEN_ABC')
    expect(events.some((event) => event.type === 'result')).toBe(false)
  })

  it('turns an agent message without text into an error event', async () => {
    const stub = createRunnerStub({
      names: ['codex'],
      behaviour: `console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message' } }))`,
    })
    const runner = new CodexRunner({ env: stub.env })
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'ATLAS_RUNNER_OUTPUT_INVALID' })
    expect(events.some((event) => event.type === 'result')).toBe(false)
  })

  it('records a garbage line mid-stream as a named warning and still yields the validated result (ticket #178)', async () => {
    const stub = createRunnerStub({
      names: ['codex'],
      behaviour: `
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'hel' } }))
console.log('not json at all')
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: 'lo' } }))
`,
    })
    const runner = new CodexRunner({ env: stub.env })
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
    const stub = createRunnerStub({ names: ['codex'] })
    const runner = new CodexRunner({ env: stub.env })
    await collect(
      runner.run(
        { content: 'bundle', fileName: 'bundle.json' },
        { cwd: runFolder(), model: 'gpt-5-codex' },
      ),
    )
    expect(stub.calls()[0]?.argv).toEqual([
      'exec',
      '--json',
      '--sandbox',
      'read-only',
      '--skip-git-repo-check',
      '--model',
      'gpt-5-codex',
      '-',
    ])
  })

  it('reports a missing CLI as an error event', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'atlas-empty-'))
    const runner = new CodexRunner({ env: { PATH: emptyDir } })
    expect(await runner.detect()).toBe(false)
    const events = await collect(
      runner.run({ content: 'bundle', fileName: 'bundle.json' }, { cwd: runFolder() }),
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', code: 'ATLAS_RUNNER_MISSING' })
  })

  it('cancel stops a running CLI', async () => {
    const stub = createRunnerStub({
      names: ['codex'],
      behaviour: `
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'working' } }))
setTimeout(() => {}, 60000)
`,
    })
    const runner = new CodexRunner({ env: stub.env })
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
    const stub = createRunnerStub({ names: ['codex'], behaviour: 'setTimeout(() => {}, 60000)' })
    const runner = new CodexRunner({ env: stub.env })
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
      names: ['codex'],
      behaviour: `console.error('provider exploded'); process.exit(3)`,
    })
    const runner = new CodexRunner({ env: stub.env })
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
