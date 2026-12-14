import { existsSync, readFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
    const stub = createRunnerStub({ names: ['opencode'] })
    const env = { ...seam.env, PATH: `${stub.dir}${delimiter}${seam.env.PATH ?? ''}` }
    const before = queueAndEvents(seam)

    const result = await runInProcess(
      seam,
      ['run', 'port', '--item', 'F-001', '--runner', 'opencode', '--dry-run'],
      env,
    )

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('dry-run F-001')
    expect(result.stdout).toContain('port/F-001-')
    expect(result.stdout).toContain('port-worktrees')
    expect(result.stdout).toContain('agent-1')
    expect(queueAndEvents(seam)).toEqual(before)
    expect(existsSync(join(seam.workspace, '.atlas', 'port-worktrees'))).toBe(false)
  })

  it('ports end to end through a stub opencode that writes and commits in the worktree', async () => {
    const seam = createSeam()
    seams.push(seam)
    await setupAssigned(seam)
    const stub = createRunnerStub({
      names: ['opencode'],
      behaviour: `
const { execFileSync } = require('node:child_process')
const { writeFileSync } = require('node:fs')
const { join } = require('node:path')
writeFileSync(join(process.cwd(), 'src', 'ported-by-stub.ts'), 'export const stubbed = true\\n')
const env = { ...process.env, GIT_AUTHOR_NAME: 'Stub', GIT_AUTHOR_EMAIL: 'stub@example.com', GIT_COMMITTER_NAME: 'Stub', GIT_COMMITTER_EMAIL: 'stub@example.com' }
execFileSync('git', ['add', '-A'], { cwd: process.cwd(), env })
execFileSync('git', ['commit', '-q', '-m', 'feat(ask): port hello'], { cwd: process.cwd(), env })
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: 'done' } }))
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
    // The stub ran in the worktree in worktree mode (opencode env pins the scope).
    const calls = stub.calls()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.cwd).toContain('port-worktrees')
    expect(calls[0]?.argv).toEqual(['run', '--format', 'json'])
    const config = JSON.parse(calls[0]?.env.OPENCODE_CONFIG_CONTENT ?? '{}') as {
      permissions: Array<{ action: string; effect: string }>
    }
    expect(config.permissions).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: 'edit', effect: 'allow' })]),
    )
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
    const stub = createRunnerStub({ names: ['opencode'] })
    const env = { ...seam.env, PATH: `${stub.dir}${delimiter}${seam.env.PATH ?? ''}` }
    const before = queueAndEvents(seam)

    const result = await runInProcess(
      seam,
      ['run', 'port', '--item', 'F-001', '--agent', 'someone-else', '--runner', 'opencode'],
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
