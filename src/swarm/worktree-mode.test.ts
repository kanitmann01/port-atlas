import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ClaudeRunner } from './claude.ts'
import { CodexRunner } from './codex.ts'
import { HermesRunner } from './hermes.ts'
import {
  buildOpenCodeConfigContent,
  buildWorktreeConfinementContent,
  hasStandaloneSupport,
  OPENCODE_WORKTREE_PERMISSIONS,
  OpenCodeRunner,
} from './opencode.ts'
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

// A stub CLI that advertises `--standalone` in its run help, as v2.5.1 does.
const STANDALONE_HELP_BEHAVIOUR = `
if (process.argv.includes('--help')) {
  console.log('--standalone  Run with a private server instead of the background service')
}
`

type PermissionRule = { action: string; resource: string; effect: string }

const CONFINEMENT_RULES: PermissionRule[] = [
  { action: 'external_directory', resource: '*', effect: 'deny' },
  { action: 'shell', resource: '*', effect: 'deny' },
  { action: 'edit', resource: '../**', effect: 'deny' },
]

function permissionsOf(env: NodeJS.ProcessEnv | undefined): PermissionRule[] {
  const parsed = JSON.parse(env?.OPENCODE_CONFIG_CONTENT ?? '{}') as {
    permissions: PermissionRule[]
  }
  return parsed.permissions
}

