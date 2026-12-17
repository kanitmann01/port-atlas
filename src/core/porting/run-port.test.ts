import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BUNDLE_STDIN_LIMIT_BYTES,
  MAX_STREAM_WARNINGS,
  WARNINGS_TRUNCATED_NAME,
} from '../../swarm/cli-runner.ts'
import { OpenCodeRunner } from '../../swarm/opencode.ts'
import type { Runner, RunnerBundle, RunnerEvent, RunnerOptions } from '../../swarm/runner.ts'
import { createRunnerStub } from '../../swarm/stub.test-utils.ts'
import { AtlasError } from '../errors.ts'
import { GraphStore } from '../graph/store.ts'
import { addIdentity, ensureIdentityStore } from '../identity/store.ts'
import { JobStore } from '../jobs/store.ts'
import {
  assignQueuedItem,
  enqueueItem,
  loadQueueRecord,
  QUEUE_FILE,
  releaseQueuedItem,
} from '../queue/store.ts'
import { savePortItem } from '../registry/items.ts'
import { planPorting, portingBundleFileName, runPorting } from './run-port.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const PIN = 'abc1234pin'
const PINNED_CONTENT = 'def hello(name):\n    return "pinned " + name\n'
const LIVE_CONTENT = 'def hello(name):\n    return "LIVE MUTATED " + name\n'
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

/**
 * Commit a tracked symlink without filesystem symlink privilege (ticket
 * #175): the mode-120000 blob is created with `hash-object` and staged
 * with `update-index --cacheinfo`, so the fixture works on Windows
 * checkouts where real link creation needs privilege.
 */
function addTrackedSymlink(repo: string, linkPath: string, targetText: string): void {
  const blobFile = join(repo, '.symlink-target.tmp')
  writeFileSync(blobFile, targetText)
  const sha = git(repo, 'hash-object', '-w', '.symlink-target.tmp')
  rmSync(blobFile, { force: true })
  git(repo, 'update-index', '--add', '--cacheinfo', `120000,${sha},${linkPath}`)
  git(repo, 'commit', '-q', '-m', 'add tracked symlink')
}

interface Setup {
  root: string
  registryDir: string
  cacheDir: string
  source: string
  target: string
  itemId: string
}

interface SetupOptions {
  assigned?: boolean
  targetPath?: string
  seed?: boolean
  pinnedContent?: string
  withBundleJson?: boolean
  targetFiles?: Record<string, string> | undefined
}

