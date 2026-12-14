import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GraphStore } from '../core/graph/store.ts'
import { assignQueuedItem, enqueueItem, loadQueueRecord } from '../core/queue/store.ts'
import { savePortItem } from '../core/registry/items.ts'
import { createRunnerStub } from '../swarm/stub.test-utils.ts'
import { createSeam, runInProcess, type Seam } from './seam.test-utils.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const seams: Seam[] = []

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

async function setupAssigned(seam: Seam): Promise<void> {
  const init = await runInProcess(seam, [
    'init',
    '--source',
    seam.source,
    '--target',
    seam.target,
    '--owner',
    'acme',
  ])
  expect(init.code, init.stderr).toBe(0)
  // Seed the pinned export and graph the port reads source contents from.
  const cacheDir = join(seam.workspace, '.atlas')
  const exportDir = join(cacheDir, 'repos', 'agent-desk', 'seampin123', 'src')
  mkdirSync(exportDir, { recursive: true })
  writeFileSync(join(exportDir, 'app.py'), 'def hello(name):\n    return "pinned seam " + name\n')
  const store = new GraphStore(join(cacheDir, 'graph.db'))
  try {
    const build = store.createBuild({
      builtAt: ISO,
      substrate: 'graphify',
      repos: { 'agent-desk': { commit: 'seampin123', exportedAt: ISO } },
    })
    store.setCurrentBuild(build.id)
    store.writeGraph(
      build.id,
      [
        {
          id: 'agent-desk:File/src/app.py',
          repo: 'agent-desk',
          kind: 'File',
          label: 'app.py',
          file: 'src/app.py',
          props: {},
          provenance: 'parsed',
          extractor: 'test',
        },
      ],
      [],
    )
  } finally {
    store.close()
  }
  const registryDir = join(seam.workspace, 'registry')
  savePortItem(registryDir, {
    schemaVersion: 1,
    id: 'F-001',
    title: 'Port hello',
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/src/app.py'],
    links: [],
    tickets: [],
    criteria: {
      revision: 1,
      entries: [
        {
          id: 'hello-works',
          tier: 'tier2',
          currentBehaviour: 'hello greets by name',
          expectedBehaviour: 'hello greets by name',
          evidence: ['agent-desk:File/src/app.py'],
        },
      ],
      advisorNotes: [],
      approval: { revision: 1, by: 'owner', at: ISO },
    },
  })
  enqueueItem({ registryDir, itemId: 'F-001' })
  assignQueuedItem({
    registryDir,
    itemId: 'F-001',
    agentId: 'agent-1',
    targetPath: seam.target,
    sourcePath: seam.source,
  })
}

function queueAndEvents(seam: Seam): { queue: string; events: string } {
  return {
    queue: readFileSync(join(seam.workspace, 'registry', 'queue.json'), 'utf8'),
    events: readFileSync(join(seam.workspace, 'registry', 'events.jsonl'), 'utf8'),
  }
}