describe('runner worktree mode (tickets #149 and #166)', () => {
  it('opencode runs worktree mode confined: --standalone plus the validated deny payload, and read-only is unchanged', async () => {
    const stub = createRunnerStub({
      names: ['opencode'],
      behaviour: STANDALONE_HELP_BEHAVIOUR,
    })
    const runner = new OpenCodeRunner({ env: stub.env })
    const cwd = runFolder()
    const events = await collect(runner.run(BUNDLE, { cwd, mode: 'worktree' }))
    expect(events.map((event) => event.type)).toEqual(['started', 'result'])

    const calls = stub.calls()
    const runCalls = calls.filter((call) => call.argv.includes('--format'))
    expect(runCalls).toHaveLength(1)
    expect(runCalls[0]?.argv).toEqual(['run', '--standalone', '--format', 'json'])
    expect(runCalls[0]?.stdin).toBe(BUNDLE.content)
    expect(runCalls[0]?.cwd).toBe(cwd)
    // The confinement env is present and JSON-valid with exactly the deny rules.
    expect(permissionsOf(runCalls[0]?.env)).toEqual(CONFINEMENT_RULES)

    // Read-only mode keeps its #149 posture: no --standalone, retained payload.
    const readOnlyCwd = runFolder()
    await collect(runner.run(BUNDLE, { cwd: readOnlyCwd }))
    const all = stub.calls()
    const readOnlyCalls = all.filter(
      (call) => call.argv.includes('--format') && !call.argv.includes('--standalone'),
    )
    expect(readOnlyCalls).toHaveLength(1)
    expect(readOnlyCalls[0]?.argv).toEqual(['run', '--format', 'json'])
    expect(readOnlyCalls[0]?.cwd).toBe(readOnlyCwd)
    expect(permissionsOf(readOnlyCalls[0]?.env)).toEqual([
      { action: 'edit', resource: '*', effect: 'deny' },
      { action: 'shell', resource: '*', effect: 'deny' },
    ])
  })

  it('opencode refuses worktree mode coded and spawns no run when the CLI lacks --standalone', async () => {
    // The default stub prints no help, so the probe finds no --standalone.
    const stub = createRunnerStub({ names: ['opencode'] })
    const runner = new OpenCodeRunner({ env: stub.env })
    const refused = await collect(runner.run(BUNDLE, { cwd: runFolder(), mode: 'worktree' }))
    expect(refused).toHaveLength(1)
    expect(refused[0]).toMatchObject({ type: 'error', code: 'ATLAS_RUNNER_MODE_UNSUPPORTED' })
    if (refused[0]?.type === 'error') {
      expect(refused[0].message).toContain('--standalone')
    }
    // Nothing was spawned as a run (the help probe may have been recorded).
    expect(stub.calls().filter((call) => call.argv.includes('--format'))).toHaveLength(0)

    // Read-only mode is unaffected by the refusal.
    await collect(runner.run(BUNDLE, { cwd: runFolder() }))
    expect(stub.calls().filter((call) => call.argv.includes('--format'))).toHaveLength(1)
  })

  it('opencode worktree env overrides a parent OPENCODE_CONFIG_CONTENT and leaks no other parent var', async () => {
    const stub = createRunnerStub({
      names: ['opencode'],
      behaviour: STANDALONE_HELP_BEHAVIOUR,
    })
    const runner = new OpenCodeRunner({
      env: {
        ...stub.env,
        ATLAS_SECRET_TOKEN: 'shh',
        OPENCODE_CONFIG_CONTENT: '{"permissions":[]}',
      },
    })
    await collect(runner.run(BUNDLE, { cwd: runFolder(), mode: 'worktree' }))
    const runCall = stub.calls().find((call) => call.argv.includes('--format'))
    expect(runCall?.env.ATLAS_SECRET_TOKEN).toBeUndefined()
    // The parent payload is replaced by the adapter's confinement payload.
    expect(permissionsOf(runCall?.env)).toEqual(CONFINEMENT_RULES)
  })

  it('strips parent OPENCODE_CONFIG and OPENCODE_CONFIG_DIR from worktree spawns only (ticket #175)', async () => {
    const stub = createRunnerStub({
      names: ['opencode'],
      behaviour: STANDALONE_HELP_BEHAVIOUR,
    })
    const runner = new OpenCodeRunner({
      env: {
        ...stub.env,
        OPENCODE_CONFIG: 'C:/user/opencode.json',
        OPENCODE_CONFIG_DIR: 'C:/user/opencode-config',
        OPENCODE_API_KEY: 'key-kept',
      },
    })
    await collect(runner.run(BUNDLE, { cwd: runFolder(), mode: 'worktree' }))
    const calls = stub.calls()
    const runCall = calls.find((call) => call.argv.includes('--format'))
    expect(runCall?.env.OPENCODE_CONFIG).toBeUndefined()
    expect(runCall?.env.OPENCODE_CONFIG_DIR).toBeUndefined()
    // The adapter-set payload stays exact, and other allowlisted vars survive.
    expect(permissionsOf(runCall?.env)).toEqual(CONFINEMENT_RULES)
    expect(runCall?.env.OPENCODE_API_KEY).toBe('key-kept')
    // The --help probe is a worktree-mode spawn too: same strip.
    const probeCall = calls.find((call) => call.argv.includes('--help'))
    expect(probeCall?.env.OPENCODE_CONFIG).toBeUndefined()
    expect(probeCall?.env.OPENCODE_CONFIG_DIR).toBeUndefined()

    // Read-only mode is unchanged: both variables still pass through.
    await collect(runner.run(BUNDLE, { cwd: runFolder() }))
    const readOnlyCall = stub
      .calls()
      .filter((call) => call.argv.includes('--format') && !call.argv.includes('--standalone'))[0]
    expect(readOnlyCall?.env.OPENCODE_CONFIG).toBe('C:/user/opencode.json')
    expect(readOnlyCall?.env.OPENCODE_CONFIG_DIR).toBe('C:/user/opencode-config')
  })

  it('probes --standalone with the allowlisted env only: no parent secret or config reaches the probe spawn', async () => {
    const stub = createRunnerStub({
      names: ['opencode'],
      behaviour: STANDALONE_HELP_BEHAVIOUR,
    })
    const runner = new OpenCodeRunner({
      env: {
        ...stub.env,
        ATLAS_SECRET_TOKEN: 'shh-probe',
        OPENCODE_CONFIG_CONTENT: '{"permissions":[]}',
      },
    })
    await collect(runner.run(BUNDLE, { cwd: runFolder(), mode: 'worktree' }))
    const probeCall = stub.calls().find((call) => call.argv.includes('--help'))
    expect(probeCall?.argv).toEqual(['run', '--help'])
    // The probe runs with swarmEnvironment output: secret and parent config gone.
    expect(probeCall?.env.ATLAS_SECRET_TOKEN).toBeUndefined()
    expect(probeCall?.env.OPENCODE_CONFIG_CONTENT).toBeUndefined()
    // Allowlisted basics survive, so the CLI can still be found and run.
    expect(probeCall?.env.PATH).toContain(stub.dir)
  })

  it('refuses worktree mode coded and spawns nothing when the confinement payload is tampered (effect allow)', async () => {
    const stub = createRunnerStub({
      names: ['opencode'],
      behaviour: STANDALONE_HELP_BEHAVIOUR,
    })
    const tampered: PermissionRule[] = [
      { action: 'external_directory', resource: '*', effect: 'allow' },
      { action: 'shell', resource: '*', effect: 'deny' },
      { action: 'edit', resource: '../**', effect: 'deny' },
    ]
    const runner = new OpenCodeRunner({ env: stub.env, worktreePermissions: tampered })
    const refused = await collect(runner.run(BUNDLE, { cwd: runFolder(), mode: 'worktree' }))
    expect(refused).toHaveLength(1)
    expect(refused[0]).toMatchObject({ type: 'error', code: 'ATLAS_RUNNER_MODE_UNSUPPORTED' })
    if (refused[0]?.type === 'error') {
      expect(refused[0].message).toContain('exactly match the required deny rules')
    }
    // Validation precedes even the help probe: nothing was spawned at all.
    expect(() => stub.calls()).toThrow()
  })

  it('builds the worktree payload only on an exact semantic match with the required deny rules', () => {
    const text = buildWorktreeConfinementContent(OPENCODE_WORKTREE_PERMISSIONS)
    expect(JSON.parse(text) as { permissions: PermissionRule[] }).toEqual({
      permissions: CONFINEMENT_RULES,
    })
    const tampered: PermissionRule[][] = [
      [
        { action: 'external_directory', resource: '*', effect: 'allow' },
        ...CONFINEMENT_RULES.slice(1),
      ],
      [...CONFINEMENT_RULES.slice(0, 2), { action: 'edit', resource: '../*', effect: 'deny' }],
      CONFINEMENT_RULES.slice(0, 2),
      [...CONFINEMENT_RULES, { action: 'read', resource: '*', effect: 'allow' }],
    ]
    for (const rules of tampered) {
      expect(() => buildWorktreeConfinementContent(rules)).toThrowError(
        expect.objectContaining({ code: 'ATLAS_RUNNER_MODE_UNSUPPORTED' }),
      )
    }
  })

  it('builds a JSON-valid confinement payload and refuses a malformed one coded', () => {
    const text = buildOpenCodeConfigContent(OPENCODE_WORKTREE_PERMISSIONS)
    expect(JSON.parse(text) as { permissions: PermissionRule[] }).toEqual({
      permissions: CONFINEMENT_RULES,
    })
    expect(() => buildOpenCodeConfigContent([])).toThrowError(
      expect.objectContaining({ code: 'ATLAS_RUNNER_MODE_UNSUPPORTED' }),
    )
    expect(() =>
      buildOpenCodeConfigContent([{ action: 'shell', resource: '*', effect: '' }]),
    ).toThrowError(expect.objectContaining({ code: 'ATLAS_RUNNER_MODE_UNSUPPORTED' }))
  })

  it('detects --standalone support from help text', () => {
    expect(hasStandaloneSupport('  --standalone  Run with a private server')).toBe(true)
    expect(hasStandaloneSupport('run --format json')).toBe(false)
    expect(hasStandaloneSupport('')).toBe(false)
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