function setup(options: SetupOptions = {}): Setup {
  const root = mkdtempSync(join(tmpdir(), 'atlas-porting-'))
  roots.push(root)
  const registryDir = join(root, 'registry')
  const cacheDir = join(root, '.atlas')
  mkdirSync(join(registryDir, 'items'), { recursive: true })
  mkdirSync(cacheDir, { recursive: true })
  const source = join(root, 'agent-desk')
  const target = join(root, 'nexuus-bot')
  initRepo(source, { 'src/app.py': LIVE_CONTENT })
  initRepo(target, {
    'src/app.ts': 'export const x = 1\n',
    ...(options.targetFiles ?? {}),
    ...(options.withBundleJson === true ? { 'bundle.json': '{"original":true}\n' } : {}),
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
  if (options.assigned !== false) {
    assignQueuedItem({
      registryDir,
      itemId,
      agentId: 'agent-1',
      targetPath: options.targetPath ?? target,
      sourcePath: source,
    })
  }
  if (options.seed !== false) seedGraph(cacheDir, { content: options.pinnedContent })
  return { root, registryDir, cacheDir, source, target, itemId }
}

function seedGraph(
  cacheDir: string,
  options: { content?: string | undefined; nodes?: boolean; exportDir?: boolean } = {},
): void {
  const exportDir = join(cacheDir, 'repos', 'agent-desk', PIN)
  if (options.exportDir !== false) {
    mkdirSync(join(exportDir, 'src'), { recursive: true })
    writeFileSync(join(exportDir, 'src', 'app.py'), options.content ?? PINNED_CONTENT)
    writeFileSync(join(exportDir, 'src', 'other.py'), 'def other():\n    return "pinned other"\n')
  }
  const store = new GraphStore(join(cacheDir, 'graph.db'))
  try {
    const build = store.createBuild({
      builtAt: ISO,
      substrate: 'graphify',
      repos: { 'agent-desk': { commit: PIN, exportedAt: ISO } },
    })
    store.setCurrentBuild(build.id)
    const nodes =
      options.nodes === false
        ? []
        : [
            {
              id: 'agent-desk:File/src/app.py',
              repo: 'agent-desk',
              kind: 'File',
              label: 'app.py',
              file: 'src/app.py',
              props: {},
              provenance: 'parsed' as const,
              extractor: 'test',
            },
            {
              id: 'agent-desk:File/src/other.py',
              repo: 'agent-desk',
              kind: 'File',
              label: 'other.py',
              file: 'src/other.py',
              props: {},
              provenance: 'parsed' as const,
              extractor: 'test',
            },
          ]
    store.writeGraph(build.id, nodes, [])
  } finally {
    store.close()
  }
}

/** A second queued, assigned item on a disjoint source node (two assignments/worktrees). */
function addSecondItem(
  s: Setup,
  options: { agentId?: string; concurrencyLimit?: number } = {},
): void {
  const itemId = 'F-002'
  savePortItem(s.registryDir, {
    schemaVersion: 1,
    id: itemId,
    title: 'Port other',
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/src/other.py'],
    links: [],
    tickets: [],
    criteria: {
      revision: 1,
      entries: [
        {
          id: 'other-works',
          tier: 'tier2',
          currentBehaviour: 'other returns a value',
          expectedBehaviour: 'other returns a value',
          evidence: ['agent-desk:File/src/other.py'],
        },
      ],
      advisorNotes: [],
      approval: { revision: 1, by: 'owner', at: ISO },
    },
  })
  enqueueItem({ registryDir: s.registryDir, itemId })
  assignQueuedItem({
    registryDir: s.registryDir,
    itemId,
    agentId: options.agentId ?? 'agent-2',
    targetPath: s.target,
    sourcePath: s.source,
    ...(options.concurrencyLimit === undefined
      ? {}
      : { concurrencyLimit: options.concurrencyLimit }),
  })
}

interface StubRun {
  bundle: RunnerBundle
  options: RunnerOptions
}

function stubRunner(
  behaviour: (cwd: string, bundle: RunnerBundle) => void,
  name = 'claude',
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
    name: 'claude',
    detect: async () => true,
    cancel: () => {},
    async *run(bundle: RunnerBundle, options: RunnerOptions): AsyncIterable<RunnerEvent> {
      calls.push({ bundle, options })
      yield { type: 'started', runner: 'claude' }
      yield { type: 'error', code, message }
    },
  }
  return { runner, calls }
}

function entryOf(s: Setup) {
  return loadQueueRecord(s.registryDir).entries.find((e) => e.itemId === s.itemId)
}

function expectNothingCreated(s: Setup): void {
  expect(existsSync(join(s.cacheDir, 'port-worktrees'))).toBe(false)
  expect(existsSync(join(s.cacheDir, 'runs'))).toBe(false)
}

describe('native porting execution', () => {
  it('ports from pinned contents in an isolated worktree, leaving assignment and checkouts correct', async () => {
    const s = setup()
    const targetHead = git(s.target, 'rev-parse', 'HEAD')
    const sourceHead = git(s.source, 'rev-parse', 'HEAD')
    const sourceBefore = readFileSync(join(s.source, 'src', 'app.py'), 'utf8')
    const targetBefore = readFileSync(join(s.target, 'src', 'app.ts'), 'utf8')
    const { runner, calls } = stubRunner((cwd) => {
      writeFileSync(join(cwd, 'src', 'ported.ts'), 'export const ported = true\n')
      git(cwd, 'add', 'src/ported.ts')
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
    expect(result.sourceCommit).toBe(PIN)
    expect(result.sourceFiles).toEqual(['src/app.py'])
    expect(result.agentCommitted).toBe(true)
    expect(result.headCommit).not.toBe(result.baseCommit)
    expect(result.branch).toBe(`port/${s.itemId}-${result.runId}`)
    expect(result.worktreePath).toContain(join('.atlas', 'port-worktrees'))
    expect(result.changedFiles).toContain('src/ported.ts')
    expect(git(result.worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(result.branch)

    expect(calls).toHaveLength(1)
    expect(calls[0]?.options.cwd).toBe(result.worktreePath)
    expect(calls[0]?.options.mode).toBe('worktree')
    // Pinned contents travel in the bundle; the live checkout path/content do not.
    expect(calls[0]?.bundle.content).toContain('pinned ')
    expect(calls[0]?.bundle.content).not.toContain('LIVE MUTATED')
    expect(calls[0]?.bundle.content).not.toContain(s.source)
    expect(calls[0]?.bundle.content).toContain(`Pinned source commit: ${PIN}`)
    // Edit-only capability instruction: no shell/git/tests/commit asks.
    expect(calls[0]?.bundle.content).toContain('Do NOT attempt shell commands, git, or tests')
    expect(calls[0]?.bundle.content).toContain('Leave your changes UNCOMMITTED')
    expect(calls[0]?.bundle.content).not.toContain('Commit your work')

    expect(git(s.target, 'rev-parse', 'HEAD')).toBe(targetHead)
    expect(git(s.source, 'rev-parse', 'HEAD')).toBe(sourceHead)
    expect(git(s.target, 'status', '--porcelain')).toBe('')
    expect(git(s.source, 'status', '--porcelain')).toBe('')
    expect(existsSync(join(s.target, 'src', 'ported.ts'))).toBe(false)
    // The source stays byte-identical and the target main checkout is untouched.
    expect(readFileSync(join(s.source, 'src', 'app.py'), 'utf8')).toBe(sourceBefore)
    expect(readFileSync(join(s.target, 'src', 'app.ts'), 'utf8')).toBe(targetBefore)
    // The ticket worktree is a real git worktree of the target checkout.
    expect(git(s.target, 'worktree', 'list', '--porcelain')).toContain(
      `branch refs/heads/${result.branch}`,
    )
    const worktreeTop = git(result.worktreePath, 'rev-parse', '--show-toplevel')
    expect(worktreeTop).not.toBe(resolve(s.target))
    expect(worktreeTop.replace(/\\/g, '/')).toContain('/.atlas/port-worktrees/')
    expect(git(result.worktreePath, 'rev-parse', '--is-inside-work-tree')).toBe('true')

    const entry = entryOf(s)
    expect(entry?.state).toBe('assigned')
    expect(entry?.assignment?.agentId).toBe('agent-1')

    const events = readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')
    expect(events).toContain('porting.started')
    expect(events).toContain('porting.finished')
    expect(events).toContain(PIN)
    expect(events).toContain('transcript.jsonl')
    expect(events).toContain(result.runId)
    expect(existsSync(result.transcriptPath)).toBe(true)
    // The launch lock is gone after the run.
    expect(existsSync(join(s.cacheDir, 'port-worktrees', '.locks', `${s.itemId}.lock`))).toBe(false)

    const jobs = new JobStore(join(s.cacheDir, 'graph.db'))
    try {
      const job = jobs.list().find((candidate) => candidate.type === 'porting')
      expect(job?.state).toBe('succeeded')
      expect(job?.runner).toBe('claude')
      expect(job?.model).toBe('test-model')
    } finally {
      jobs.close()
    }
  })

  it('records runner token usage on the outcome and the finished event (ticket #163)', async () => {
    const s = setup()
    const usageRunner: Runner = {
      name: 'claude',
      detect: async () => true,
      cancel: () => {},
      async *run(): AsyncIterable<RunnerEvent> {
        yield { type: 'started', runner: 'claude' }
        yield {
          type: 'usage',
          tokens: { input: 10, output: 5, reasoning: 1, cacheRead: 2, cacheWrite: 0, total: 18 },
        }
        yield {
          type: 'usage',
          tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 2 },
        }
        yield {
          type: 'result',
          text: 'ported',
          tokens: { input: 20, output: 9, reasoning: 1, cacheRead: 2, cacheWrite: 0, total: 32 },
        }
      },
    }
    const result = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      agentId: 'agent-1',
      runner: usageRunner,
      model: 'test-model',
    })
    expect(result.outcome).toBe('succeeded')
    // Swarm accounting: usage events accumulate, a result carrying tokens
    // replaces the accumulation with that run total.
    expect(result.tokens).toEqual({
      input: 20,
      output: 9,
      reasoning: 1,
      cacheRead: 2,
      cacheWrite: 0,
      total: 32,
    })
    const outcome = JSON.parse(readFileSync(join(result.runFolder, 'outcome.json'), 'utf8')) as {
      tokens?: unknown
    }
    expect(outcome.tokens).toEqual(result.tokens)

    const finished = readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.kind === 'porting.finished')
    expect(finished?.tokens).toEqual(result.tokens)
    const after = (finished?.after ?? {}) as Record<string, unknown>
    expect(after.runId).toBe(result.runId)
    expect(after.runner).toBe('claude')
    expect(after.model).toBe('test-model')
    expect(after.tokens).toBe(32)
  })

  it('records partial token spend when a porting run fails after reporting usage', async () => {
    const s = setup()
    const failingUsageRunner: Runner = {
      name: 'claude',
      detect: async () => true,
      cancel: () => {},
      async *run(): AsyncIterable<RunnerEvent> {
        yield { type: 'started', runner: 'claude' }
        yield {
          type: 'usage',
          tokens: { input: 4, output: 3, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        }
        yield { type: 'error', code: 'ATLAS_RUNNER_FAILED', message: 'provider exploded' }
      },
    }
    const result = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      agentId: 'agent-1',
      runner: failingUsageRunner,
    })
    expect(result.outcome).toBe('failed')
    // The parts sum to the effective total even when the total counter is 0.
    expect(result.tokens).toEqual({
      input: 4,
      output: 3,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    })
    const outcome = JSON.parse(readFileSync(join(result.runFolder, 'outcome.json'), 'utf8')) as {
      tokens?: unknown
    }
    expect(outcome.tokens).toEqual(result.tokens)
    const finished = readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.kind === 'porting.finished')
    expect(finished?.tokens).toEqual(result.tokens)
    const after = (finished?.after ?? {}) as Record<string, unknown>
    expect(after.tokens).toBe(7)
    expect(after.outcome).toBe('failed')
  })

  it('records no tokens when the runner reports none', async () => {
    const s = setup()
    const { runner } = stubRunner(() => {})
    const result = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      agentId: 'agent-1',
      runner,
    })
    expect(result.outcome).toBe('succeeded')
    expect(result.tokens).toBeUndefined()
    const finished = readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.kind === 'porting.finished')
    expect(finished?.tokens).toBeUndefined()
    const after = (finished?.after ?? {}) as Record<string, unknown>
    expect(after.tokens).toBeUndefined()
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
    expect(result.diffStat).toContain('untracked, not committed')
    expect(git(result.worktreePath, 'rev-parse', 'HEAD')).toBe(result.baseCommit)
    expect(entryOf(s)?.state).toBe('assigned')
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
    expect(entryOf(s)?.state).toBe('waiting')

    assignQueuedItem({
      registryDir: s.registryDir,
      itemId: s.itemId,
      agentId: 'agent-2',
      targetPath: s.target,
      sourcePath: s.source,
    })
    const timedOut = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      runner: failingRunner('ATLAS_RUNNER_TIMEOUT', 'too slow').runner,
    })
    expect(timedOut.outcome).toBe('timeout')
    expect(entryOf(s)?.state).toBe('waiting')

    const jobs = new JobStore(join(s.cacheDir, 'graph.db'))
    try {
      const portingJobs = jobs.list().filter((candidate) => candidate.type === 'porting')
      expect(portingJobs).toHaveLength(2)
      expect(portingJobs.every((job) => job.state === 'failed')).toBe(true)
    } finally {
      jobs.close()
    }
  })

  it('refuses a non-holder writing nothing (no lock, no worktree)', async () => {
    const s = setup()
    const queueBefore = readFileSync(join(s.registryDir, QUEUE_FILE), 'utf8')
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
    expect(readFileSync(join(s.registryDir, QUEUE_FILE), 'utf8')).toBe(queueBefore)
    expect(readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')).toBe(eventsBefore)
    expectNothingCreated(s)
  })

  it('plans a dry run writing nothing, naming a dirty target, the pinned commit and the bundle file', () => {
    const s = setup()
    writeFileSync(join(s.target, 'src', 'app.ts'), 'export const dirty = true\n')
    const queueBefore = readFileSync(join(s.registryDir, QUEUE_FILE), 'utf8')
    const eventsBefore = readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')

    const plan = planPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      runnerName: 'codex',
      runId: 'run-plan-1',
    })

    expect(plan.agentId).toBe('agent-1')
    expect(plan.branch).toBe(`port/${s.itemId}-run-plan-1`)
    expect(plan.worktreePath).toBe(join(s.cacheDir, 'port-worktrees', `${s.itemId}-run-plan-1`))
    expect(plan.baseCommit).toBe(git(s.target, 'rev-parse', 'HEAD'))
    expect(plan.targetDirty).toBe(true)
    expect(plan.sourceCommit).toBe(PIN)
    expect(plan.sourceFiles).toEqual(['src/app.py'])
    expect(plan.bundleFileName).toBe('port-bundle-run-plan-1.json')
    expect(readFileSync(join(s.registryDir, QUEUE_FILE), 'utf8')).toBe(queueBefore)
    expect(readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')).toBe(eventsBefore)
    expectNothingCreated(s)
  })

  it('refuses hermes and pi before creating anything (opencode is supported since #166)', async () => {
    const s = setup()
    for (const name of ['hermes', 'pi']) {
      await expect(
        runPorting({
          registryDir: s.registryDir,
          cacheDir: s.cacheDir,
          itemId: s.itemId,
          runnerName: name,
          createRunner: () => stubRunner(() => {}, name).runner,
        }),
      ).rejects.toMatchObject({ code: 'ATLAS_RUNNER_MODE_UNSUPPORTED' })
    }
    expectNothingCreated(s)
    expect(entryOf(s)?.state).toBe('assigned')
  })

  it('cleans a >threshold transport bundle artifact and leaves a pre-existing bundle.json untouched', async () => {
    const big = `${'x'.repeat(BUNDLE_STDIN_LIMIT_BYTES + 4096)}\n`
    const s = setup({ pinnedContent: big, withBundleJson: true })
    // Emulate the file transport: over the threshold the adapter writes the
    // bundle file into the worktree cwd; the stub then commits only its port.
    const { runner } = stubRunner((cwd, bundle) => {
      if (Buffer.byteLength(bundle.content, 'utf8') > BUNDLE_STDIN_LIMIT_BYTES) {
        writeFileSync(join(cwd, bundle.fileName), bundle.content)
      }
      writeFileSync(join(cwd, 'src', 'ported.ts'), 'export const ported = true\n')
      git(cwd, 'add', 'src/ported.ts')
      git(cwd, 'commit', '-q', '-m', 'feat(ask): port hello')
    })
    const result = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      runner,
    })
    expect(result.outcome).toBe('succeeded')
    expect(portingBundleFileName(result.runId)).toContain('port-bundle-')
    expect(existsSync(join(result.worktreePath, portingBundleFileName(result.runId)))).toBe(false)
    expect(result.changedFiles).not.toContain(portingBundleFileName(result.runId))
    expect(
      readFileSync(join(result.worktreePath, 'bundle.json'), 'utf8').replace(/\r\n/g, '\n'),
    ).toBe('{"original":true}\n')
    expect(git(result.worktreePath, 'status', '--porcelain')).toBe('')
    expect(git(result.worktreePath, 'ls-files')).not.toContain(portingBundleFileName(result.runId))
  })

  it('fails coded when the agent commits the bundle transport artifact', async () => {
    const big = `${'y'.repeat(BUNDLE_STDIN_LIMIT_BYTES + 4096)}\n`
    const s = setup({ pinnedContent: big })
    const { runner } = stubRunner((cwd, bundle) => {
      writeFileSync(join(cwd, bundle.fileName), bundle.content)
      writeFileSync(join(cwd, 'src', 'ported.ts'), 'export const ported = true\n')
      git(cwd, 'add', '-A')
      git(cwd, 'commit', '-q', '-m', 'feat(ask): port hello')
    })
    const result = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      runner,
    })
    expect(result.outcome).toBe('failed')
    expect(result.error?.code).toBe('ATLAS_PORTING_BUNDLE_COMMITTED')
    expect(result.bundleCommitted).toBe(true)
    expect(result.changedFiles).toContain('src/ported.ts')
    expect(entryOf(s)?.state).toBe('waiting')
    const jobs = new JobStore(join(s.cacheDir, 'graph.db'))
    try {
      expect(jobs.list().find((job) => job.type === 'porting')?.state).toBe('failed')
    } finally {
      jobs.close()
    }
  })

  it('fails and releases when the runner modifies the live source, without repairing it', async () => {
    const s = setup()
    const { runner } = stubRunner(() => {
      writeFileSync(join(s.source, 'src', 'sentinel.txt'), 'tampered\n')
    })
    const result = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      runner,
    })
    expect(result.outcome).toBe('failed')
    expect(result.error?.code).toBe('ATLAS_PORTING_SOURCE_MODIFIED')
    expect(result.sourceDelta?.join('\n')).toContain('sentinel.txt')
    expect(entryOf(s)?.state).toBe('waiting')
    // The service did not restore the source; the fixture restores itself.
    expect(existsSync(join(s.source, 'src', 'sentinel.txt'))).toBe(true)
    git(s.source, 'clean', '-fd')
    git(s.source, 'checkout', '--', '.')
    expect(git(s.source, 'status', '--porcelain')).toBe('')
  })

  it('refuses unresolved pointers and a missing pinned export, writing nothing', async () => {
    const unresolved = setup({ seed: false })
    seedGraph(unresolved.cacheDir, { nodes: false })
    await expect(
      runPorting({
        registryDir: unresolved.registryDir,
        cacheDir: unresolved.cacheDir,
        itemId: unresolved.itemId,
        runnerName: 'codex',
        createRunner: () => stubRunner(() => {}).runner,
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PORTING_SOURCE_UNRESOLVED' })
    expectNothingCreated(unresolved)

    const missing = setup({ seed: false })
    seedGraph(missing.cacheDir, { exportDir: false })
    await expect(
      runPorting({
        registryDir: missing.registryDir,
        cacheDir: missing.cacheDir,
        itemId: missing.itemId,
        runnerName: 'codex',
        createRunner: () => stubRunner(() => {}).runner,
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PORTING_PINNED_EXPORT_MISSING' })
    expectNothingCreated(missing)
  })

  it('refuses a target subdirectory, source-inside-target, and target-inside-source assignments', async () => {
    const subdir = setup()
    // Reassign by hand: queue the subdir target through the store after release.
    releaseQueuedItem({ registryDir: subdir.registryDir, itemId: subdir.itemId, by: 'agent-1' })
    assignQueuedItem({
      registryDir: subdir.registryDir,
      itemId: subdir.itemId,
      agentId: 'agent-1',
      targetPath: join(subdir.target, 'src'),
      sourcePath: subdir.source,
    })
    await expect(
      runPorting({
        registryDir: subdir.registryDir,
        cacheDir: subdir.cacheDir,
        itemId: subdir.itemId,
        runnerName: 'codex',
        createRunner: () => stubRunner(() => {}).runner,
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PORTING_TARGET_NOT_TOP_LEVEL' })
    expectNothingCreated(subdir)

    const nested = setup()
    releaseQueuedItem({ registryDir: nested.registryDir, itemId: nested.itemId, by: 'agent-1' })
    assignQueuedItem({
      registryDir: nested.registryDir,
      itemId: nested.itemId,
      agentId: 'agent-1',
      targetPath: nested.root,
      sourcePath: nested.source,
    })
    await expect(
      runPorting({
        registryDir: nested.registryDir,
        cacheDir: nested.cacheDir,
        itemId: nested.itemId,
        runnerName: 'codex',
        createRunner: () => stubRunner(() => {}).runner,
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PORTING_TARGET_OVERLAPS_SOURCE' })
    expectNothingCreated(nested)

    const inside = setup()
    const queuePath = join(inside.registryDir, QUEUE_FILE)
    const record = JSON.parse(readFileSync(queuePath, 'utf8')) as {
      entries: Array<{ assignment?: { targetPath: string } }>
    }
    const first = record.entries[0]
    if (first?.assignment !== undefined) first.assignment.targetPath = join(inside.source, 'sub')
    writeFileSync(queuePath, JSON.stringify(record, null, 2))
    await expect(
      runPorting({
        registryDir: inside.registryDir,
        cacheDir: inside.cacheDir,
        itemId: inside.itemId,
        runnerName: 'codex',
        createRunner: () => stubRunner(() => {}).runner,
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_QUEUE_TARGET_IN_SOURCE' })
    expectNothingCreated(inside)
  })

  it('refuses launch over the recorded queue concurrency limit preserving state, and admits after release (ticket #206)', async () => {
    const s = setup()
    addSecondItem(s, { agentId: 'agent-2', concurrencyLimit: 2 })
    const queuePath = join(s.registryDir, QUEUE_FILE)
    const record = JSON.parse(readFileSync(queuePath, 'utf8')) as {
      entries: Array<{
        itemId: string
        assignment?: { agentId: string; concurrencyLimit?: number }
      }>
    }
    // Simulate a legacy or directly written queue where both assignments
    // carry the default limit of 1, so two active assignments exceed it.
    for (const entry of record.entries) {
      if (entry.assignment !== undefined) entry.assignment.concurrencyLimit = 1
    }
    writeFileSync(queuePath, `${JSON.stringify(record, null, 2)}\n`)
    const queueBefore = readFileSync(queuePath, 'utf8')
    const eventsBefore = readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')
    const targetHead = git(s.target, 'rev-parse', 'HEAD')
    const sourceHead = git(s.source, 'rev-parse', 'HEAD')
    const { runner, calls } = stubRunner((cwd) => {
      writeFileSync(join(cwd, 'src', 'ported.ts'), 'export const ported = true\n')
    })

    expect(() =>
      planPorting({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        runnerName: 'claude',
      }),
    ).toThrow(/limit 1/)

    let failure: unknown
    try {
      await runPorting({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        runner,
      })
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(AtlasError)
    const refusal = failure as AtlasError
    expect(refusal.code).toBe('ATLAS_QUEUE_LIMIT_REACHED')
    expect(refusal.message).toContain('limit 1')
    expect(refusal.message).toContain('F-001 to agent-1')
    expect(refusal.message).toContain('F-002 to agent-2')
    expect(refusal.why).toContain('at most 1')
    expect(refusal.fix).toContain('/api/queue/<itemId>/release')
    expect(refusal.preserved).toContain('no worktree was created')
    expect(calls).toHaveLength(0)
    expect(readFileSync(queuePath, 'utf8')).toBe(queueBefore)
    expect(readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')).toBe(eventsBefore)
    expect(existsSync(join(s.cacheDir, 'port-worktrees'))).toBe(false)
    expect(existsSync(join(s.cacheDir, 'runs'))).toBe(false)
    expect(entryOf(s)?.state).toBe('assigned')
    expect(loadQueueRecord(s.registryDir).entries.find((e) => e.itemId === 'F-002')?.state).toBe(
      'assigned',
    )
    const jobs = new JobStore(join(s.cacheDir, 'graph.db'))
    try {
      expect(jobs.list().filter((job) => job.type === 'porting')).toHaveLength(0)
    } finally {
      jobs.close()
    }

    // Releasing one held assignment brings the queue back under the limit
    // and the remaining assignment launches a worktree normally.
    releaseQueuedItem({ registryDir: s.registryDir, itemId: 'F-002', by: 'owner' })
    const result = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      runner,
    })
    expect(result.outcome).toBe('succeeded')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.options.cwd).toBe(result.worktreePath)
    expect(entryOf(s)?.state).toBe('assigned')
    expect(loadQueueRecord(s.registryDir).entries.find((e) => e.itemId === 'F-002')?.state).toBe(
      'waiting',
    )
    expect(git(s.target, 'rev-parse', 'HEAD')).toBe(targetHead)
    expect(git(s.source, 'rev-parse', 'HEAD')).toBe(sourceHead)
    expect(git(s.target, 'status', '--porcelain')).toBe('')
    expect(git(s.source, 'status', '--porcelain')).toBe('')
  })

  it('refuses configured verifier and production validation holders at launch, creating nothing (D4)', async () => {
    const s = setup()
    const ensured = ensureIdentityStore(s.registryDir)
    expect(ensured.ownerCredential).toBeTruthy()
    addIdentity({
      registryDir: s.registryDir,
      credential: ensured.ownerCredential as string,
      id: 'verifier-1',
      kind: 'verifier',
    })
    addIdentity({
      registryDir: s.registryDir,
      credential: ensured.ownerCredential as string,
      id: 'validator-1',
      kind: 'validation',
    })
    const queuePath = join(s.registryDir, QUEUE_FILE)
    const setHolder = (holder: string): void => {
      const record = JSON.parse(readFileSync(queuePath, 'utf8')) as {
        entries: Array<{ assignment?: { agentId: string } }>
      }
      const assignment = record.entries[0]?.assignment
      if (assignment === undefined) throw new Error('fixture has no assignment')
      assignment.agentId = holder
      writeFileSync(queuePath, `${JSON.stringify(record, null, 2)}\n`)
    }

    setHolder('verifier-1')
    const queueBeforeVerifier = readFileSync(queuePath, 'utf8')
    const eventsBefore = readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')
    const verifierStub = stubRunner(() => {})
    await expect(
      runPorting({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        runner: verifierStub.runner,
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_VERIFIER_CANNOT_IMPLEMENT' })
    expect(verifierStub.calls).toHaveLength(0)
    expect(readFileSync(queuePath, 'utf8')).toBe(queueBeforeVerifier)
    expect(readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')).toBe(eventsBefore)
    expectNothingCreated(s)

    setHolder('validator-1')
    const queueBeforeValidator = readFileSync(queuePath, 'utf8')
    const validationStub = stubRunner(() => {})
    await expect(
      runPorting({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        runner: validationStub.runner,
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_IDENTITY_VALIDATION_WORKSPACE_REQUIRED' })
    expect(validationStub.calls).toHaveLength(0)
    expect(readFileSync(queuePath, 'utf8')).toBe(queueBeforeValidator)
    expect(readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')).toBe(eventsBefore)
    expectNothingCreated(s)
  })

  it('refuses a second launch under a held lock and leaves the foreign lock untouched', async () => {
    const s = setup()
    const locksDir = join(s.cacheDir, 'port-worktrees', '.locks')
    mkdirSync(locksDir, { recursive: true })
    const lockPath = join(locksDir, `${s.itemId}.lock`)
    writeFileSync(lockPath, 'run-other\nagent-9\n')
    const { runner, calls } = stubRunner(() => {})
    await expect(
      runPorting({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        runner,
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PORTING_ALREADY_RUNNING' })
    expect(calls).toHaveLength(0)
    expect(readFileSync(lockPath, 'utf8')).toBe('run-other\nagent-9\n')
    expect(existsSync(join(s.cacheDir, 'runs'))).toBe(false)
    expect(entryOf(s)?.state).toBe('assigned')
  })

  it('does not release a reassigned item on failure and records skippedRelease', async () => {
    const s = setup()
    const runner: Runner = {
      name: 'claude',
      detect: async () => true,
      cancel: () => {},
      async *run(): AsyncIterable<RunnerEvent> {
        yield { type: 'started', runner: 'claude' }
        releaseQueuedItem({ registryDir: s.registryDir, itemId: s.itemId, by: 'agent-1' })
        assignQueuedItem({
          registryDir: s.registryDir,
          itemId: s.itemId,
          agentId: 'agent-2',
          targetPath: s.target,
          sourcePath: s.source,
        })
        yield { type: 'error', code: 'ATLAS_RUNNER_FAILED', message: 'boom after reassign' }
      },
    }
    const result = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      agentId: 'agent-1',
      runner,
    })
    expect(result.outcome).toBe('failed')
    expect(result.skippedRelease).toBe(true)
    const entry = entryOf(s)
    expect(entry?.state).toBe('assigned')
    expect(entry?.assignment?.agentId).toBe('agent-2')
    const jobs = new JobStore(join(s.cacheDir, 'graph.db'))
    try {
      expect(jobs.list().find((job) => job.type === 'porting')?.state).toBe('failed')
    } finally {
      jobs.close()
    }
    expect(readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')).toContain('skippedRelease')
  })

  it('cancel via signal lands cancelled, released, with the job finalized', async () => {
    const s = setup()
    const controller = new AbortController()
    let enteredRun: () => void = () => {}
    const entered = new Promise<void>((resolve) => {
      enteredRun = resolve
    })
    const runner: Runner = {
      name: 'claude',
      detect: async () => true,
      cancel: () => {},
      async *run(_bundle: RunnerBundle, options: RunnerOptions): AsyncIterable<RunnerEvent> {
        yield { type: 'started', runner: 'claude' }
        enteredRun()
        await new Promise<void>((resolve) => {
          if (options.signal?.aborted === true) resolve()
          else options.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    }
    const pending = runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      runner,
      signal: controller.signal,
    })
    await entered
    controller.abort()
    const result = await pending
    expect(result.outcome).toBe('cancelled')
    expect(entryOf(s)?.state).toBe('waiting')
    const jobs = new JobStore(join(s.cacheDir, 'graph.db'))
    try {
      expect(jobs.list().find((job) => job.type === 'porting')?.state).toBe('cancelled')
    } finally {
      jobs.close()
    }
  })

  it('rejects a traversal runId before creating anything', async () => {
    const s = setup()
    expect(() =>
      planPorting({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        runnerName: 'codex',
        runId: '../evil',
      }),
    ).toThrow(AtlasError)
    await expect(
      runPorting({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        runnerName: 'codex',
        runId: 'a/../b',
        createRunner: () => stubRunner(() => {}).runner,
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_USAGE' })
    expectNothingCreated(s)
  })

  it('refuses a tracked symlink resolving outside the worktree, naming path and target, spawning nothing (ticket #175)', async () => {
    const s = setup()
    const outside = join(s.root, 'outside-secret.txt')
    addTrackedSymlink(s.target, 'escape-link', outside)
    const { runner, calls } = stubRunner(() => {})
    const error = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      agentId: 'agent-1',
      runner,
      runId: 'run-symlink-abs',
    }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'ATLAS_PORTING_SYMLINK_ESCAPE' })
    expect(error).toBeInstanceOf(AtlasError)
    const message = error instanceof Error ? error.message : ''
    expect(message).toContain('escape-link')
    expect(message).toContain(outside)
    // The plan seam refuses the same way, before anything is created.
    expect(() =>
      planPorting({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        runnerName: 'codex',
        runId: 'run-symlink-abs',
      }),
    ).toThrow(expect.objectContaining({ code: 'ATLAS_PORTING_SYMLINK_ESCAPE' }))
    expect(calls).toHaveLength(0)
    expectNothingCreated(s)
    expect(entryOf(s)?.state).toBe('assigned')
  })

  it('refuses a tracked symlink escaping by relative hops, naming its resolved target (ticket #175)', async () => {
    const s = setup()
    addTrackedSymlink(s.target, 'src/escape', '../../outside.txt')
    const worktreePath = join(s.cacheDir, 'port-worktrees', `${s.itemId}-run-symlink-rel`)
    // src/escape resolves against its folder inside the planned worktree.
    const resolved = resolve(dirname(join(worktreePath, 'src', 'escape')), '../../outside.txt')
    const { runner, calls } = stubRunner(() => {})
    const error = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      agentId: 'agent-1',
      runner,
      runId: 'run-symlink-rel',
    }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'ATLAS_PORTING_SYMLINK_ESCAPE' })
    const message = error instanceof Error ? error.message : ''
    expect(message).toContain('src/escape')
    expect(message).toContain(resolved)
    expect(calls).toHaveLength(0)
    expectNothingCreated(s)
    expect(entryOf(s)?.state).toBe('assigned')
  })

  it('allows tracked symlinks resolving inside the worktree, dangling ones included (ticket #175)', async () => {
    const s = setup()
    addTrackedSymlink(s.target, 'src/alias', 'app.ts')
    addTrackedSymlink(s.target, 'src/dangle', 'no-such-file.ts')
    const { runner, calls } = stubRunner(() => {})
    const result = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      agentId: 'agent-1',
      runner,
    })
    expect(result.outcome).toBe('succeeded')
    expect(calls).toHaveLength(1)
  })

  it('captures exact changed paths when the first porcelain line is an unstaged README edit (ticket #178 phantom)', async () => {
    // Migration 2 shape: README.md already tracked (landed by a prior
    // promotion), then edited unstaged, so its ` M README.md` line is
    // first in porcelain output. Trimming the whole git output stripped
    // that leading space and the path slice produced phantom EADME.md
    // alongside the real README.md from the diff names.
    const s = setup({
      targetFiles: {
        'README.md': '# target\n',
        'Rnotes.md': 'notes\n',
      },
    })
    const { runner } = stubRunner((cwd) => {
      writeFileSync(join(cwd, 'README.md'), '# target\nedited\n')
      writeFileSync(join(cwd, 'Rnotes.md'), 'notes\nedited\n')
      writeFileSync(join(cwd, 'src', 'ported.ts'), 'export const ported = true\n')
    })
    const result = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      agentId: 'agent-1',
      runner,
    })
    expect(result.outcome).toBe('succeeded')
    expect(result.changedFiles).toEqual(['README.md', 'Rnotes.md', 'src/ported.ts'])
    expect(result.changedFiles).not.toContain('EADME.md')
    expect(result.changedFiles).not.toContain('notes.md')
  })

  it('records a mid-stream runner warning on the outcome and finished event without failing the port (ticket #178)', async () => {
    const s = setup()
    const runner: Runner = {
      name: 'opencode',
      detect: async () => true,
      cancel: () => {},
      async *run(_bundle: RunnerBundle, options: RunnerOptions): AsyncIterable<RunnerEvent> {
        yield { type: 'started', runner: 'opencode' }
        writeFileSync(join(options.cwd, 'src', 'ported.ts'), 'export const ported = true\n')
        yield {
          type: 'warning',
          name: 'malformed-line',
          message: 'a line of output is not JSON: truncated tool_use event',
        }
        yield { type: 'result', text: 'ported' }
      },
    }
    const result = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      agentId: 'agent-1',
      runner,
    })
    expect(result.outcome).toBe('succeeded')
    expect(result.changedFiles).toContain('src/ported.ts')
    expect(result.warnings).toEqual([
      'malformed-line: a line of output is not JSON: truncated tool_use event',
    ])
    const outcome = JSON.parse(readFileSync(join(result.runFolder, 'outcome.json'), 'utf8')) as {
      warnings?: string[]
    }
    expect(outcome.warnings).toEqual(result.warnings)
    const events = readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')
    expect(events).toContain('malformed-line')
    expect(events).toContain('porting.finished')
  })

  it('a warning-only stream with no result fails the port and releases the assignment (ticket #178)', async () => {
    const s = setup()
    const runner: Runner = {
      name: 'opencode',
      detect: async () => true,
      cancel: () => {},
      async *run(): AsyncIterable<RunnerEvent> {
        yield { type: 'started', runner: 'opencode' }
        yield {
          type: 'warning',
          name: 'malformed-line',
          message: 'a line of output is not JSON: garbage only',
        }
      },
    }
    const result = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      agentId: 'agent-1',
      runner,
    })
    expect(result.outcome).toBe('failed')
    expect(result.warnings).toEqual(['malformed-line: a line of output is not JSON: garbage only'])
    expect(entryOf(s)?.state).toBe('waiting')
  })

  it('captures non-ASCII changed and untracked paths exactly through the real git seam (issue #186)', async () => {
    const s = setup({
      targetFiles: {
        'src/naïve.ts': 'export const naive = 1\n',
        'src/café.ts': 'export const cafe = 1\n',
      },
    })
    const { runner } = stubRunner((cwd) => {
      writeFileSync(join(cwd, 'src', 'naïve.ts'), 'export const naive = 2\n')
      writeFileSync(join(cwd, 'src', 'untracked-é.ts'), 'export const extra = 1\n')
    })
    const result = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      agentId: 'agent-1',
      runner,
    })
    expect(result.outcome).toBe('succeeded')
    expect(result.changedFiles).toEqual(['src/naïve.ts', 'src/untracked-é.ts'])
    for (const path of result.changedFiles) {
      expect(path).not.toContain('\\')
      expect(path.startsWith('"')).toBe(false)
    }
    expect(result.diffStat).toContain('src/untracked-é.ts (untracked, not committed)')
    expect(result.diffStat).toContain('src/naïve.ts')
    expect(result.diffStat).not.toContain('\\303')
  })

  it('surfaces malformed-line warnings from a real CLI adapter through result, outcome.json and finished event (issue #186)', async () => {
    const s = setup()
    const stub = createRunnerStub({
      names: ['opencode'],
      behaviour: `
if (process.argv.includes('--help')) {
  console.log('--standalone  Run with a private server instead of the background service')
} else {
  fs.writeFileSync('src/ported.ts', 'export const ported = true\\n')
  console.log('not json at all')
  console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 'ses_1', part: { id: 'prt_1', type: 'text', text: 'ported' } }))
}
`,
    })
    const runner = new OpenCodeRunner({ env: stub.env })
    const result = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      agentId: 'agent-1',
      runner,
    })
    expect(result.outcome).toBe('succeeded')
    expect(result.changedFiles).toContain('src/ported.ts')
    expect(result.warnings).toEqual([
      'malformed-line: a line of output is not JSON: not json at all',
    ])
    const outcome = JSON.parse(readFileSync(join(result.runFolder, 'outcome.json'), 'utf8')) as {
      warnings?: string[]
    }
    expect(outcome.warnings).toEqual(result.warnings)
    const records = readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { kind?: string; after?: { warnings?: string[] } })
    const finished = records.find((record) => record.kind === 'porting.finished')
    expect(finished?.after?.warnings).toEqual(result.warnings)
  })

  it('bounds warnings from a flooding real CLI stream while the refusal reports the true malformed count (issue #186)', async () => {
    const s = setup()
    const totalMalformed = MAX_STREAM_WARNINGS + 40
    const stub = createRunnerStub({
      names: ['opencode'],
      behaviour: `
if (process.argv.includes('--help')) {
  console.log('--standalone  Run with a private server instead of the background service')
} else {
  for (let index = 0; index < ${totalMalformed}; index += 1) {
    console.log('garbage line ' + index)
  }
}
`,
    })
    const runner = new OpenCodeRunner({ env: stub.env })
    const result = await runPorting({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      agentId: 'agent-1',
      runner,
      runnerName: 'opencode',
    })
    expect(result.outcome).toBe('failed')
    expect(result.error?.code).toBe('ATLAS_RUNNER_OUTPUT_INVALID')
    expect(result.error?.message).toContain(`${totalMalformed} malformed line(s)`)
    const warnings = result.warnings ?? []
    expect(warnings).toHaveLength(MAX_STREAM_WARNINGS + 1)
    expect(
      warnings.slice(0, MAX_STREAM_WARNINGS).every((entry) => entry.startsWith('malformed-line: ')),
    ).toBe(true)
    expect(warnings.at(-1)).toContain(`${WARNINGS_TRUNCATED_NAME}:`)
    const outcome = JSON.parse(readFileSync(join(result.runFolder, 'outcome.json'), 'utf8')) as {
      warnings?: string[]
    }
    expect(outcome.warnings).toHaveLength(MAX_STREAM_WARNINGS + 1)
    const records = readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { kind?: string; after?: { warnings?: string[] } })
    const finished = records.find((record) => record.kind === 'porting.finished')
    expect(finished?.after?.warnings).toHaveLength(MAX_STREAM_WARNINGS + 1)
    const transcript = readFileSync(result.transcriptPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type?: string })
    expect(transcript.filter((event) => event.type === 'warning')).toHaveLength(
      MAX_STREAM_WARNINGS + 1,
    )
  })
})