describe('atlas run port (seam)', () => {
  it('dry-run prints the plan and writes nothing', async () => {
    const seam = createSeam()
    seams.push(seam)
    await setupAssigned(seam)
    const stub = createRunnerStub({ names: ['codex'] })
    const env = { ...seam.env, PATH: `${stub.dir}${delimiter}${seam.env.PATH ?? ''}` }
    const before = queueAndEvents(seam)

    const result = await runInProcess(
      seam,
      ['run', 'port', '--item', 'F-001', '--runner', 'codex', '--dry-run'],
      env,
    )

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('dry-run F-001')
    expect(result.stdout).toContain('port/F-001-')
    expect(result.stdout).toContain('port-worktrees')
    expect(result.stdout).toContain('agent-1')
    expect(result.stdout).toContain('seampin123')
    expect(result.stdout).toContain('src/app.py')
    expect(queueAndEvents(seam)).toEqual(before)
    expect(existsSync(join(seam.workspace, '.atlas', 'port-worktrees'))).toBe(false)
  })

  it('ports end to end through a stub codex that writes in the worktree', async () => {
    const seam = createSeam()
    seams.push(seam)
    await setupAssigned(seam)
    const stub = createRunnerStub({
      names: ['codex'],
      behaviour: `
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
writeFileSync(join(process.cwd(), 'src', 'ported-by-stub.ts'), 'export const stubbed = true\\n')
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }))
`,
    })
    const env = { ...seam.env, PATH: `${stub.dir}${delimiter}${seam.env.PATH ?? ''}` }

    const result = await runInProcess(
      seam,
      ['run', 'port', '--item', 'F-001', '--runner', 'codex'],
      env,
    )

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('outcome     succeeded')
    expect(result.stdout).toContain('src/ported-by-stub.ts')
    const worktreesDir = join(seam.workspace, '.atlas', 'port-worktrees')
    expect(existsSync(worktreesDir)).toBe(true)
    // The stub ran in the worktree in worktree mode (workspace-write sandbox).
    const calls = stub.calls()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.cwd).toContain('port-worktrees')
    expect(calls[0]?.argv).toEqual([
      'exec',
      '--json',
      '--sandbox',
      'workspace-write',
      '--skip-git-repo-check',
      '-',
    ])
    // The bundle carries pinned contents, never the live source path.
    expect(calls[0]?.stdin).toContain('pinned seam ')
    expect(calls[0]?.stdin).not.toContain(seam.source)
    expect(calls[0]?.stdin).toContain('Leave your changes UNCOMMITTED')
    expect(existsSync(join(seam.target, 'src', 'ported-by-stub.ts'))).toBe(false)
    const entry = loadQueueRecord(join(seam.workspace, 'registry')).entries.find(
      (candidate) => candidate.itemId === 'F-001',
    )
    expect(entry?.state).toBe('assigned')
  })

  it('refuses a non-holder agent by name, writing nothing', async () => {
    const seam = createSeam()
    seams.push(seam)
    await setupAssigned(seam)
    const stub = createRunnerStub({ names: ['codex'] })
    const env = { ...seam.env, PATH: `${stub.dir}${delimiter}${seam.env.PATH ?? ''}` }
    const before = queueAndEvents(seam)

    const result = await runInProcess(
      seam,
      ['run', 'port', '--item', 'F-001', '--agent', 'someone-else', '--runner', 'codex'],
      env,
    )

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_PORTING_NOT_HOLDER')
    expect(() => stub.calls()).toThrow()
    expect(queueAndEvents(seam)).toEqual(before)
    expect(existsSync(join(seam.workspace, '.atlas', 'port-worktrees'))).toBe(false)
  })

  it('refuses hermes by name before creating a worktree', async () => {
    const seam = createSeam()
    seams.push(seam)
    await setupAssigned(seam)
    const stub = createRunnerStub({ names: ['hermes'] })
    const env = { ...seam.env, PATH: `${stub.dir}${delimiter}${seam.env.PATH ?? ''}` }

    const result = await runInProcess(
      seam,
      ['run', 'port', '--item', 'F-001', '--runner', 'hermes'],
      env,
    )

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_RUNNER_MODE_UNSUPPORTED')
    expect(result.stderr).toContain('no documented tool gating')
    expect(existsSync(join(seam.workspace, '.atlas', 'port-worktrees'))).toBe(false)
    const entry = loadQueueRecord(join(seam.workspace, 'registry')).entries.find(
      (candidate) => candidate.itemId === 'F-001',
    )
    expect(entry?.state).toBe('assigned')
  })

  it('refuses pi by name before creating a worktree', async () => {
    const seam = createSeam()
    seams.push(seam)
    await setupAssigned(seam)
    const stub = createRunnerStub({ names: ['pi'] })
    const env = { ...seam.env, PATH: `${stub.dir}${delimiter}${seam.env.PATH ?? ''}` }

    const result = await runInProcess(
      seam,
      ['run', 'port', '--item', 'F-001', '--runner', 'pi'],
      env,
    )

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('ATLAS_RUNNER_MODE_UNSUPPORTED')
    expect(() => stub.calls()).toThrow()
    expect(existsSync(join(seam.workspace, '.atlas', 'port-worktrees'))).toBe(false)
  })

  it('ports end to end through a stub opencode confined to the worktree (ticket #166)', async () => {
    const seam = createSeam()
    seams.push(seam)
    await setupAssigned(seam)
    const stub = createRunnerStub({
      names: ['opencode'],
      behaviour: `
if (process.argv.includes('--help')) {
  console.log('--standalone  Run with a private server instead of the background service')
} else {
  const { writeFileSync } = require('node:fs')
  const { join } = require('node:path')
  writeFileSync(join(process.cwd(), 'src', 'ported-by-stub.ts'), 'export const stubbed = true\\n')
  console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 'ses_1', part: { id: 'prt_1', type: 'text', text: 'done' } }))
}
`,
    })
    const env = { ...seam.env, PATH: `${stub.dir}${delimiter}${seam.env.PATH ?? ''}` }

    const result = await runInProcess(
      seam,
      ['run', 'port', '--item', 'F-001', '--runner', 'opencode'],
      env,
    )

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('outcome     succeeded')
    expect(result.stdout).toContain('src/ported-by-stub.ts')
    const worktreesDir = join(seam.workspace, '.atlas', 'port-worktrees')
    expect(existsSync(worktreesDir)).toBe(true)
    // The stub ran in the worktree in worktree mode: --standalone plus the
    // validated confinement env (recipe B), never a plain shared-service run.
    const calls = stub.calls()
    const runCalls = calls.filter((call) => call.argv.includes('--format'))
    expect(runCalls).toHaveLength(1)
    expect(runCalls[0]?.argv).toEqual(['run', '--standalone', '--format', 'json'])
    expect(runCalls[0]?.cwd).toContain('port-worktrees')
    const payload = JSON.parse(runCalls[0]?.env.OPENCODE_CONFIG_CONTENT ?? '{}') as {
      permissions: Array<{ action: string; resource: string; effect: string }>
    }
    expect(payload.permissions).toEqual([
      { action: 'external_directory', resource: '*', effect: 'deny' },
      { action: 'shell', resource: '*', effect: 'deny' },
      { action: 'edit', resource: '../**', effect: 'deny' },
    ])
    // The bundle carries pinned contents, never the live source path, and
    // tells the agent its shell is off (opencode capability row).
    expect(runCalls[0]?.stdin).toContain('pinned seam ')
    expect(runCalls[0]?.stdin).not.toContain(seam.source)
    expect(runCalls[0]?.stdin).toContain('Leave your changes UNCOMMITTED')
    expect(existsSync(join(seam.target, 'src', 'ported-by-stub.ts'))).toBe(false)
    const entry = loadQueueRecord(join(seam.workspace, 'registry')).entries.find(
      (candidate) => candidate.itemId === 'F-001',
    )
    expect(entry?.state).toBe('assigned')
  })

  it('rejects a missing item and a bad timeout as usage errors', async () => {
    const seam = createSeam()
    seams.push(seam)
    await setupAssigned(seam)
    const missing = await runInProcess(seam, ['run', 'port'])
    expect(missing.code).toBe(2)
    const badTimeout = await runInProcess(seam, [
      'run',
      'port',
      '--item',
      'F-001',
      '--timeout',
      'soon',
    ])
    expect(badTimeout.code).toBe(2)
  })
})
