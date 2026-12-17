import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GraphStore } from '../core/graph/store.ts'
import { addIdentity, setWorkspaceClassification } from '../core/identity/store.ts'
import {
  assignQueuedItem,
  enqueueItem,
  loadQueueRecord,
  releaseQueuedItem,
} from '../core/queue/store.ts'
import { savePortItem } from '../core/registry/items.ts'
import { createRunnerStub } from '../swarm/stub.test-utils.ts'
import { createSeam, git, parseJson, runInProcess, type Seam } from './seam.test-utils.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const seams: Seam[] = []

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

/** Export files whose contents the port reads through the build; never a live checkout. */
const PINNED_SEAM_FILES: Record<string, string> = {
  'src/app.py': 'def hello(name):\n    return "pinned seam " + name\n',
  'src/other.py': 'def other():\n    return "pinned other"\n',
}

interface SeamItemSpec {
  id: string
  file: string
  agentId: string
  concurrencyLimit?: number
}

const DEFAULT_ITEMS: readonly SeamItemSpec[] = [
  { id: 'F-001', file: 'src/app.py', agentId: 'agent-1' },
]

async function setupAssigned(
  seam: Seam,
  options: { items?: readonly SeamItemSpec[]; json?: boolean } = {},
): Promise<{ ownerCredential?: string }> {
  const init = await runInProcess(seam, [
    'init',
    '--source',
    seam.source,
    '--target',
    seam.target,
    '--owner',
    'acme',
    ...(options.json === true ? ['--json'] : []),
  ])
  expect(init.code, init.stderr).toBe(0)
  const items = options.items ?? DEFAULT_ITEMS
  // Seed the pinned export and graph the port reads source contents from.
  const cacheDir = join(seam.workspace, '.atlas')
  const exportRoot = join(cacheDir, 'repos', 'agent-desk', 'seampin123')
  for (const item of items) {
    const exportPath = join(exportRoot, item.file)
    mkdirSync(dirname(exportPath), { recursive: true })
    writeFileSync(exportPath, PINNED_SEAM_FILES[item.file] ?? `value for ${item.file}\n`)
  }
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
      items.map((item) => ({
        id: `agent-desk:File/${item.file}`,
        repo: 'agent-desk',
        kind: 'File',
        label: item.file.split('/').at(-1) ?? item.file,
        file: item.file,
        props: {},
        provenance: 'parsed',
        extractor: 'test',
      })),
      [],
    )
  } finally {
    store.close()
  }
  const registryDir = join(seam.workspace, 'registry')
  for (const item of items) {
    const pointer = `agent-desk:File/${item.file}`
    savePortItem(registryDir, {
      schemaVersion: 1,
      id: item.id,
      title: `Port ${item.id}`,
      area: 'Ask',
      parity: 'none',
      sourceNodeIds: [pointer],
      links: [],
      tickets: [],
      criteria: {
        revision: 1,
        entries: [
          {
            id: `${item.id.toLowerCase()}-works`,
            tier: 'tier2',
            currentBehaviour: `${item.id} behaves as in the source`,
            expectedBehaviour: `${item.id} behaves as in the source`,
            evidence: [pointer],
          },
        ],
        advisorNotes: [],
        approval: { revision: 1, by: 'owner', at: ISO },
      },
    })
    enqueueItem({ registryDir, itemId: item.id })
    assignQueuedItem({
      registryDir,
      itemId: item.id,
      agentId: item.agentId,
      targetPath: seam.target,
      sourcePath: seam.source,
      ...(item.concurrencyLimit === undefined ? {} : { concurrencyLimit: item.concurrencyLimit }),
    })
  }
  if (options.json === true) {
    const parsed = parseJson<{ ownerCredential?: string }>(init)
    return {
      ...(parsed.ownerCredential === undefined ? {} : { ownerCredential: parsed.ownerCredential }),
    }
  }
  return {}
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

  it('refuses an over-limit launch naming the limit, preserves state, and admits after release/reassign (ticket #206)', async () => {
    const seam = createSeam()
    seams.push(seam)
    await setupAssigned(seam, {
      items: [
        { id: 'F-001', file: 'src/app.py', agentId: 'agent-1', concurrencyLimit: 2 },
        { id: 'F-002', file: 'src/other.py', agentId: 'agent-2', concurrencyLimit: 2 },
      ],
    })
    const queueFile = join(seam.workspace, 'registry', 'queue.json')
    const record = JSON.parse(readFileSync(queueFile, 'utf8')) as {
      entries: Array<{ itemId: string; assignment?: { concurrencyLimit?: number } }>
    }
    for (const entry of record.entries) {
      if (entry.assignment !== undefined) entry.assignment.concurrencyLimit = 1
    }
    writeFileSync(queueFile, `${JSON.stringify(record, null, 2)}\n`)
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
    const before = queueAndEvents(seam)
    const targetHead = git(seam.target, 'rev-parse', 'HEAD')
    const sourceHead = git(seam.source, 'rev-parse', 'HEAD')
    const sourceBefore = readFileSync(join(seam.source, 'src', 'app.py'), 'utf8')

    const refused = await runInProcess(
      seam,
      ['run', 'port', '--item', 'F-001', '--runner', 'codex'],
      env,
    )
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('ATLAS_QUEUE_LIMIT_REACHED')
    expect(refused.stderr).toContain('limit 1')
    expect(refused.stderr).toContain('F-001 to agent-1')
    expect(refused.stderr).toContain('F-002 to agent-2')
    expect(refused.stderr).toContain('why:')
    expect(refused.stderr).toContain('fix:')
    expect(refused.stderr).toContain('preserved:')
    expect(() => stub.calls()).toThrow()
    expect(queueAndEvents(seam)).toEqual(before)
    expect(existsSync(join(seam.workspace, '.atlas', 'port-worktrees'))).toBe(false)
    expect(existsSync(join(seam.workspace, '.atlas', 'runs'))).toBe(false)

    // The JSON refusal carries the same anatomy.
    const jsonRefused = await runInProcess(
      seam,
      ['run', 'port', '--item', 'F-001', '--runner', 'codex', '--json'],
      env,
    )
    expect(jsonRefused.code).toBe(1)
    const payload = JSON.parse(jsonRefused.stderr) as {
      error: { code: string; message: string; why: string; fix: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_QUEUE_LIMIT_REACHED')
    expect(payload.error.message).toContain('limit 1')
    expect(payload.error.why).toContain('at most 1')
    expect(payload.error.fix).toContain('/api/queue/<itemId>/release')
    expect(payload.error.preserved).toContain('no worktree was created')
    expect(() => stub.calls()).toThrow()
    expect(queueAndEvents(seam)).toEqual(before)

    // Release one held assignment: the remaining one now launches normally.
    const registryDir = join(seam.workspace, 'registry')
    releaseQueuedItem({ registryDir, itemId: 'F-002', by: 'owner' })
    const first = await runInProcess(
      seam,
      ['run', 'port', '--item', 'F-001', '--runner', 'codex'],
      env,
    )
    expect(first.code, first.stderr).toBe(0)
    expect(first.stdout).toContain('outcome     succeeded')
    expect(existsSync(join(seam.target, 'src', 'ported-by-stub.ts'))).toBe(false)

    // Release the finished holder, reassign the waiting item, and launch it.
    releaseQueuedItem({ registryDir, itemId: 'F-001', by: 'owner' })
    assignQueuedItem({
      registryDir,
      itemId: 'F-002',
      agentId: 'agent-2',
      targetPath: seam.target,
      sourcePath: seam.source,
    })
    const second = await runInProcess(
      seam,
      ['run', 'port', '--item', 'F-002', '--runner', 'codex'],
      env,
    )
    expect(second.code, second.stderr).toBe(0)
    expect(second.stdout).toContain('outcome     succeeded')

    const calls = stub.calls()
    expect(calls).toHaveLength(2)
    expect(calls[0]?.cwd).toContain('port-worktrees')
    expect(calls[1]?.cwd).toContain('port-worktrees')
    expect(calls[0]?.cwd).not.toBe(calls[1]?.cwd)
    const worktrees = readdirSync(join(seam.workspace, '.atlas', 'port-worktrees')).filter(
      (name) => name !== '.locks',
    )
    expect(worktrees).toHaveLength(2)
    expect(worktrees.some((name) => name.startsWith('F-001-'))).toBe(true)
    expect(worktrees.some((name) => name.startsWith('F-002-'))).toBe(true)
    // Source stays byte-identical and the target main checkout stays clean.
    expect(git(seam.target, 'rev-parse', 'HEAD')).toBe(targetHead)
    expect(git(seam.source, 'rev-parse', 'HEAD')).toBe(sourceHead)
    expect(git(seam.target, 'status', '--porcelain')).toBe('')
    expect(git(seam.source, 'status', '--porcelain')).toBe('')
    expect(readFileSync(join(seam.source, 'src', 'app.py'), 'utf8')).toBe(sourceBefore)
    const events = readFileSync(join(registryDir, 'events.jsonl'), 'utf8')
    expect(events.match(/porting\.started/g)).toHaveLength(2)
  })

  it('admits concurrent launches at a raised limit in separate worktrees, leaving source and target main untouched', async () => {
    const seam = createSeam()
    seams.push(seam)
    await setupAssigned(seam, {
      items: [
        { id: 'F-001', file: 'src/app.py', agentId: 'agent-1', concurrencyLimit: 2 },
        { id: 'F-002', file: 'src/other.py', agentId: 'agent-2', concurrencyLimit: 2 },
      ],
    })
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
    const targetHead = git(seam.target, 'rev-parse', 'HEAD')
    const sourceHead = git(seam.source, 'rev-parse', 'HEAD')
    const sourceBefore = readFileSync(join(seam.source, 'src', 'app.py'), 'utf8')

    const [first, second] = await Promise.all([
      runInProcess(seam, ['run', 'port', '--item', 'F-001', '--runner', 'codex'], env),
      runInProcess(seam, ['run', 'port', '--item', 'F-002', '--runner', 'codex'], env),
    ])
    expect(first.code, first.stderr).toBe(0)
    expect(second.code, second.stderr).toBe(0)
    expect(first.stdout).toContain('outcome     succeeded')
    expect(second.stdout).toContain('outcome     succeeded')
    const calls = stub.calls()
    expect(calls).toHaveLength(2)
    const cwds = calls.map((call) => call.cwd)
    expect(cwds[0]).toContain('port-worktrees')
    expect(cwds[1]).toContain('port-worktrees')
    expect(new Set(cwds).size).toBe(2)
    for (const cwd of cwds) {
      expect(existsSync(join(cwd, 'src', 'ported-by-stub.ts'))).toBe(true)
    }
    const worktrees = readdirSync(join(seam.workspace, '.atlas', 'port-worktrees')).filter(
      (name) => name !== '.locks',
    )
    expect(worktrees).toHaveLength(2)
    expect(git(seam.target, 'rev-parse', 'HEAD')).toBe(targetHead)
    expect(git(seam.source, 'rev-parse', 'HEAD')).toBe(sourceHead)
    expect(git(seam.target, 'status', '--porcelain')).toBe('')
    expect(git(seam.source, 'status', '--porcelain')).toBe('')
    expect(readFileSync(join(seam.source, 'src', 'app.py'), 'utf8')).toBe(sourceBefore)
    expect(existsSync(join(seam.target, 'src', 'ported-by-stub.ts'))).toBe(false)
    const entries = loadQueueRecord(join(seam.workspace, 'registry')).entries
    expect(entries.map((entry) => [entry.itemId, entry.state])).toEqual([
      ['F-001', 'assigned'],
      ['F-002', 'assigned'],
    ])
  })

  it('requires the configured holder credential and refuses a wrong one, creating nothing (D4)', async () => {
    const seam = createSeam()
    seams.push(seam)
    const { ownerCredential } = await setupAssigned(seam, {
      json: true,
      items: [{ id: 'F-001', file: 'src/app.py', agentId: 'agent-cred' }],
    })
    expect(ownerCredential).toBeTruthy()
    const registryDir = join(seam.workspace, 'registry')
    const { credential } = addIdentity({
      registryDir,
      credential: ownerCredential as string,
      id: 'agent-cred',
      kind: 'agent',
    })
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
    const before = queueAndEvents(seam)

    const missing = await runInProcess(
      seam,
      ['run', 'port', '--item', 'F-001', '--runner', 'codex'],
      env,
    )
    expect(missing.code).toBe(1)
    expect(missing.stderr).toContain('ATLAS_IDENTITY_CREDENTIAL_REQUIRED')
    expect(() => stub.calls()).toThrow()
    expect(queueAndEvents(seam)).toEqual(before)
    expect(existsSync(join(seam.workspace, '.atlas', 'port-worktrees'))).toBe(false)
    expect(existsSync(join(seam.workspace, '.atlas', 'runs'))).toBe(false)

    const wrong = await runInProcess(
      seam,
      [
        'run',
        'port',
        '--item',
        'F-001',
        '--runner',
        'codex',
        '--identity-credential',
        'not-the-credential',
      ],
      env,
    )
    expect(wrong.code).toBe(1)
    expect(wrong.stderr).toContain('ATLAS_IDENTITY_CREDENTIAL_INVALID')
    expect(() => stub.calls()).toThrow()
    expect(queueAndEvents(seam)).toEqual(before)
    expect(existsSync(join(seam.workspace, '.atlas', 'port-worktrees'))).toBe(false)

    const accepted = await runInProcess(
      seam,
      ['run', 'port', '--item', 'F-001', '--runner', 'codex', '--identity-credential', credential],
      env,
    )
    expect(accepted.code, accepted.stderr).toBe(0)
    expect(accepted.stdout).toContain('outcome     succeeded')
    expect(stub.calls()).toHaveLength(1)
    const events = readFileSync(join(registryDir, 'events.jsonl'), 'utf8')
    expect(events).toContain('porting.started')
    expect(events).toContain('agent-cred')
  })

  it('launches a validation overlay assignment only inside a validation workspace and never from the production queue (D4)', async () => {
    const seam = createSeam()
    seams.push(seam)
    const { ownerCredential } = await setupAssigned(seam, { json: true })
    expect(ownerCredential).toBeTruthy()
    const registryDir = join(seam.workspace, 'registry')
    const baseQueueFile = join(registryDir, 'queue.json')
    releaseQueuedItem({ registryDir, itemId: 'F-001', by: 'owner' })
    const baseQueueBefore = readFileSync(baseQueueFile, 'utf8')
    const validator = addIdentity({
      registryDir,
      credential: ownerCredential as string,
      id: 'validator',
      kind: 'validation',
    })
    setWorkspaceClassification(registryDir, 'validation', ownerCredential as string)
    enqueueItem({ registryDir, itemId: 'F-001', identity: 'validator' })
    assignQueuedItem({
      registryDir,
      itemId: 'F-001',
      identity: 'validator',
      agentId: 'validator',
      targetPath: seam.target,
      sourcePath: seam.source,
    })
    const overlayFile = join(registryDir, 'queue.validation.json')
    expect(existsSync(overlayFile)).toBe(true)
    expect(readFileSync(baseQueueFile, 'utf8')).toBe(baseQueueBefore)
    const targetBefore = git(seam.target, 'rev-parse', 'HEAD')
    const stub = createRunnerStub({ names: ['codex'] })
    const env = { ...seam.env, PATH: `${stub.dir}${delimiter}${seam.env.PATH ?? ''}` }

    const result = await runInProcess(
      seam,
      [
        'run',
        'port',
        '--item',
        'F-001',
        '--runner',
        'codex',
        '--identity-credential',
        validator.credential,
      ],
      env,
    )
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('validation-only simulation')
    expect(stub.calls()).toHaveLength(1)
    expect(readFileSync(baseQueueFile, 'utf8')).toBe(baseQueueBefore)
    expect(git(seam.target, 'rev-parse', 'HEAD')).toBe(targetBefore)
    const events = readFileSync(join(registryDir, 'events.jsonl'), 'utf8')
    expect(events).toContain('"validationOnly":true')
    const runs = readdirSync(join(seam.workspace, '.atlas', 'runs'))
    expect(runs).toHaveLength(1)
    const outcome = JSON.parse(
      readFileSync(
        join(seam.workspace, '.atlas', 'runs', runs[0] as string, 'outcome.json'),
        'utf8',
      ),
    ) as { validationOnly?: boolean; outcome: string }
    expect(outcome.validationOnly).toBe(true)
    expect(outcome.outcome).toBe('succeeded')

    // Back in production, the same credential cannot launch the validation overlay.
    setWorkspaceClassification(registryDir, 'production', ownerCredential as string)
    const stub2 = createRunnerStub({ names: ['codex'] })
    const env2 = { ...seam.env, PATH: `${stub2.dir}${delimiter}${seam.env.PATH ?? ''}` }
    const production = await runInProcess(
      seam,
      [
        'run',
        'port',
        '--item',
        'F-001',
        '--runner',
        'codex',
        '--identity-credential',
        validator.credential,
      ],
      env2,
    )
    expect(production.code).toBe(1)
    expect(production.stderr).toContain('ATLAS_QUEUE_NOT_ASSIGNED')
    expect(() => stub2.calls()).toThrow()
    expect(readFileSync(baseQueueFile, 'utf8')).toBe(baseQueueBefore)
    expect(git(seam.target, 'rev-parse', 'HEAD')).toBe(targetBefore)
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
