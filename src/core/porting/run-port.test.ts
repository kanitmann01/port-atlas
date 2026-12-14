import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Runner, RunnerBundle, RunnerEvent, RunnerOptions } from '../../swarm/runner.ts'
import { AtlasError } from '../errors.ts'
import { GraphStore } from '../graph/store.ts'
import { JobStore } from '../jobs/store.ts'
import { assignQueuedItem, enqueueItem, loadQueueRecord } from '../queue/store.ts'
import { savePortItem } from '../registry/items.ts'
import { planPorting, runPorting } from './run-port.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const roots: string[] = []

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()
    if (root !== undefined) rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  }
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Seam',
      GIT_AUTHOR_EMAIL: 'seam@example.com',
      GIT_COMMITTER_NAME: 'Seam',
      GIT_COMMITTER_EMAIL: 'seam@example.com',
    },
  }).trim()
}

function initRepo(path: string, files: Record<string, string>): void {
  mkdirSync(path, { recursive: true })
  git(path, 'init', '-q')
  for (const [name, content] of Object.entries(files)) {
    const filePath = join(path, name)
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, content)
  }
  git(path, 'add', '-A')
  git(path, 'commit', '-q', '-m', 'initial')
}

interface Setup {
  root: string
  registryDir: string
  cacheDir: string
  source: string
  target: string
  itemId: string
}

