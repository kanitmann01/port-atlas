import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ClaudeRunner } from './claude.ts'
import { CodexRunner } from './codex.ts'
import { HermesRunner } from './hermes.ts'
import { OpenCodeRunner } from './opencode.ts'
import { PiRunner } from './pi.ts'
import type { Runner, RunnerEvent } from './runner.ts'
import { createRunnerStub } from './stub.test-utils.ts'

function runFolder(): string {
  return mkdtempSync(join(tmpdir(), 'atlas-run-'))
}

async function collect(events: AsyncIterable<RunnerEvent>): Promise<RunnerEvent[]> {
  const collected: RunnerEvent[] = []
  for await (const event of events) collected.push(event)
  return collected
}

const BUNDLE = { content: '{"jobSheet":"port this"}', fileName: 'bundle.json' }

describe('runner worktree mode (ticket #149)', () => {
  it('opencode worktree mode is edit-only: edit scoped to the cwd after a catch-all deny, shell and external_directory denied', async () => {
    const stub = createRunnerStub({ names: ['opencode'] })
    const runner = new OpenCodeRunner({ env: stub.env })
    const cwd = runFolder()
    await collect(runner.run(BUNDLE, { cwd }))
    const worktreeCwd = runFolder()
    await collect(runner.run(BUNDLE, { cwd: worktreeCwd, mode: 'worktree' }))

    const calls = stub.calls()
    expect(calls).toHaveLength(2)
    // Transport is unchanged: same argv, bundle on stdin, never an argument.
    expect(calls[0]?.argv).toEqual(['run', '--format', 'json'])
    expect(calls[1]?.argv).toEqual(['run', '--format', 'json'])
    expect(calls[1]?.stdin).toBe(BUNDLE.content)
    expect(calls[1]?.argv.join('\n')).not.toContain(BUNDLE.content)
    expect(calls[1]?.cwd).toBe(worktreeCwd)

    const denied = JSON.parse(calls[0]?.env.OPENCODE_CONFIG_CONTENT ?? '{}') as {
      permissions: Array<{ action: string; resource: string; effect: string }>
    }
    expect(denied.permissions).toEqual([
      { action: 'edit', resource: '*', effect: 'deny' },
      { action: 'shell', resource: '*', effect: 'deny' },
    ])
    const allowed = JSON.parse(calls[1]?.env.OPENCODE_CONFIG_CONTENT ?? '{}') as {
      permissions: Array<{ action: string; resource: string; effect: string }>
    }
    const scopedEdit = `${worktreeCwd.replace(/\\/g, '/')}/**`
    // Exact ordered rules: documented last-match-wins, so the deny catch-all
    // precedes the scoped allow; no shell allow anywhere.
    expect(allowed.permissions).toEqual([
      { action: 'edit', resource: '*', effect: 'deny' },
      { action: 'edit', resource: scopedEdit, effect: 'allow' },
      { action: 'shell', resource: '*', effect: 'deny' },
      { action: 'external_directory', resource: '*', effect: 'deny' },
    ])
    expect(calls[1]?.env.OPENCODE_CONFIG_PROJECT_DISABLE).toBe('1')
  })

  it('pi refuses worktree mode before spawning, and still runs read-only', async () => {
    const stub = createRunnerStub({ names: ['pi'] })
    const runner: Runner = new PiRunner({ env: stub.env })
    const refused = await collect(runner.run(BUNDLE, { cwd: runFolder(), mode: 'worktree' }))
    expect(refused).toHaveLength(1)
    expect(refused[0]).toMatchObject({ type: 'error', code: 'ATLAS_RUNNER_MODE_UNSUPPORTED' })
    if (refused[0]?.type === 'error') {
      expect(refused[0].message).toContain('does not confine')
    }
    expect(() => stub.calls()).toThrow()

    await collect(runner.run(BUNDLE, { cwd: runFolder() }))
    const calls = stub.calls()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.argv).toContain('read,grep,find,ls')
    expect(calls[0]?.stdin).toBe(BUNDLE.content)
  })

  it('claude uses acceptEdits in worktree mode and plan by default', async () => {
    const stub = createRunnerStub({ names: ['claude'] })
    const runner = new ClaudeRunner({ env: stub.env })
    await collect(runner.run(BUNDLE, { cwd: runFolder() }))
    await collect(runner.run(BUNDLE, { cwd: runFolder(), mode: 'worktree' }))

    const calls = stub.calls()
    expect(calls[0]?.argv).toContain('plan')
    expect(calls[1]?.argv).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'acceptEdits',
    ])
    expect(calls[1]?.stdin).toBe(BUNDLE.content)
    expect(calls[1]?.argv.join('\n')).not.toContain(BUNDLE.content)
  })

  it('codex uses workspace-write in worktree mode and read-only by default', async () => {
    const stub = createRunnerStub({ names: ['codex'] })
    const runner = new CodexRunner({ env: stub.env })
    await collect(runner.run(BUNDLE, { cwd: runFolder() }))
    await collect(runner.run(BUNDLE, { cwd: runFolder(), mode: 'worktree' }))

    const calls = stub.calls()
    expect(calls[0]?.argv).toEqual([
      'exec',
      '--json',
      '--sandbox',
      'read-only',
      '--skip-git-repo-check',
      '-',
    ])
    expect(calls[1]?.argv).toEqual([
      'exec',
      '--json',
      '--sandbox',
      'workspace-write',
      '--skip-git-repo-check',
      '-',
    ])
    expect(calls[1]?.stdin).toBe(BUNDLE.content)
    expect(calls[1]?.argv.join('\n')).not.toContain(BUNDLE.content)
  })

  it('hermes refuses worktree mode before spawning, and still runs read-only', async () => {
    const stub = createRunnerStub({ names: ['hermes'] })
    const runner = new HermesRunner({ env: stub.env })
    const refused = await collect(runner.run(BUNDLE, { cwd: runFolder(), mode: 'worktree' }))
    expect(refused).toHaveLength(1)
    expect(refused[0]).toMatchObject({
      type: 'error',
      code: 'ATLAS_RUNNER_MODE_UNSUPPORTED',
    })
    if (refused[0]?.type === 'error') {
      expect(refused[0].message).toContain('no documented tool gating')
    }
    // Nothing was spawned for the refused run.
    expect(() => stub.calls()).toThrow()

    const events = await collect(runner.run(BUNDLE, { cwd: runFolder() }))
    expect(events.map((event) => event.type)).toEqual(['started', 'result'])
    expect(stub.calls()).toHaveLength(1)
    expect(stub.calls()[0]?.argv).toEqual(['chat', '--query-file', '-', '--format', 'stream-json'])
  })
})
