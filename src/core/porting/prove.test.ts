import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { deriveBoardState } from '../board/derive.ts'
import { JobStore } from '../jobs/store.ts'
import {
  assignQueuedItem,
  enqueueItem,
  loadQueueRecord,
  releaseQueuedItem,
} from '../queue/store.ts'
import { requirePortItem, savePortItem } from '../registry/items.ts'
import { parseExecutedCount, parseSkippedCount, planProving, provePortedItem } from './prove.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const roots: string[] = []

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()
    if (root !== undefined) rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  }
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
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

const PORTED_TS = [
  'export function usedHelper() {',
  '  return 1',
  '}',
  'export function lonelyHelper() {',
  '  return 2',
  '}',
  'export const main = usedHelper() + 1',
  '',
].join('\n')

interface Setup {
  root: string
  registryDir: string
  cacheDir: string
  source: string
  target: string
  itemId: string
  worktreePath: string
  portingRunId: string
  baseCommit: string
  stubDir: string
}

function setup(options: { withOutcome?: boolean; assigned?: boolean } = {}): Setup {
  const root = mkdtempSync(join(tmpdir(), 'atlas-prove-'))
  roots.push(root)
  const registryDir = join(root, 'registry')
  const cacheDir = join(root, '.atlas')
  mkdirSync(join(registryDir, 'items'), { recursive: true })
  mkdirSync(cacheDir, { recursive: true })
  const source = join(root, 'agent-desk')
  const target = join(root, 'nexuus-bot')
  initRepo(source, { 'src/app.py': 'def hello(name):\n    return name\n' })
  initRepo(target, { 'src/app.ts': 'export const x = 1\n' })
  const baseCommit = git(target, 'rev-parse', 'HEAD')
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
        {
          id: 'hello-empty',
          tier: 'tier3',
          currentBehaviour: 'hello handles an empty name',
          expectedBehaviour: 'hello handles an empty name',
          evidence: ['agent-desk:File/src/app.py'],
        },
      ],
      advisorNotes: [],
      approval: { revision: 1, by: 'owner', at: ISO },
    },
    proof: {
      behaviourChecks: [],
      tiers: [
        { tier: 'tier0', outcome: 'matched', sourcePointer: 'src0', targetPointer: 'dst0' },
        { tier: 'tier1', outcome: 'matched', sourcePointer: 'src1', targetPointer: 'dst1' },
        { tier: 'tier2', outcome: 'matched', sourcePointer: 'src2', targetPointer: 'dst2' },
        { tier: 'tier3', outcome: 'matched', sourcePointer: 'src3', targetPointer: 'dst3' },
      ],
      exceptions: [],
    },
  })
  enqueueItem({ registryDir, itemId })
  if (options.assigned !== false) {
    assignQueuedItem({
      registryDir,
      itemId,
      agentId: 'agent-1',
      targetPath: target,
      sourcePath: source,
    })
  }

  const portingRunId = 'run-20261213T000000Z-abc123'
  const worktreePath = join(cacheDir, 'port-worktrees', `F-001-${portingRunId}`)
  git(target, 'worktree', 'add', '-b', `port/F-001-${portingRunId}`, worktreePath, 'HEAD')
  // Uncommitted port (the edit-only adapter shape): 7 production lines in a
  // new file, 1 added production line in app.ts, 2 test lines in a .test. file.
  writeFileSync(join(worktreePath, 'src', 'ported.ts'), PORTED_TS)
  writeFileSync(
    join(worktreePath, 'src', 'ported.test.ts'),
    'export const testValue = 1\nexport const testOther = 2\n',
  )
  writeFileSync(join(worktreePath, 'src', 'app.ts'), 'export const x = 1\nexport const y = 2\n')

  if (options.withOutcome !== false) {
    const runFolder = join(cacheDir, 'runs', portingRunId)
    mkdirSync(runFolder, { recursive: true })
    writeFileSync(
      join(runFolder, 'outcome.json'),
      `${JSON.stringify(
        {
          runId: portingRunId,
          itemId,
          agentId: 'agent-1',
          runnerName: 'claude',
          model: null,
          outcome: 'succeeded',
          worktreePath,
          branch: `port/F-001-${portingRunId}`,
          baseCommit,
          sourceCommit: null,
          agentCommitted: false,
          changedFiles: ['src/app.ts', 'src/ported.test.ts', 'src/ported.ts'],
          diffStat: '',
          targetDirty: false,
          targetStatus: [],
          sourceFiles: [],
          transcriptPath: join(runFolder, 'transcript.jsonl'),
          runFolder,
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
  }

  const stubDir = join(root, 'stubs')
  mkdirSync(stubDir, { recursive: true })
  return {
    root,
    registryDir,
    cacheDir,
    source,
    target,
    itemId,
    worktreePath,
    portingRunId,
    baseCommit,
    stubDir,
  }
}

function stubScript(s: Setup, name: string, body: string): string {
  const path = join(s.stubDir, name)
  writeFileSync(path, body)
  return path
}

function itemBytes(s: Setup): string {
  return readFileSync(join(s.registryDir, 'items', `${s.itemId}.json`), 'utf8')
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function entryOf(s: Setup) {
  return loadQueueRecord(s.registryDir).entries.find((entry) => entry.itemId === s.itemId)
}

describe('machine-generated proof (provePortedItem)', () => {
  it('runs the test argv in the worktree and returns passed checks with verifiable evidence and hand-counted leanness', async () => {
    const s = setup()
    const script = stubScript(
      s,
      'pass.cjs',
      "console.log('2 passed in 0.01s');\nconsole.log('# skipped 1')\n",
    )
    const argv = [process.execPath, script]
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: argv,
      runId: 'run-prove-1',
    })

    expect(result.outcome).toBe('passed')
    expect(result.exitCode).toBe(0)
    expect(result.skipped).toBe(1)
    expect(result.testsExecuted).toBe(true)
    expect(result.testsExecutedCount).toBe(2)
    expect(result.checksCount).toBe(2)
    expect(result.passedChecks).toBe(2)
    expect(result.portingRunId).toBe(s.portingRunId)
    expect(result.baseCommit).toBe(s.baseCommit)
    expect(result.headCommit).toBe(s.baseCommit)
    // Hand count: ported.ts 7 added + app.ts 1 added = 8 production; test file 2.
    expect(result.leanness).toEqual({
      singleUseHelpers: ['lonelyHelper'],
      productionLoc: 8,
      testLoc: 2,
    })

    const item = requirePortItem(s.registryDir, s.itemId)
    expect(item.proof?.behaviourChecks).toHaveLength(2)
    expect(item.proof?.behaviourChecks.every((check) => check.result === 'passed')).toBe(true)
    expect(item.proof?.behaviourChecks[0]?.name).toContain('hello-works')
    expect(item.proof?.behaviourChecks[0]?.kind).toBe('unit')
    // Tiers preserved from the accepted mapping, never invented here.
    expect(item.proof?.tiers).toHaveLength(4)
    expect(item.proof?.tiers[0]?.targetPointer).toBe('dst0')
    // The single-use helper is an unapproved breach, so derivation is blocked
    // on that alone even though every check passed.
    expect(result.card.column).toBe('blocked')
    expect(result.card.blockers.join(' ')).toContain('lonelyHelper')

    // Evidence: format, digest recomputed from the log bytes, log on disk.
    const evidence = item.proof?.behaviourChecks[0]?.evidence ?? ''
    expect(evidence).toContain(`porting test run run-prove-1: ${argv.join(' ')} exit 0`)
    expect(evidence).toContain('skipped:1')
    expect(evidence).toContain('tests:executed(2)')
    expect(evidence).toContain(`sha256:${result.evidenceDigest}`)
    expect(evidence).toContain('log:runs/run-prove-1/test-output.log')
    const logBytes = readFileSync(join(s.cacheDir, 'runs', 'run-prove-1', 'test-output.log'))
    expect(logBytes.toString('utf8')).toContain('2 passed')
    const recomputed = createHash('sha256')
      .update(`${argv.join(' ')}\nexit 0\nhead ${result.headCommit}\n`)
      .update(logBytes)
      .digest('hex')
    expect(recomputed).toBe(result.evidenceDigest)

    const events = readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')
    expect(events).toContain('porting.proofGenerated')
    expect(events).toContain('board.returned')
    expect(events).toContain('"outcome":"passed"')

    const jobs = new JobStore(join(s.cacheDir, 'graph.db'))
    try {
      const job = jobs.list().find((candidate) => candidate.type === 'prove')
      expect(job?.state).toBe('succeeded')
      expect(job?.startedBy).toBe('agent-1')
      expect(job?.runner).toBeNull()
    } finally {
      jobs.close()
    }
    expect(entryOf(s)?.state).toBe('assigned')
  })

  it('lands in being-checked once the single-use helper is actually used', async () => {
    const s = setup()
    const script = stubScript(s, 'pass.cjs', "console.log('2 passed')\n")
    await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-1',
    })
    writeFileSync(
      join(s.worktreePath, 'src', 'app.ts'),
      "import { lonelyHelper } from './ported.ts'\nexport const z = lonelyHelper()\n",
    )
    const second = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-2',
    })
    expect(second.leanness.singleUseHelpers).toEqual([])
    expect(second.card.column).toBe('being-checked')
    expect(deriveBoardState(requirePortItem(s.registryDir, s.itemId), entryOf(s)).column).toBe(
      'being-checked',
    )
  })

  it('records failed checks on a non-zero test exit and blocks the item (not done)', async () => {
    const s = setup()
    const script = stubScript(
      s,
      'fail.cjs',
      "console.log('1 failed, 1 passed');\nprocess.exit(3)\n",
    )
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-fail',
    })
    expect(result.outcome).toBe('failed')
    expect(result.exitCode).toBe(3)
    expect(result.passedChecks).toBe(0)
    expect(result.testsExecutedCount).toBe(2)
    const item = requirePortItem(s.registryDir, s.itemId)
    expect(item.proof?.behaviourChecks.every((check) => check.result === 'failed')).toBe(true)
    expect(item.proof?.behaviourChecks[0]?.evidence).toContain('exit 3')
    expect(result.card.column).toBe('blocked')
    expect(item.proof?.ownerConfirmation).toBeUndefined()
    const jobs = new JobStore(join(s.cacheDir, 'graph.db'))
    try {
      expect(jobs.list().find((candidate) => candidate.type === 'prove')?.state).toBe('failed')
    } finally {
      jobs.close()
    }
  })

  it('flags a vacuous exit 0 (no output) as tests:unknown, never claiming skipped 0', async () => {
    const s = setup()
    const script = stubScript(s, 'empty.cjs', '')
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-empty',
    })
    expect(result.outcome).toBe('passed')
    expect(result.testsExecuted).toBe(false)
    expect(result.testsExecutedCount).toBeNull()
    expect(result.skipped).toBeNull()
    const evidence = requirePortItem(s.registryDir, s.itemId).proof?.behaviourChecks[0]?.evidence
    expect(evidence).toContain('tests:unknown')
    expect(evidence).toContain('skipped:unknown')
    expect(evidence).not.toContain('skipped:0')
  })

  it('refuses an empty test command writing nothing (item byte-identical, no new run folder)', async () => {
    const s = setup()
    const before = sha256Hex(itemBytes(s))
    const runsBefore = existsSync(join(s.cacheDir, 'runs', 'run-prove-x'))
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [],
        runId: 'run-prove-x',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_NO_TEST_COMMAND' })
    expect(sha256Hex(itemBytes(s))).toBe(before)
    expect(existsSync(join(s.cacheDir, 'runs', 'run-prove-x'))).toBe(runsBefore)
  })

  it('refuses a missing test binary as unavailable, writing no proof', async () => {
    const s = setup()
    const before = sha256Hex(itemBytes(s))
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: ['definitely-missing-test-binary-150'],
        runId: 'run-prove-missing',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_TEST_BINARY_MISSING' })
    expect(sha256Hex(itemBytes(s))).toBe(before)
    expect(existsSync(join(s.cacheDir, 'runs', 'run-prove-missing'))).toBe(false)
  })

  it('refuses a non-holder and an unassigned item, writing nothing', async () => {
    const s = setup()
    const script = stubScript(s, 'pass.cjs', "console.log('2 passed')\n")
    const argv = [process.execPath, script]
    const before = sha256Hex(itemBytes(s))
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        agentId: 'someone-else',
        testCommand: argv,
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PORTING_NOT_HOLDER' })
    expect(sha256Hex(itemBytes(s))).toBe(before)

    releaseQueuedItem({ registryDir: s.registryDir, itemId: s.itemId, by: 'agent-1' })
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: argv,
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_QUEUE_NOT_ASSIGNED' })
    expect(sha256Hex(itemBytes(s))).toBe(before)
  })

  it('refuses when no successful porting outcome exists', async () => {
    const s = setup({ withOutcome: false })
    const script = stubScript(s, 'pass.cjs', "console.log('2 passed')\n")
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, script],
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_NO_PORTING_OUTCOME' })
  })

  it('plans a dry run writing nothing, naming holder, worktree, command and criteria count', async () => {
    const s = setup()
    const script = stubScript(s, 'pass.cjs', "console.log('2 passed')\n")
    const before = sha256Hex(itemBytes(s))
    const eventsPath = join(s.registryDir, 'events.jsonl')
    const eventsBefore = existsSync(eventsPath) ? readFileSync(eventsPath, 'utf8') : ''
    const plan = planProving({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      checkKind: 'integration',
      runId: 'run-prove-dry',
    })
    expect(plan.holderAgentId).toBe('agent-1')
    expect(plan.worktreePath).toBe(s.worktreePath)
    expect(plan.testCommand).toEqual([process.execPath, script])
    expect(plan.checkKind).toBe('integration')
    expect(plan.criteriaCount).toBe(2)
    expect(plan.portingRunId).toBe(s.portingRunId)
    expect(sha256Hex(itemBytes(s))).toBe(before)
    expect(existsSync(eventsPath) ? readFileSync(eventsPath, 'utf8') : '').toBe(eventsBefore)
    expect(existsSync(join(s.cacheDir, 'runs', 'run-prove-dry'))).toBe(false)
  })

  it('parses skipped and executed counts only from generic summaries', () => {
    expect(parseSkippedCount('# pass 3\n# fail 0\n# skipped 2\n')).toBe(2)
    expect(parseSkippedCount('2 passed, 1 skipped in 0.1s')).toBe(1)
    expect(parseSkippedCount('Tests: 1 skipped, 4 passed, 5 total')).toBe(1)
    expect(parseSkippedCount('1..3 # skip 1')).toBe(1)
    expect(parseSkippedCount('all green, output with no summary')).toBeNull()
    expect(parseSkippedCount('')).toBeNull()

    expect(parseExecutedCount('# pass 3\n# fail 1\n')).toBe(4)
    expect(parseExecutedCount('1..7\nok 1\n')).toBe(7)
    expect(parseExecutedCount('3 passed, 1 skipped')).toBe(3)
    expect(parseExecutedCount('Tests: 4 passed, 5 total')).toBe(4)
    expect(parseExecutedCount('')).toBeNull()
    expect(parseExecutedCount('some prose with no counts')).toBeNull()
  })
})