function setup(assigned = true): Setup {
  const root = mkdtempSync(join(tmpdir(), 'atlas-porting-'))
  roots.push(root)
  const registryDir = join(root, 'registry')
  const cacheDir = join(root, '.atlas')
  mkdirSync(join(registryDir, 'items'), { recursive: true })
  mkdirSync(cacheDir, { recursive: true })
  const source = join(root, 'agent-desk')
  const target = join(root, 'nexuus-bot')
  initRepo(source, { 'src/app.py': 'def hello(name):\n    return "hi " + name\n' })
  initRepo(target, {
    'src/app.ts': 'export const x = 1\n',
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
  })
  const itemId = 'F-001'
  savePortItem(registryDir, {
    schemaVersion: 1,
    id: itemId,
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
  enqueueItem({ registryDir, itemId })
  if (assigned) {
    assignQueuedItem({
      registryDir,
      itemId,
      agentId: 'agent-1',
      targetPath: target,
      sourcePath: source,
    })
  }
  return { root, registryDir, cacheDir, source, target, itemId }
}

function seedGraph(cacheDir: string): void {
  const store = new GraphStore(join(cacheDir, 'graph.db'))
  try {
    const build = store.createBuild({ builtAt: ISO, substrate: 'graphify', repos: {} })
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
}

interface StubRun {
  bundle: RunnerBundle
  options: RunnerOptions
}

function stubRunner(
  behaviour: (cwd: string, bundle: RunnerBundle) => void,
  name = 'opencode',
): { runner: Runner; calls: StubRun[] } {
  const calls: StubRun[] = []
  const runner: Runner = {
    name,
    detect: async () => true,
    cancel: () => {},
    async *run(bundle: RunnerBundle, options: RunnerOptions): AsyncIterable<RunnerEvent> {
      calls.push({ bundle, options })
      yield { type: 'started', runner: name }
      behaviour(options.cwd, bundle)
      yield { type: 'result', text: 'ported' }
    },
  }
  return { runner, calls }
}

function failingRunner(code: string, message: string): { runner: Runner; calls: StubRun[] } {
  const calls: StubRun[] = []
  const runner: Runner = {
    name: 'opencode',
    detect: async () => true,
    cancel: () => {},
    async *run(bundle: RunnerBundle, options: RunnerOptions): AsyncIterable<RunnerEvent> {
      calls.push({ bundle, options })
      yield { type: 'started', runner: 'opencode' }
      yield { type: 'error', code, message }
    },
  }
  return { runner, calls }
}

describe('native porting execution', () => {
  it('ports in an isolated worktree, commits by the agent, and leaves assignment and checkouts correct', async () => {
    const s = setup()
    seedGraph(s.cacheDir)
    const targetHead = git(s.target, 'rev-parse', 'HEAD')
    const sourceHead = git(s.source, 'rev-parse', 'HEAD')
    const { runner, calls } = stubRunner((cwd) => {
      writeFileSync(join(cwd, 'src', 'ported.ts'), 'export const ported = true\n')
      git(cwd, 'add', '-A')
      git(cwd, 'commit', '-q', '-m', 'feat(ask): port hello')
    })

    const result = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      agentId: 'agent-1',
      runner,
      model: 'test-model',
    })

    expect(result.outcome).toBe('succeeded')
    expect(result.agentCommitted).toBe(true)
    expect(result.headCommit).toBeDefined()
    expect(result.headCommit).not.toBe(result.baseCommit)
    expect(result.branch).toBe(`port/${s.itemId}-${result.runId}`)
    expect(result.worktreePath).toContain(join('.atlas', 'port-worktrees'))
    expect(result.changedFiles).toContain('src/ported.ts')
    expect(result.sourceFiles).toEqual([join(s.source, 'src', 'app.py')])
    expect(git(result.worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(result.branch)
    expect(git(result.worktreePath, 'rev-parse', 'HEAD')).toBe(result.headCommit)

    // The runner ran in the worktree in worktree mode with the bundle never as an argument.
    expect(calls).toHaveLength(1)
    expect(calls[0]?.options.cwd).toBe(result.worktreePath)
    expect(calls[0]?.options.mode).toBe('worktree')
    expect(calls[0]?.bundle.content).toContain('Job sheet')
    expect(calls[0]?.bundle.content).toContain(join(s.source, 'src', 'app.py'))

    // Neither main checkout moved, and the ported file exists only in the worktree.
    expect(git(s.target, 'rev-parse', 'HEAD')).toBe(targetHead)
    expect(git(s.source, 'rev-parse', 'HEAD')).toBe(sourceHead)
    expect(git(s.target, 'status', '--porcelain')).toBe('')
    expect(git(s.source, 'status', '--porcelain')).toBe('')
    expect(existsSync(join(s.target, 'src', 'ported.ts'))).toBe(false)
    expect(existsSync(join(result.worktreePath, 'src', 'ported.ts'))).toBe(true)
    // The bundle artifact is cleaned out of the worktree.
    expect(existsSync(join(result.worktreePath, 'bundle.json'))).toBe(false)
    expect(git(result.worktreePath, 'status', '--porcelain')).toBe('')

    // Assignment stays with the holder for the proof-return step.
    const entry = loadQueueRecord(s.registryDir).entries.find((e) => e.itemId === s.itemId)
    expect(entry?.state).toBe('assigned')
    expect(entry?.assignment?.agentId).toBe('agent-1')

    // Events and the job record name the run.
    const events = readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')
    expect(events).toContain('porting.started')
    expect(events).toContain('porting.finished')
    expect(events).toContain(result.headCommit ?? '')
    expect(existsSync(result.transcriptPath)).toBe(true)

    const jobs = new JobStore(join(s.cacheDir, 'graph.db'))
    try {
      const job = jobs.list().find((candidate) => candidate.type === 'porting')
      expect(job?.state).toBe('succeeded')
      expect(job?.runner).toBe('opencode')
      expect(job?.model).toBe('test-model')
    } finally {
      jobs.close()
    }
  })

  it('records an agent that writes without committing and does not commit for it', async () => {
    const s = setup()
    const { runner } = stubRunner((cwd) => {
      writeFileSync(join(cwd, 'src', 'draft.ts'), 'export const draft = true\n')
    })
    const result = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      createRunner: () => runner,
    })
    expect(result.outcome).toBe('succeeded')
    expect(result.agentCommitted).toBe(false)
    expect(result.headCommit).toBeUndefined()
    expect(result.changedFiles).toContain('src/draft.ts')
    expect(result.diffStat).toContain('draft.ts')
    expect(git(result.worktreePath, 'rev-parse', 'HEAD')).toBe(result.baseCommit)
    const entry = loadQueueRecord(s.registryDir).entries.find((e) => e.itemId === s.itemId)
    expect(entry?.state).toBe('assigned')
  })

  it('releases the assignment on runner failure and timeout, keeping the worktree', async () => {
    const s = setup()
    const failing = failingRunner('ATLAS_RUNNER_FAILED', 'provider exploded')
    const failed = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      agentId: 'agent-1',
      runner: failing.runner,
    })
    expect(failed.outcome).toBe('failed')
    expect(failed.error?.message).toContain('provider exploded')
    expect(existsSync(failed.worktreePath)).toBe(true)
    let entry = loadQueueRecord(s.registryDir).entries.find((e) => e.itemId === s.itemId)
    expect(entry?.state).toBe('waiting')
    expect(entry?.assignment).toBeUndefined()

    assignQueuedItem({
      registryDir: s.registryDir,
      itemId: s.itemId,
      agentId: 'agent-2',
      targetPath: s.target,
      sourcePath: s.source,
    })
    const timingOut = failingRunner('ATLAS_RUNNER_TIMEOUT', 'too slow')
    const timedOut = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      runner: timingOut.runner,
    })
    expect(timedOut.outcome).toBe('timeout')
    entry = loadQueueRecord(s.registryDir).entries.find((e) => e.itemId === s.itemId)
    expect(entry?.state).toBe('waiting')
  })

  it('refuses a non-holder writing nothing', async () => {
    const s = setup()
    const queueBefore = readFileSync(join(s.registryDir, 'queue.json'), 'utf8')
    const eventsBefore = readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')
    const { runner, calls } = stubRunner(() => {})
    await expect(
      runPorting({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        agentId: 'someone-else',
        runner,
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PORTING_NOT_HOLDER' })
    expect(calls).toHaveLength(0)
    expect(readFileSync(join(s.registryDir, 'queue.json'), 'utf8')).toBe(queueBefore)
    expect(readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')).toBe(eventsBefore)
    expect(existsSync(join(s.cacheDir, 'port-worktrees'))).toBe(false)
    expect(existsSync(join(s.cacheDir, 'runs'))).toBe(false)
  })

  it('plans a dry run writing nothing, naming a dirty target and the base commit', () => {
    const s = setup()
    seedGraph(s.cacheDir)
    writeFileSync(join(s.target, 'src', 'app.ts'), 'export const dirty = true\n')
    const queueBefore = readFileSync(join(s.registryDir, 'queue.json'), 'utf8')
    const eventsBefore = readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')

    const plan = planPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      runnerName: 'opencode',
      runId: 'run-plan-1',
    })

    expect(plan.agentId).toBe('agent-1')
    expect(plan.branch).toBe(`port/${s.itemId}-run-plan-1`)
    expect(plan.worktreePath).toBe(join(s.cacheDir, 'port-worktrees', `${s.itemId}-run-plan-1`))
    expect(plan.baseCommit).toBe(git(s.target, 'rev-parse', 'HEAD'))
    expect(plan.targetDirty).toBe(true)
    expect(plan.sourceFiles).toEqual([join(s.source, 'src', 'app.py')])
    expect(plan.targetTestScript).toBe('test')
    expect(readFileSync(join(s.registryDir, 'queue.json'), 'utf8')).toBe(queueBefore)
    expect(readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')).toBe(eventsBefore)
    expect(existsSync(join(s.cacheDir, 'port-worktrees'))).toBe(false)
    expect(existsSync(join(s.cacheDir, 'runs'))).toBe(false)
  })

  it('refuses hermes in worktree mode before creating anything', async () => {
    const s = setup()
    await expect(
      runPorting({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        runnerName: 'hermes',
        createRunner: () => stubRunner(() => {}, 'hermes').runner,
      }),
    ).rejects.toBeInstanceOf(AtlasError)
    expect(existsSync(join(s.cacheDir, 'port-worktrees'))).toBe(false)
    const entry = loadQueueRecord(s.registryDir).entries.find((e) => e.itemId === s.itemId)
    expect(entry?.state).toBe('assigned')
  })
})
