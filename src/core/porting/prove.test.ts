import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { PortItem, ProofRecord } from '../../shared/contracts.ts'
import { verifiedProofFixture } from '../../testing/acceptance-fixture.ts'
import { disposeAbsorbedItem, recordAbsorption } from '../absorption/store.ts'
import { deriveBoardState } from '../board/derive.ts'
import { confirmItemDone } from '../board/store.ts'
import { JobStore } from '../jobs/store.ts'
import { proofDigest } from '../proof/digest.ts'
import {
  assignQueuedItem,
  enqueueItem,
  loadQueueRecord,
  releaseQueuedItem,
} from '../queue/store.ts'
import { findPortItem, requirePortItem, savePortItem } from '../registry/items.ts'
import { MAX_TIMEOUT_MS } from '../workspace/config.ts'
import {
  computeTreeHash,
  parseExecutedCount,
  parseSkippedCount,
  parseTestOutput,
  planProving,
  provePortedItem,
} from './prove.ts'
import { DEFAULT_COMMAND_TIMEOUT_MS } from './validation-contract.ts'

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
  'export const main = usedHelper() + usedHelper()',
  '',
].join('\n')

interface Setup {
  root: string
  configPath: string
  validationScript: string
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

function setup(
  options: {
    withOutcome?: boolean
    assigned?: boolean
    withoutProof?: boolean
    presetExceptions?: Array<{
      tier: 'tier0' | 'tier1' | 'tier2' | 'tier3'
      sourceBehaviour: string
      targetDifference: string
      reason: string
    }>
  } = {},
): Setup {
  const root = mkdtempSync(join(tmpdir(), 'atlas-prove-'))
  roots.push(root)
  const registryDir = join(root, 'registry')
  const cacheDir = join(root, '.atlas')
  const configPath = join(root, 'atlas.config.json')
  mkdirSync(join(registryDir, 'items'), { recursive: true })
  mkdirSync(cacheDir, { recursive: true })
  const source = join(root, 'agent-desk')
  const target = join(root, 'nexuus-bot')
  initRepo(source, { 'src/app.py': 'def hello(name):\n    return name\n' })
  initRepo(target, { 'src/app.ts': 'export const x = 1\n' })
  const baseCommit = git(target, 'rev-parse', 'HEAD')
  const stubDir = join(root, 'stubs')
  mkdirSync(stubDir, { recursive: true })
  const validationScript = join(stubDir, 'validate.cjs')
  writeFileSync(validationScript, "console.log('validate ok')\n")
  writeFileSync(
    configPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        repositories: [
          {
            name: 'agent-desk',
            path: 'agent-desk',
            role: 'source',
            github: { owner: 'acme', name: 'agent-desk' },
          },
          {
            name: 'nexuus-bot',
            path: 'nexuus-bot',
            role: 'target',
            github: { owner: 'acme', name: 'nexuus-bot' },
          },
        ],
        adapters: { substrate: 'graphify' },
        runner: 'hermes',
        porting: {
          authoritativeImplementation: {
            sources: { include: ['src/**/*.ts'], exclude: ['src/**/*.test.ts'] },
            validationCommands: [{ id: 'validate', argv: [process.execPath, validationScript] }],
            generatedArtifacts: [],
            runtimeTwins: { patterns: ['**/*.js'] },
            tests: { command: [process.execPath, validationScript] },
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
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
    ...(options.withoutProof === true
      ? {}
      : {
          proof: {
            behaviourChecks: [],
            tiers: [
              {
                tier: 'tier0' as const,
                outcome: 'matched' as const,
                sourcePointer: 'src0',
                targetPointer: 'dst0',
              },
              {
                tier: 'tier1' as const,
                outcome: 'matched' as const,
                sourcePointer: 'src1',
                targetPointer: 'dst1',
              },
              {
                tier: 'tier2' as const,
                outcome: 'matched' as const,
                sourcePointer: 'src2',
                targetPointer: 'dst2',
              },
              {
                tier: 'tier3' as const,
                outcome: 'matched' as const,
                sourcePointer: 'src3',
                targetPointer: 'dst3',
              },
            ],
            exceptions: options.presetExceptions ?? [],
          },
        }),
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

  return {
    root,
    configPath,
    validationScript,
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

const NODE_PASS_2 =
  "console.log('# pass 2');\nconsole.log('# fail 0');\nconsole.log('# skipped 0')\n"

function outcomePathOf(s: Setup): string {
  return join(s.cacheDir, 'runs', s.portingRunId, 'outcome.json')
}

function rewriteOutcome(s: Setup, patch: Record<string, unknown>): void {
  const parsed = JSON.parse(readFileSync(outcomePathOf(s), 'utf8')) as Record<string, unknown>
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete parsed[key]
    else parsed[key] = value
  }
  writeFileSync(outcomePathOf(s), `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
}

function writePorting(s: Setup, porting: unknown): void {
  const config = JSON.parse(readFileSync(s.configPath, 'utf8')) as Record<string, unknown>
  if (porting === undefined) delete config.porting
  else config.porting = porting
  writeFileSync(s.configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
}

interface PortingConfigFixture {
  authoritativeImplementation: {
    sources: { include: string[]; exclude?: string[] }
    validationCommands: Array<{ id?: string; argv: string[]; timeoutMs?: number }>
    generatedArtifacts?: Array<{
      id?: string
      sources: string[]
      artifacts: string[]
      reproduce: string[]
      timeoutMs?: number
    }>
    runtimeTwins?: { patterns: string[]; allow?: string[] }
    tests?: { command?: string[]; timeoutMs?: number }
  }
  testCommand?: string[]
  checkKind?: string
}

function currentPorting(s: Setup): PortingConfigFixture {
  const config = JSON.parse(readFileSync(s.configPath, 'utf8')) as {
    porting: PortingConfigFixture
  }
  return config.porting
}

function commitWorktree(s: Setup, message: string): string {
  git(s.worktreePath, 'add', '-A')
  git(s.worktreePath, 'commit', '-q', '-m', message)
  return git(s.worktreePath, 'rev-parse', 'HEAD')
}

function proveJobs(s: Setup) {
  const jobs = new JobStore(join(s.cacheDir, 'graph.db'))
  try {
    return jobs.list().filter((job) => job.type === 'prove')
  } finally {
    jobs.close()
  }
}

describe('machine-generated proof (provePortedItem)', () => {
  it('runs the test argv in the worktree and returns passed checks with verifiable evidence and hand-counted leanness', async () => {
    const s = setup()
    const script = stubScript(s, 'pass.cjs', NODE_PASS_2)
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
    expect(result.skipped).toBe(0)
    expect(result.testsExecuted).toBe(true)
    expect(result.testsExecutedCount).toBe(2)
    expect(result.checksCount).toBe(2)
    expect(result.passedChecks).toBe(2)
    expect(result.portingRunId).toBe(s.portingRunId)
    expect(result.baseCommit).toBe(s.baseCommit)
    expect(result.headCommit).toBe(s.baseCommit)
    // Hand count: ported.ts 7 added + app.ts 1 added = 8 production; test file 2.
    expect(result.leanness).toMatchObject({
      singleUseHelpers: ['lonelyHelper'],
      productionLoc: 8,
      testLoc: 2,
    })
    expect(result.leanness.normalized?.finalTree.authoredImplementation.files).toBe(2)
    expect(result.leanness.normalized?.finalTree.authoredImplementation.lines).toBe(9)
    expect(result.leanness.normalized?.finalTree.tests.files).toBe(1)
    expect(result.leanness.normalized?.finalTree.tests.lines).toBe(2)
    expect(result.leanness.normalized?.diffChurn.authoredImplementation).toEqual({
      added: 8,
      deleted: 0,
    })
    expect(result.leanness.normalized?.snapshot.headCommit).toBe(s.baseCommit)
    expect(result.leanness.normalized?.snapshot.treeHash).toBe(result.treeHash)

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
    expect(evidence).toContain('skipped:0')
    expect(evidence).toContain('tests:executed(2)')
    expect(evidence).toContain(`sha256:${result.evidenceDigest}`)
    expect(evidence).toContain('log:.atlas/runs/run-prove-1/test-output.log')
    const logBytes = readFileSync(join(s.cacheDir, 'runs', 'run-prove-1', 'test-output.log'))
    expect(logBytes.toString('utf8')).toContain('# pass 2')
    const recomputed = createHash('sha256')
      .update(`${JSON.stringify(argv)}\nexit 0\nhead ${result.headCommit}\n`)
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
    const script = stubScript(s, 'pass.cjs', NODE_PASS_2)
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
    expect(second.card.column).toBe('blocked')
    expect(second.card.proofBlockers).toContain('independent acceptance evidence is missing')
    expect(deriveBoardState(requirePortItem(s.registryDir, s.itemId), entryOf(s)).column).toBe(
      'blocked',
    )
  })

  it('records failed checks on a non-zero test exit and blocks the item (not done)', async () => {
    const s = setup()
    const script = stubScript(
      s,
      'fail.cjs',
      "console.log('===== 1 failed, 1 passed in 0.02s =====');\nprocess.exit(3)\n",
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

  it('blocks a vacuous exit 0 (no output): checks FAILED, owner cannot confirm done', async () => {
    const s = setup()
    const script = stubScript(s, 'empty.cjs', '')
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-empty',
    })
    expect(result.outcome).toBe('failed')
    expect(result.testsExecuted).toBe(false)
    expect(result.testsExecutedCount).toBeNull()
    expect(result.skipped).toBeNull()
    expect(result.failReasons.join(' ')).toContain('no executed tests parsed')
    expect(result.failReasons.join(' ')).toContain('skipped count unknown')
    const item = requirePortItem(s.registryDir, s.itemId)
    expect(item.proof?.behaviourChecks.every((check) => check.result === 'failed')).toBe(true)
    const evidence = item.proof?.behaviourChecks[0]?.evidence
    expect(evidence).toContain('tests:unknown')
    expect(evidence).toContain('skipped:unknown')
    expect(evidence).toContain('FAILED:')
    expect(evidence).not.toContain('skipped:0')
    expect(result.card.column).toBe('blocked')
    expect(() =>
      confirmItemDone({ registryDir: s.registryDir, itemId: s.itemId, by: 'owner' }),
    ).toThrow(expect.objectContaining({ code: 'ATLAS_BOARD_GATE_BLOCKED' }))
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
    expect(proveJobs(s)).toHaveLength(0)
  })

  it('parses skipped and executed counts only from anchored runner summaries', () => {
    // node:test summary lines; todo counts as skipped
    expect(parseExecutedCount('# pass 3\n# fail 1\n# skipped 2\n')).toBe(4)
    expect(parseSkippedCount('# pass 3\n# fail 1\n# skipped 2\n')).toBe(2)
    expect(parseSkippedCount('# pass 3\n# fail 0\n')).toBeNull()
    expect(parseSkippedCount('# pass 3\n# fail 0\n# todo 1\n')).toBe(1)
    expect(parseSkippedCount('# pass 3\n# fail 0\n# skipped 1\n# todo 2\n')).toBe(3)
    // Node spec reporter summary (default node --test output, ticket #169):
    // the complete anchored set, cross-checked against the tests total.
    const specAllPass =
      '✔ a test (1.2ms)\nℹ tests 25\nℹ suites 12\nℹ pass 25\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 205.1288\n'
    expect(parseExecutedCount(specAllPass)).toBe(25)
    expect(parseSkippedCount(specAllPass)).toBe(0)
    // Spec summary with failures: executed counts pass + fail.
    const specFailures = 'ℹ tests 4\nℹ pass 3\nℹ fail 1\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n'
    expect(parseExecutedCount(specFailures)).toBe(4)
    expect(parseSkippedCount(specFailures)).toBe(0)
    // Spec summary with skips (and a todo, which counts skipped).
    const specSkips = 'ℹ tests 5\nℹ pass 3\nℹ fail 0\nℹ skipped 1\nℹ todo 1\n'
    expect(parseExecutedCount(specSkips)).toBe(3)
    expect(parseSkippedCount(specSkips)).toBe(2)
    // Truncated or inconsistent spec summaries stay unknown, never manufactured.
    expect(parseExecutedCount('ℹ tests 25\nℹ pass 25\n')).toBeNull()
    expect(parseSkippedCount('ℹ tests 25\nℹ pass 25\n')).toBeNull()
    expect(parseExecutedCount('ℹ tests 9\nℹ pass 3\nℹ fail 0\nℹ skipped 0\n')).toBeNull()
    expect(parseSkippedCount('ℹ tests 9\nℹ pass 3\nℹ fail 0\nℹ skipped 0\n')).toBeNull()
    // Vitest Tests line (no colon); total in parens never used as executed
    expect(parseExecutedCount('Tests  3 passed (3)')).toBe(3)
    expect(parseSkippedCount('Tests  3 passed (3)')).toBe(0)
    expect(parseExecutedCount('Tests  1 failed | 2 passed (3)')).toBe(3)
    expect(parseSkippedCount('Tests  1 skipped | 2 passed (3)')).toBe(1)
    expect(parseSkippedCount('Tests  1 todo | 2 passed (3)')).toBe(1)
    // Jest structural Tests: line; total never used as executed, todo counts as skipped
    expect(parseExecutedCount('Tests:       1 skipped, 4 passed, 5 total')).toBe(4)
    expect(parseSkippedCount('Tests:       1 skipped, 4 passed, 5 total')).toBe(1)
    expect(parseExecutedCount('Tests:       4 passed, 4 total')).toBe(4)
    expect(parseSkippedCount('Tests:       4 passed, 4 total')).toBe(0)
    expect(parseSkippedCount('Tests:       2 passed, 1 todo, 3 total')).toBe(1)
    expect(
      parseExecutedCount('Test Suites: 2 passed, 2 total\nTests:       4 passed, 4 total'),
    ).toBe(4)
    // TAP ok/not ok lines; plans never used as executed; no SKIP directive means skipped 0
    expect(parseExecutedCount('ok 1 a\nok 2 b # SKIP later\nnot ok 3 c\n')).toBe(2)
    expect(parseSkippedCount('ok 1 a\nok 2 b # SKIP later\nnot ok 3 c\n')).toBe(1)
    expect(parseExecutedCount('1..7\nok 1 only\n')).toBe(1)
    expect(parseExecutedCount('1..7\n')).toBeNull()
    expect(parseSkippedCount('ok 1 a\nok 2 b\n')).toBe(0)
    // pytest summary anchored to the === line; unanchored timing text is not a summary
    expect(parseExecutedCount('===== 2 passed, 1 skipped in 0.1s =====')).toBe(2)
    expect(parseSkippedCount('===== 2 passed, 1 skipped in 0.1s =====')).toBe(1)
    expect(parseSkippedCount('===== 3 passed in 0.2s =====')).toBe(0)
    expect(parseExecutedCount('3 passed in 0.2s')).toBeNull()
    expect(parseTestOutput('===== 2 passed, 1 deselected in 0.1s =====').deselected).toBe(1)
    expect(parseTestOutput('===== 2 passed, 1 xfailed in 0.1s =====').xfailed).toBe(1)
    expect(parseExecutedCount('no summary line here')).toBeNull()
    // go test package lines, verbose test lines and SKIP lines; no SKIP line means skipped 0
    expect(
      parseExecutedCount('ok  \tpkg/a\t0.1s\nFAIL\tpkg/b\t0.2s\n--- SKIP: TestX (0.00s)\n'),
    ).toBe(2)
    expect(parseSkippedCount('ok  \tpkg/a\t0.1s\n--- SKIP: TestX (0.00s)\n')).toBe(1)
    expect(parseSkippedCount('ok  \tpkg/a\t0.1s\n')).toBe(0)
    expect(parseExecutedCount('--- PASS: TestA (0.00s)\nok  \tpkg/a\t0.1s\n')).toBe(2)
    expect(parseSkippedCount('--- PASS: TestA (0.00s)\nok  \tpkg/a\t0.1s\n')).toBe(0)
    // nothing parseable is unknown, never 0
    expect(parseSkippedCount('all green, output with no summary')).toBeNull()
    expect(parseExecutedCount('')).toBeNull()
    expect(parseSkippedCount('')).toBeNull()
  })

  it('fails closed on unsafe-integer counts and duplicate summaries (ticket #173)', () => {
    const huge = '9'.repeat(400)
    // Spec branch: a 400-digit count parses to Infinity and must not satisfy
    // the completeness equality (executed + skipped === tests).
    const specHuge = `ℹ tests ${huge}\nℹ pass ${huge}\nℹ fail 0\nℹ skipped 0\n`
    expect(parseExecutedCount(specHuge)).toBeNull()
    expect(parseSkippedCount(specHuge)).toBeNull()
    expect(parseTestOutput(specHuge)).toEqual({ executed: null, skipped: null })
    // A huge optional count alone also stays unknown.
    const specHugeTodo = `ℹ tests 3\nℹ pass 3\nℹ fail 0\nℹ skipped 0\nℹ todo ${huge}\n`
    expect(parseTestOutput(specHugeTodo)).toEqual({ executed: null, skipped: null })
    // TAP `#` branch shares the pattern and gets the same guard.
    const tapHuge = `# pass ${huge}\n# fail 0\n# skipped 0\n`
    expect(parseTestOutput(tapHuge)).toEqual({ executed: null, skipped: null })
    // Segment branches (Jest, pytest) reject unsafe segment counts too.
    expect(parseTestOutput(`Tests: ${huge} passed, ${huge} total`)).toEqual({
      executed: null,
      skipped: null,
    })
    expect(parseExecutedCount(`===== ${huge} passed in 0.1s =====`)).toBeNull()
    // Duplicate summary blocks fail closed to unknown, never first-wins:
    // two complete spec blocks, a repeated single spec name, and a repeated
    // TAP `# pass` line all stay unknown for both counts.
    const specBlock = 'ℹ tests 3\nℹ pass 3\nℹ fail 0\nℹ skipped 0\n'
    expect(parseTestOutput(`${specBlock}${specBlock}`)).toEqual({
      executed: null,
      skipped: null,
    })
    expect(parseTestOutput(`${specBlock}ℹ pass 3\n`)).toEqual({ executed: null, skipped: null })
    expect(parseTestOutput('# pass 3\n# pass 3\n# fail 0\n# skipped 0\n')).toEqual({
      executed: null,
      skipped: null,
    })
    // Sanity: the single-block forms still parse (guard is not over-broad).
    expect(parseTestOutput(specBlock)).toEqual({ executed: 3, skipped: 0 })
    expect(parseTestOutput('# pass 3\n# fail 0\n# skipped 0\n')).toEqual({
      executed: 3,
      skipped: 0,
    })
  })

  it('fails an all-skipped Jest run even at exit 0', async () => {
    const s = setup()
    const script = stubScript(
      s,
      'jest-skip.cjs',
      "console.log('Tests:       4 skipped, 4 total')\n",
    )
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-jestskip',
    })
    expect(result.outcome).toBe('failed')
    expect(result.exitCode).toBe(0)
    expect(result.skipped).toBe(4)
    expect(result.testsExecutedCount).toBe(0)
    expect(result.failReasons.join(' ')).toContain('4 test(s) skipped')
    expect(result.card.column).toBe('blocked')
  })

  it('fails an all-skipped TAP run even at exit 0', async () => {
    const s = setup()
    const script = stubScript(
      s,
      'tap-skip.cjs',
      "console.log('TAP version 13');\nconsole.log('ok 1 first # SKIP not today');\nconsole.log('ok 2 second # skip also not')\n",
    )
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-tapskip',
    })
    expect(result.outcome).toBe('failed')
    expect(result.skipped).toBe(2)
    expect(result.testsExecutedCount).toBe(0)
    expect(result.card.column).toBe('blocked')
  })

  it('refuses a committed outcome whose HEAD moved after porting recorded it', async () => {
    const s = setup()
    const head = commitWorktree(s, 'feat(ask): ported')
    rewriteOutcome(s, { agentCommitted: true, headCommit: head })
    writeFileSync(join(s.worktreePath, 'src', 'later.ts'), 'export const later = 1\n')
    commitWorktree(s, 'feat(ask): later work')
    const script = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, script],
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_WORKTREE_MISMATCH' })
  })

  it('refuses a committed outcome with no recorded headCommit', async () => {
    const s = setup()
    rewriteOutcome(s, { agentCommitted: true, headCommit: undefined })
    const script = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, script],
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_OUTCOME_INVALID' })
  })

  it('refuses an uncommitted outcome whose HEAD moved past the base', async () => {
    const s = setup()
    commitWorktree(s, 'feat(ask): someone committed')
    const script = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, script],
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_WORKTREE_MISMATCH' })
  })

  it('refuses a forged outcome pointing at the target main checkout, writing nothing', async () => {
    const s = setup()
    const before = sha256Hex(itemBytes(s))
    rewriteOutcome(s, { worktreePath: s.target })
    const script = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, script],
        runId: 'run-prove-forged',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_OUTCOME_INVALID' })
    expect(sha256Hex(itemBytes(s))).toBe(before)
    expect(existsSync(join(s.cacheDir, 'runs', 'run-prove-forged'))).toBe(false)
    expect(proveJobs(s)).toHaveLength(0)
  })

  it('refuses a malformed outcome.json coded, never a TypeError or SyntaxError', async () => {
    const s = setup()
    writeFileSync(outcomePathOf(s), '{not json at all\n')
    const script = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, script],
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_OUTCOME_INVALID' })
  })

  it('refuses when the worktree branch no longer matches the recorded branch', async () => {
    const s = setup()
    rewriteOutcome(s, { branch: 'port/some-other-branch' })
    const script = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, script],
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_WORKTREE_MISMATCH' })
  })

  it('selects the newest outcome by folder run id, not by JSON field order', async () => {
    const s = setup()
    const newerRunId = 'run-20261213T000002Z-zzz999'
    const newerWorktree = join(s.cacheDir, 'port-worktrees', `F-001-${newerRunId}`)
    git(s.target, 'worktree', 'add', '-b', `port/F-001-${newerRunId}`, newerWorktree, 'HEAD')
    writeFileSync(join(newerWorktree, 'src', 'newer.ts'), 'export const newer = 1\n')
    const newerFolder = join(s.cacheDir, 'runs', newerRunId)
    mkdirSync(newerFolder, { recursive: true })
    writeFileSync(
      join(newerFolder, 'outcome.json'),
      `${JSON.stringify(
        {
          runId: newerRunId,
          itemId: s.itemId,
          agentId: 'agent-1',
          runnerName: 'claude',
          model: null,
          outcome: 'succeeded',
          worktreePath: newerWorktree,
          branch: `port/F-001-${newerRunId}`,
          baseCommit: s.baseCommit,
          sourceCommit: null,
          agentCommitted: false,
          changedFiles: ['src/newer.ts'],
          diffStat: '',
          targetDirty: false,
          targetStatus: [],
          sourceFiles: [],
          transcriptPath: join(newerFolder, 'transcript.jsonl'),
          runFolder: newerFolder,
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    const script = stubScript(s, 'pass.cjs', NODE_PASS_2)
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-order',
    })
    expect(result.portingRunId).toBe(newerRunId)
    expect(result.worktreePath).toBe(newerWorktree)
    expect(result.outcome).toBe('passed')
  })

  it('stops on test timeout with a finalized job and no proof recorded', async () => {
    const s = setup()
    const script = stubScript(s, 'hang.cjs', 'setTimeout(() => {}, 60000)\n')
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, script],
        runId: 'run-prove-timeout',
        timeoutMs: 300,
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_TOOL_TIMEOUT' })
    const item = requirePortItem(s.registryDir, s.itemId)
    expect(item.proof?.behaviourChecks).toHaveLength(0)
    const jobs = proveJobs(s)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]?.state).toBe('failed')
    const events = readFileSync(join(s.registryDir, 'events.jsonl'), 'utf8')
    expect(events).toContain('porting.proofGenerated')
    expect(events).toContain('ATLAS_TOOL_TIMEOUT')
  })

  it('kills the test process tree on abort: heartbeat stops, no proof, job cancelled', async () => {
    const s = setup()
    const heartbeat = join(s.stubDir, 'heartbeat.txt')
    const script = stubScript(
      s,
      'heartbeat.cjs',
      "const fs = require('node:fs')\nfs.writeFileSync(process.argv[2], 'x')\nsetInterval(() => fs.appendFileSync(process.argv[2], 'x'), 50)\n",
    )
    const controller = new AbortController()
    const pending = provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script, heartbeat],
      runId: 'run-prove-abort',
      signal: controller.signal,
    })
    const deadline = Date.now() + 10000
    while (!existsSync(heartbeat) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    expect(existsSync(heartbeat)).toBe(true)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'ATLAS_RUN_CANCELLED' })
    const sizeAtAbort = readFileSync(heartbeat, 'utf8').length
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(readFileSync(heartbeat, 'utf8').length).toBe(sizeAtAbort)
    const item = requirePortItem(s.registryDir, s.itemId)
    expect(item.proof?.behaviourChecks).toHaveLength(0)
    const jobs = proveJobs(s)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]?.state).toBe('cancelled')
  })

  it('refuses when the test run mutates the proven tree, recording no proof', async () => {
    const s = setup()
    const before = sha256Hex(itemBytes(s))
    const script = stubScript(
      s,
      'mutate.cjs',
      "const fs = require('node:fs')\nconst path = require('node:path')\nfs.writeFileSync(path.join(process.cwd(), 'mutation.txt'), 'x')\nconsole.log('# pass 1');\nconsole.log('# fail 0');\nconsole.log('# skipped 0')\n",
    )
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, script],
        runId: 'run-prove-mutate',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_TREE_CHANGED' })
    expect(sha256Hex(itemBytes(s))).toBe(before)
    expect(proveJobs(s)[0]?.state).toBe('failed')
  })

  it('proves a 600-file worktree without a file-count refusal (git grep counting, ticket #158)', async () => {
    const s = setup()
    const bloatDir = join(s.worktreePath, 'src', 'bloat')
    mkdirSync(bloatDir, { recursive: true })
    for (let index = 0; index < 600; index += 1) {
      writeFileSync(join(bloatDir, `f${index}.ts`), `export const v${index} = ${index}\n`)
    }
    const sentinel = join(s.stubDir, 'sentinel.txt')
    const script = stubScript(
      s,
      'sentinel.cjs',
      "require('node:fs').writeFileSync(process.argv[2], 'ran')\nconsole.log('# pass 1');\nconsole.log('# fail 0');\nconsole.log('# skipped 0')\n",
    )
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script, sentinel],
      runId: 'run-prove-bound',
    })
    expect(result.outcome).toBe('passed')
    expect(existsSync(sentinel)).toBe(true)
    expect(result.leanness.productionLoc).toBeGreaterThan(600)
  })

  it('flags a helper used exactly once (declaration plus one call) and never a well-used one', async () => {
    const s = setup()
    const portedPath = join(s.worktreePath, 'src', 'ported.ts')
    writeFileSync(
      portedPath,
      `${readFileSync(portedPath, 'utf8')}export function oneCallHelper() {\n  return 3\n}\nexport const extra = oneCallHelper()\n`,
    )
    const script = stubScript(s, 'pass.cjs', NODE_PASS_2)
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-one-call',
    })
    expect(result.leanness.singleUseHelpers).toContain('oneCallHelper')
    expect(result.leanness.singleUseHelpers).toContain('lonelyHelper')
    expect(result.leanness.singleUseHelpers).not.toContain('usedHelper')
  })

  it('records FAILED checks on a zero diff, naming no changes ported (ticket #158)', async () => {
    const s = setup()
    rmSync(join(s.worktreePath, 'src', 'ported.ts'))
    rmSync(join(s.worktreePath, 'src', 'ported.test.ts'))
    writeFileSync(join(s.worktreePath, 'src', 'app.ts'), 'export const x = 1\n')
    const script = stubScript(s, 'pass.cjs', NODE_PASS_2)
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-zero-diff',
    })
    expect(result.outcome).toBe('failed')
    expect(result.leanness).toMatchObject({
      singleUseHelpers: [],
      productionLoc: 0,
      testLoc: 0,
    })
    expect(result.leanness.normalized?.diffChurn.total).toEqual({ added: 0, deleted: 0 })
    expect(result.leanness.normalized?.finalTree.authoredImplementation.lines).toBe(0)
    expect(result.failReasons.join(' ')).toContain('no changes ported (zero diff)')
    expect(result.passedChecks).toBe(0)
    const item = requirePortItem(s.registryDir, s.itemId)
    expect(item.proof?.behaviourChecks.every((check) => check.result === 'failed')).toBe(true)
    expect(item.proof?.behaviourChecks[0]?.evidence).toContain('no changes ported (zero diff)')
    expect(result.card.column).toBe('blocked')
  })

  it('refuses coded when the tree changed after porting recorded its hash, writing nothing', async () => {
    const s = setup()
    const recorded = computeTreeHash(s.worktreePath, s.baseCommit)
    expect(computeTreeHash(s.worktreePath, s.baseCommit)).toBe(recorded)
    rewriteOutcome(s, { treeHash: recorded })
    writeFileSync(
      join(s.worktreePath, 'src', 'app.ts'),
      'export const x = 1\nexport const y = 2\nexport const mutated = 3\n',
    )
    const before = sha256Hex(itemBytes(s))
    const script = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, script],
        runId: 'run-prove-tree-mismatch',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_TREE_CHANGED' })
    expect(sha256Hex(itemBytes(s))).toBe(before)
    expect(existsSync(join(s.cacheDir, 'runs', 'run-prove-tree-mismatch'))).toBe(false)
    expect(proveJobs(s)).toHaveLength(0)
  })

  it('proceeds on a legacy outcome without treeHash, recording the computed hash in evidence', async () => {
    const s = setup()
    const script = stubScript(s, 'pass.cjs', NODE_PASS_2)
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-legacy-tree',
    })
    expect(result.outcome).toBe('passed')
    expect(result.treeHash).toBe(computeTreeHash(s.worktreePath, s.baseCommit))
    const item = requirePortItem(s.registryDir, s.itemId)
    const evidence = item.proof?.behaviourChecks[0]?.evidence ?? ''
    expect(evidence).toContain(`tree:${result.treeHash}`)
    expect(evidence).toContain('legacy outcome without recorded treeHash')
    // Once recorded, the same hash binds the next proving run.
    rewriteOutcome(s, { treeHash: result.treeHash })
    const second = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-bound-tree',
    })
    expect(second.outcome).toBe('passed')
    expect(second.treeHash).toBe(result.treeHash)
  })

  it('passes a clean Vitest run (Tests line, no colon)', async () => {
    const s = setup()
    const script = stubScript(s, 'vitest.cjs', "console.log('Tests  2 passed (2)')\n")
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-vitest',
    })
    expect(result.outcome).toBe('passed')
    expect(result.testsExecutedCount).toBe(2)
    expect(result.skipped).toBe(0)
  })

  it('passes a clean TAP run with no SKIP directives', async () => {
    const s = setup()
    const script = stubScript(
      s,
      'tap.cjs',
      "console.log('TAP version 13');\nconsole.log('ok 1 first');\nconsole.log('ok 2 second')\n",
    )
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-tap-clean',
    })
    expect(result.outcome).toBe('passed')
    expect(result.testsExecutedCount).toBe(2)
    expect(result.skipped).toBe(0)
  })

  it('passes a clean go test run (package ok line, no SKIP line)', async () => {
    const s = setup()
    const script = stubScript(s, 'go.cjs', "console.log('ok  pkg/a 0.1s')\n")
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-go-clean',
    })
    expect(result.outcome).toBe('passed')
    expect(result.testsExecutedCount).toBe(1)
    expect(result.skipped).toBe(0)
  })

  it('blocks a Jest run with a todo test even at exit 0', async () => {
    const s = setup()
    const script = stubScript(
      s,
      'jest-todo.cjs',
      "console.log('Tests:       2 passed, 1 todo, 3 total')\n",
    )
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-jest-todo',
    })
    expect(result.outcome).toBe('failed')
    expect(result.skipped).toBe(1)
    expect(result.failReasons.join(' ')).toContain('1 test(s) skipped')
    expect(result.card.column).toBe('blocked')
  })

  it('blocks a pytest run with deselected tests even at exit 0', async () => {
    const s = setup()
    const script = stubScript(
      s,
      'pytest-desel.cjs',
      "console.log('===== 2 passed, 1 deselected in 0.10s =====')\n",
    )
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-pytest-desel',
    })
    expect(result.outcome).toBe('failed')
    expect(result.failReasons.join(' ')).toContain('1 test(s) deselected')
    expect(result.card.column).toBe('blocked')
  })

  it('blocks a pytest run with xfailed tests even at exit 0', async () => {
    const s = setup()
    const script = stubScript(
      s,
      'pytest-xfail.cjs',
      "console.log('===== 2 passed, 1 xfailed in 0.10s =====')\n",
    )
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-pytest-xfail',
    })
    expect(result.outcome).toBe('failed')
    expect(result.failReasons.join(' ')).toContain('1 test(s) xfailed')
    expect(result.card.column).toBe('blocked')
  })

  it('invents no tiers for a proof-less item: tiers and exceptions stay empty', async () => {
    const s = setup({ withoutProof: true })
    const script = stubScript(s, 'pass.cjs', NODE_PASS_2)
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-noproof',
    })
    expect(result.outcome).toBe('passed')
    const item = requirePortItem(s.registryDir, s.itemId)
    expect(item.proof?.tiers).toEqual([])
    expect(item.proof?.exceptions).toEqual([])
    expect(result.card.column).toBe('blocked')
  })

  it('preserves existing exceptions through the prove return without approver', async () => {
    const s = setup({
      presetExceptions: [
        {
          tier: 'tier2',
          sourceBehaviour: 'hello wording',
          targetDifference: 'target greeting wording',
          reason: 'target convention',
        },
      ],
    })
    const script = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-exc',
    })
    const item = requirePortItem(s.registryDir, s.itemId)
    expect(item.proof?.exceptions).toEqual([
      {
        tier: 'tier2',
        sourceBehaviour: 'hello wording',
        targetDifference: 'target greeting wording',
        reason: 'target convention',
      },
    ])
  })

  it('handles a non-ASCII untracked file through tree snapshots and leanness (issue #186)', async () => {
    const s = setup()
    writeFileSync(join(s.worktreePath, 'src', 'naïve.ts'), 'export const naive = 1\n')
    const script = stubScript(s, 'pass.cjs', NODE_PASS_2)
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, script],
      runId: 'run-prove-non-ascii',
    })
    expect(result.outcome).toBe('passed')
    expect(result.treeHash).toBe(computeTreeHash(s.worktreePath, s.baseCommit))
    expect(result.leanness.productionLoc).toBe(9)
  })
})

describe('authoritative implementation validation contract (issue #196)', () => {
  it('refuses new proof coded with a migration fix when the contract is missing', async () => {
    const s = setup()
    writePorting(s, undefined)
    const before = sha256Hex(itemBytes(s))
    const script = stubScript(s, 'pass.cjs', NODE_PASS_2)
    let caught: unknown
    try {
      await provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, script],
        runId: 'run-prove-no-contract',
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ code: 'ATLAS_PROVING_VALIDATION_CONFIG_MISSING' })
    expect((caught as Error & { fix?: string }).fix).toContain('authoritativeImplementation')
    expect(sha256Hex(itemBytes(s))).toBe(before)
    expect(existsSync(join(s.cacheDir, 'runs', 'run-prove-no-contract'))).toBe(false)
    expect(proveJobs(s)).toHaveLength(0)
    expect(() =>
      planProving({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, script],
      }),
    ).toThrow(expect.objectContaining({ code: 'ATLAS_PROVING_VALIDATION_CONFIG_MISSING' }))
  })

  it('runs validation argv in the worktree and binds revision, config and results into the proof', async () => {
    const s = setup()
    const ranPath = join(s.root, 'validation-ran.json')
    const validator = stubScript(
      s,
      'validator.cjs',
      "const fs = require('node:fs')\nfs.writeFileSync(process.argv[2], JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(3) }))\nconsole.log('validated')\n",
    )
    const contract = currentPorting(s).authoritativeImplementation
    writePorting(s, {
      authoritativeImplementation: {
        ...contract,
        validationCommands: [
          { id: 'check', argv: [process.execPath, validator, ranPath, '--strict'] },
        ],
      },
    })
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, pass],
      runId: 'run-prove-bind',
    })
    expect(result.outcome).toBe('passed')
    const ran = JSON.parse(readFileSync(ranPath, 'utf8')) as { cwd: string; argv: string[] }
    expect(ran.cwd).toBe(s.worktreePath)
    expect(ran.argv).toEqual(['--strict'])

    const item = requirePortItem(s.registryDir, s.itemId)
    const binding = item.proof?.authoritativeValidation
    expect(binding).toBeDefined()
    expect(binding?.contractVersion).toBe(1)
    expect(binding?.implementationRevision.portingRunId).toBe(s.portingRunId)
    expect(binding?.implementationRevision.baseCommit).toBe(s.baseCommit)
    expect(binding?.implementationRevision.headCommit).toBe(result.headCommit)
    expect(binding?.implementationRevision.treeHash).toBe(result.treeHash)
    expect(binding?.implementationRevision.authoritativeSourceCount).toBe(2)
    expect(binding?.implementationRevision.authoritativeSourceDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(binding?.configDigest).toBe(result.validationConfigDigest)
    expect(result.authoritativeValidation).toEqual(binding)
    expect(binding?.config.sources).toEqual({
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
    })
    expect(binding?.config.validationCommands).toHaveLength(1)
    expect(binding?.validationResults).toHaveLength(1)
    const validation = binding?.validationResults[0]
    expect(validation).toMatchObject({
      id: 'check',
      argv: [process.execPath, validator, ranPath, '--strict'],
      exitCode: 0,
      outcome: 'passed',
    })
    expect(validation?.startedAt).toBeTypeOf('string')
    expect(validation?.endedAt).toBeTypeOf('string')
    expect(validation?.durationMs).toBeGreaterThanOrEqual(0)
    expect(validation?.logPath).toMatch(
      /^\.atlas\/runs\/run-prove-bind\/validation-1-check-[0-9a-f]{8}\.log$/,
    )
    const logBytes = readFileSync(join(s.root, validation?.logPath as string))
    expect(validation?.logDigest).toBe(createHash('sha256').update(logBytes).digest('hex'))
    expect(logBytes.toString('utf8')).toContain('exit      0')
    expect(binding?.tests).toEqual({
      command: [process.execPath, pass],
      checkKind: 'unit',
    })
    expect(binding?.generatedArtifacts).toEqual([])
    // The binding hashes describe the exact post-validation content.
    expect(computeTreeHash(s.worktreePath, s.baseCommit)).toBe(
      binding?.implementationRevision.treeHash,
    )
    const sourceHashes = ['src/app.ts', 'src/ported.ts']
      .map((path) => ({
        path,
        sha256: createHash('sha256')
          .update(readFileSync(join(s.worktreePath, path)))
          .digest('hex'),
      }))
      .sort((a, b) => a.path.localeCompare(b.path))
    const sourceDigest = createHash('sha256')
      .update(JSON.stringify(sourceHashes), 'utf8')
      .digest('hex')
    expect(binding?.implementationRevision.authoritativeSourceDigest).toBe(sourceDigest)
  })

  it('refuses coded when a validation command exits non-zero, writing no proof', async () => {
    const s = setup()
    const validator = stubScript(
      s,
      'validator-fail.cjs',
      "console.error('authoritative check failed')\nprocess.exit(4)\n",
    )
    const contract = currentPorting(s).authoritativeImplementation
    writePorting(s, {
      authoritativeImplementation: {
        ...contract,
        validationCommands: [{ id: 'check', argv: [process.execPath, validator] }],
      },
    })
    const before = sha256Hex(itemBytes(s))
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-validation-fail',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_VALIDATION_FAILED' })
    expect(sha256Hex(itemBytes(s))).toBe(before)
    expect(requirePortItem(s.registryDir, s.itemId).proof?.authoritativeValidation).toBeUndefined()
    const validationLogDir = join(s.cacheDir, 'runs', 'run-prove-validation-fail')
    const failureLogName = readdirSync(validationLogDir).find(
      (name) => name.startsWith('validation-1-check-') && name.endsWith('.log'),
    )
    const log = readFileSync(join(validationLogDir, failureLogName as string), 'utf8')
    expect(log).toContain('exit      4')
    expect(log).toContain('authoritative check failed')
    expect(proveJobs(s)[0]?.state).toBe('failed')
  })

  it('refuses coded on validation timeout and missing validation binary', async () => {
    const s = setup()
    const hang = stubScript(s, 'validator-hang.cjs', 'setTimeout(() => {}, 60000)\n')
    const contract = currentPorting(s).authoritativeImplementation
    writePorting(s, {
      authoritativeImplementation: {
        ...contract,
        validationCommands: [{ id: 'slow', argv: [process.execPath, hang], timeoutMs: 250 }],
      },
    })
    const before = sha256Hex(itemBytes(s))
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-validation-timeout',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_VALIDATION_TIMEOUT' })
    expect(proveJobs(s)[0]?.state).toBe('failed')

    writePorting(s, {
      authoritativeImplementation: {
        ...contract,
        validationCommands: [{ id: 'missing', argv: ['definitely-missing-validation-196'] }],
      },
    })
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-validation-missing',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_VALIDATION_BINARY_MISSING' })
    expect(sha256Hex(itemBytes(s))).toBe(before)
    expect(existsSync(join(s.cacheDir, 'runs', 'run-prove-validation-missing'))).toBe(false)
  })

  it('refuses coded when the source selection matches no files (config mismatch)', async () => {
    const s = setup()
    const contract = currentPorting(s).authoritativeImplementation
    writePorting(s, {
      authoritativeImplementation: {
        ...contract,
        sources: { include: ['nowhere/**/*.zzz'] },
      },
    })
    const before = sha256Hex(itemBytes(s))
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-config-mismatch',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_VALIDATION_CONFIG_MISMATCH' })
    expect(sha256Hex(itemBytes(s))).toBe(before)
    expect(existsSync(join(s.cacheDir, 'runs', 'run-prove-config-mismatch'))).toBe(false)
  })

  it('passes declared generated artifacts that reproduce and binds their hashes and state', async () => {
    const s = setup()
    const artifactRel = 'dist/ported.out'
    const artifactAbsolute = join(s.worktreePath, artifactRel)
    mkdirSync(dirname(artifactAbsolute), { recursive: true })
    const sourceContent = readFileSync(join(s.worktreePath, 'src', 'ported.ts'), 'utf8')
    const expected = `GENERATED\n${sourceContent}`
    writeFileSync(artifactAbsolute, expected)
    const builder = stubScript(
      s,
      'build.cjs',
      "const fs = require('node:fs')\nconst path = require('node:path')\nconst source = fs.readFileSync(process.argv[2], 'utf8')\nfs.mkdirSync(path.dirname(process.argv[3]), { recursive: true })\nfs.writeFileSync(process.argv[3], 'GENERATED\\n' + source)\nconsole.log('built')\n",
    )
    const contract = currentPorting(s).authoritativeImplementation
    writePorting(s, {
      authoritativeImplementation: {
        ...contract,
        generatedArtifacts: [
          {
            id: 'runtime-build',
            sources: ['src/ported.ts'],
            artifacts: ['dist/**/*.out'],
            reproduce: [process.execPath, builder, 'src/ported.ts', artifactRel],
          },
        ],
      },
    })
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, pass],
      runId: 'run-prove-artifacts',
    })
    expect(result.outcome).toBe('passed')
    const binding = requirePortItem(s.registryDir, s.itemId).proof?.authoritativeValidation
    expect(binding?.generatedArtifacts).toHaveLength(1)
    const record = binding?.generatedArtifacts[0]
    expect(record?.id).toBe('runtime-build')
    expect(record?.state).toBe('reproduced')
    expect(record?.sources).toEqual([{ path: 'src/ported.ts', sha256: sha256Hex(sourceContent) }])
    expect(record?.artifacts).toEqual([{ path: artifactRel, sha256: sha256Hex(expected) }])
    expect(record?.reproduce).toEqual([process.execPath, builder, 'src/ported.ts', artifactRel])
  })

  it('refuses coded when a declared generated artifact is stale relative to its source', async () => {
    const s = setup()
    const artifactRel = 'dist/ported.out'
    const artifactAbsolute = join(s.worktreePath, artifactRel)
    mkdirSync(dirname(artifactAbsolute), { recursive: true })
    writeFileSync(artifactAbsolute, 'GENERATED\nstale content\n')
    const builder = stubScript(
      s,
      'build.cjs',
      "const fs = require('node:fs')\nconst path = require('node:path')\nconst source = fs.readFileSync(process.argv[2], 'utf8')\nfs.mkdirSync(path.dirname(process.argv[3]), { recursive: true })\nfs.writeFileSync(process.argv[3], 'GENERATED\\n' + source)\n",
    )
    const contract = currentPorting(s).authoritativeImplementation
    writePorting(s, {
      authoritativeImplementation: {
        ...contract,
        generatedArtifacts: [
          {
            id: 'runtime-build',
            sources: ['src/ported.ts'],
            artifacts: ['dist/**/*.out'],
            reproduce: [process.execPath, builder, 'src/ported.ts', artifactRel],
          },
        ],
      },
    })
    const before = sha256Hex(itemBytes(s))
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    let caught: unknown
    try {
      await provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-stale',
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ code: 'ATLAS_PROVING_GENERATED_ARTIFACT_STALE' })
    expect((caught as Error & { why?: string }).why).toContain('dist/ported.out')
    expect(sha256Hex(itemBytes(s))).toBe(before)
    expect(existsSync(join(s.cacheDir, 'runs', 'run-prove-stale'))).toBe(false)
  })

  it('refuses coded an undeclared hand-maintained same-stem runtime duplicate', async () => {
    const s = setup()
    writeFileSync(join(s.worktreePath, 'src', 'app.js'), 'module.exports = 1\n')
    const before = sha256Hex(itemBytes(s))
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    let caught: unknown
    try {
      await provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-duplicate',
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ code: 'ATLAS_PROVING_UNDECLARED_RUNTIME_DUPLICATE' })
    expect((caught as Error & { why?: string }).why).toContain('src/app.js')
    expect((caught as Error & { why?: string }).why).toContain('src/app.ts')
    expect(sha256Hex(itemBytes(s))).toBe(before)
    expect(existsSync(join(s.cacheDir, 'runs', 'run-prove-duplicate'))).toBe(false)
    expect(proveJobs(s)).toHaveLength(0)
  })

  it('validates a generic non-TypeScript target with config-only patterns', async () => {
    const s = setup()
    rmSync(join(s.worktreePath, 'src', 'ported.ts'))
    rmSync(join(s.worktreePath, 'src', 'ported.test.ts'))
    rmSync(join(s.worktreePath, 'src', 'app.ts'))
    writeFileSync(join(s.worktreePath, 'src', 'module.lang'), 'value = 1\n')
    const validator = stubScript(
      s,
      'lang-validator.cjs',
      "const fs = require('node:fs')\nconst path = require('node:path')\nconst content = fs.readFileSync(path.join(process.cwd(), 'src', 'module.lang'), 'utf8')\nif (!content.includes('value = 1')) process.exit(2)\nconsole.log('generic validation ok')\n",
    )
    const contract = currentPorting(s).authoritativeImplementation
    writePorting(s, {
      authoritativeImplementation: {
        ...contract,
        sources: { include: ['src/**/*.lang'] },
        validationCommands: [{ id: 'generic', argv: [process.execPath, validator] }],
      },
    })
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, pass],
      runId: 'run-prove-generic',
    })
    expect(result.outcome).toBe('passed')
    const binding = requirePortItem(s.registryDir, s.itemId).proof?.authoritativeValidation
    expect(binding?.implementationRevision.authoritativeSourceCount).toBe(1)
    expect(binding?.config.sources).toEqual({ include: ['src/**/*.lang'], exclude: [] })
  })

  it('refuses coded when an authoritative validation command mutates the proven tree', async () => {
    const s = setup()
    const validator = stubScript(
      s,
      'validator-mutates.cjs',
      "const fs = require('node:fs')\nfs.writeFileSync('generated-by-validation.txt', 'x')\nconsole.log('validated')\n",
    )
    const contract = currentPorting(s).authoritativeImplementation
    writePorting(s, {
      authoritativeImplementation: {
        ...contract,
        validationCommands: [{ id: 'mutator', argv: [process.execPath, validator] }],
      },
    })
    const before = sha256Hex(itemBytes(s))
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-validation-mutates',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_TREE_CHANGED' })
    expect(sha256Hex(itemBytes(s))).toBe(before)
  })

  it('refuses a validation command that rewrites an untracked file in place with identical status', async () => {
    const s = setup()
    const validator = stubScript(
      s,
      'validator-in-place.cjs',
      "const fs = require('node:fs')\nconst file = 'src/ported.ts'\nfs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('usedHelper', 'usedHelpeX'))\nconsole.log('validated')\n",
    )
    const contract = currentPorting(s).authoritativeImplementation
    writePorting(s, {
      authoritativeImplementation: {
        ...contract,
        validationCommands: [{ id: 'rewrite', argv: [process.execPath, validator] }],
      },
    })
    const before = sha256Hex(itemBytes(s))
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-in-place-mutation',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_TREE_CHANGED' })
    expect(sha256Hex(itemBytes(s))).toBe(before)
    expect(requirePortItem(s.registryDir, s.itemId).proof?.authoritativeValidation).toBeUndefined()
  })

  it('refuses ignored dist and test-path runtime duplicates', async () => {
    const s = setup()
    writeFileSync(join(s.worktreePath, '.gitignore'), 'dist/\ntests/\n')
    mkdirSync(join(s.worktreePath, 'dist'), { recursive: true })
    writeFileSync(join(s.worktreePath, 'dist', 'app.js'), 'module.exports = 1\n')
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    let caught: unknown
    try {
      await provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-ignored-duplicate',
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ code: 'ATLAS_PROVING_UNDECLARED_RUNTIME_DUPLICATE' })
    expect((caught as Error & { why?: string }).why).toContain('dist/app.js')

    rmSync(join(s.worktreePath, 'dist', 'app.js'))
    mkdirSync(join(s.worktreePath, 'tests'), { recursive: true })
    writeFileSync(join(s.worktreePath, 'tests', 'app.js'), 'module.exports = 1\n')
    caught = undefined
    try {
      await provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-test-duplicate',
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ code: 'ATLAS_PROVING_UNDECLARED_RUNTIME_DUPLICATE' })
    expect((caught as Error & { why?: string }).why).toContain('tests/app.js')
  })

  it('does not refuse unrelated same-stem documentation and honours runtimeTwins allow', async () => {
    const s = setup()
    mkdirSync(join(s.worktreePath, 'docs'), { recursive: true })
    writeFileSync(join(s.worktreePath, 'docs', 'app.md'), '# app docs\n')
    writeFileSync(join(s.worktreePath, 'src', 'app.html'), '<html></html>\n')
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    const first = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, pass],
      runId: 'run-prove-unrelated-stem',
    })
    expect(first.outcome).toBe('passed')

    const contract = currentPorting(s).authoritativeImplementation
    writePorting(s, {
      authoritativeImplementation: {
        ...contract,
        runtimeTwins: { patterns: ['**/*'], allow: ['docs/**', 'src/app.html'] },
      },
    })
    const second = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, pass],
      runId: 'run-prove-allow-stem',
    })
    expect(second.outcome).toBe('passed')
  })

  it('passes and hashes generated artifacts declared in an ignored directory', async () => {
    const s = setup()
    writeFileSync(join(s.worktreePath, '.gitignore'), 'dist/\n')
    const artifactRel = 'dist/ported.out'
    const artifactAbsolute = join(s.worktreePath, artifactRel)
    mkdirSync(dirname(artifactAbsolute), { recursive: true })
    const sourceContent = readFileSync(join(s.worktreePath, 'src', 'ported.ts'), 'utf8')
    const expected = `GENERATED\n${sourceContent}`
    writeFileSync(artifactAbsolute, expected)
    const builder = stubScript(
      s,
      'build.cjs',
      "const fs = require('node:fs')\nconst path = require('node:path')\nconst source = fs.readFileSync(process.argv[2], 'utf8')\nfs.mkdirSync(path.dirname(process.argv[3]), { recursive: true })\nfs.writeFileSync(process.argv[3], 'GENERATED\\n' + source)\n",
    )
    const contract = currentPorting(s).authoritativeImplementation
    writePorting(s, {
      authoritativeImplementation: {
        ...contract,
        generatedArtifacts: [
          {
            id: 'runtime-build',
            sources: ['src/ported.ts'],
            artifacts: ['dist/**/*.out'],
            reproduce: [process.execPath, builder, 'src/ported.ts', artifactRel],
          },
        ],
      },
    })
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, pass],
      runId: 'run-prove-ignored-artifact',
    })
    expect(result.outcome).toBe('passed')
    const record = requirePortItem(s.registryDir, s.itemId).proof?.authoritativeValidation
      ?.generatedArtifacts[0]
    expect(record?.artifacts).toEqual([{ path: artifactRel, sha256: sha256Hex(expected) }])
    expect(record?.timeoutMs).toBe(DEFAULT_COMMAND_TIMEOUT_MS)
  })

  it('refuses a stale generated artifact declared in an ignored directory', async () => {
    const s = setup()
    writeFileSync(join(s.worktreePath, '.gitignore'), 'dist/\n')
    const artifactRel = 'dist/ported.out'
    const artifactAbsolute = join(s.worktreePath, artifactRel)
    mkdirSync(dirname(artifactAbsolute), { recursive: true })
    writeFileSync(artifactAbsolute, 'GENERATED\nstale content\n')
    const builder = stubScript(
      s,
      'build.cjs',
      "const fs = require('node:fs')\nconst path = require('node:path')\nconst source = fs.readFileSync(process.argv[2], 'utf8')\nfs.mkdirSync(path.dirname(process.argv[3]), { recursive: true })\nfs.writeFileSync(process.argv[3], 'GENERATED\\n' + source)\n",
    )
    const contract = currentPorting(s).authoritativeImplementation
    writePorting(s, {
      authoritativeImplementation: {
        ...contract,
        generatedArtifacts: [
          {
            id: 'runtime-build',
            sources: ['src/ported.ts'],
            artifacts: ['dist/**/*.out'],
            reproduce: [process.execPath, builder, 'src/ported.ts', artifactRel],
          },
        ],
      },
    })
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-ignored-stale',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_GENERATED_ARTIFACT_STALE' })
  })

  it('refuses a symlink or junction escaping the worktree for authoritative content', async () => {
    const s = setup()
    const outside = join(s.root, 'outside-target')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'escape.ts'), 'export const escaped = 1\n')
    const link = join(s.worktreePath, 'src', 'linked')
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-symlink-escape',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_SYMLINK_ESCAPE' })
  })

  it('uses the configured timeout for a hanging reproduce command', async () => {
    const s = setup()
    writeFileSync(join(s.worktreePath, '.gitignore'), 'dist/\n')
    const artifactRel = 'dist/ported.out'
    const artifactAbsolute = join(s.worktreePath, artifactRel)
    mkdirSync(dirname(artifactAbsolute), { recursive: true })
    writeFileSync(artifactAbsolute, 'artifact\n')
    const hang = stubScript(s, 'build-hang.cjs', 'setTimeout(() => {}, 60000)\n')
    const contract = currentPorting(s).authoritativeImplementation
    writePorting(s, {
      authoritativeImplementation: {
        ...contract,
        generatedArtifacts: [
          {
            id: 'slow-build',
            sources: ['src/ported.ts'],
            artifacts: ['dist/**/*.out'],
            reproduce: [process.execPath, hang],
          },
        ],
        tests: { command: [process.execPath, s.validationScript], timeoutMs: 300 },
      },
    })
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-reproduce-timeout',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_GENERATED_ARTIFACT_TIMEOUT' })
  })

  it('keeps validation log paths unique for colliding sanitized ids', async () => {
    const s = setup()
    const validator = stubScript(s, 'validator-collide.cjs', "console.log('ok')\n")
    const contract = currentPorting(s).authoritativeImplementation
    writePorting(s, {
      authoritativeImplementation: {
        ...contract,
        validationCommands: [
          { id: 'a/b', argv: [process.execPath, validator] },
          { id: 'a-b', argv: [process.execPath, validator] },
        ],
      },
    })
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, pass],
      runId: 'run-prove-log-collision',
    })
    expect(result.outcome).toBe('passed')
    expect(result.validationResults).toHaveLength(2)
    const paths = result.validationResults.map((entry) => entry.logPath)
    expect(new Set(paths).size).toBe(2)
    for (const entry of result.validationResults) {
      const bytes = readFileSync(join(s.root, entry.logPath))
      expect(entry.logDigest).toBe(createHash('sha256').update(bytes).digest('hex'))
      expect(entry.logPath).toMatch(
        /^\.atlas\/runs\/run-prove-log-collision\/validation-[12]-(a-b)-[0-9a-f]{8}\.log$/,
      )
    }
  })

  it('derives duplicate candidates from brace and extglob artifact patterns without runtimeTwins', async () => {
    const s = setup()
    const artifactRel = 'dist/ported.js'
    const artifactAbsolute = join(s.worktreePath, artifactRel)
    mkdirSync(dirname(artifactAbsolute), { recursive: true })
    const sourceContent = readFileSync(join(s.worktreePath, 'src', 'ported.ts'), 'utf8')
    writeFileSync(artifactAbsolute, `GENERATED\n${sourceContent}`)
    const builder = stubScript(
      s,
      'build-brace.cjs',
      "const fs = require('node:fs')\nconst path = require('node:path')\nconst source = fs.readFileSync(process.argv[2], 'utf8')\nfs.mkdirSync(path.dirname(process.argv[3]), { recursive: true })\nfs.writeFileSync(process.argv[3], 'GENERATED\\n' + source)\n",
    )
    const contract = currentPorting(s).authoritativeImplementation
    const base = {
      sources: contract.sources,
      validationCommands: contract.validationCommands,
      tests: contract.tests,
    }
    writePorting(s, {
      authoritativeImplementation: {
        ...base,
        generatedArtifacts: [
          {
            id: 'brace-build',
            sources: ['src/ported.ts'],
            artifacts: ['dist/**/*.{js,cjs}'],
            reproduce: [process.execPath, builder, 'src/ported.ts', artifactRel],
          },
        ],
      },
    })
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    const first = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, pass],
      runId: 'run-prove-brace-fallback',
    })
    expect(first.outcome).toBe('passed')
    writeFileSync(join(s.worktreePath, 'src', 'app.js'), 'module.exports = 1\n')
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-brace-duplicate',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_UNDECLARED_RUNTIME_DUPLICATE' })

    rmSync(join(s.worktreePath, 'src', 'app.js'))
    writeFileSync(join(s.worktreePath, 'src', 'app.cjs'), 'module.exports = 1\n')
    writePorting(s, {
      authoritativeImplementation: {
        ...base,
        generatedArtifacts: [
          {
            id: 'extglob-build',
            sources: ['src/ported.ts'],
            artifacts: ['dist/**/*.@(js|cjs)'],
            reproduce: [process.execPath, builder, 'src/ported.ts', artifactRel],
          },
        ],
      },
    })
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-extglob-duplicate',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_UNDECLARED_RUNTIME_DUPLICATE' })
    rmSync(join(s.worktreePath, 'src', 'app.cjs'))
    const extglobPass = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, pass],
      runId: 'run-prove-extglob-pass',
    })
    expect(extglobPass.outcome).toBe('passed')
  })

  it('uses an extensionless artifact pattern fallback without flagging non-runtime assets', async () => {
    const s = setup()
    const artifactRel = 'dist/ported.out'
    const artifactAbsolute = join(s.worktreePath, artifactRel)
    mkdirSync(dirname(artifactAbsolute), { recursive: true })
    const sourceContent = readFileSync(join(s.worktreePath, 'src', 'ported.ts'), 'utf8')
    writeFileSync(artifactAbsolute, `GENERATED\n${sourceContent}`)
    const builder = stubScript(
      s,
      'build-any.cjs',
      "const fs = require('node:fs')\nconst path = require('node:path')\nconst source = fs.readFileSync(process.argv[2], 'utf8')\nfs.mkdirSync(path.dirname(process.argv[3]), { recursive: true })\nfs.writeFileSync(process.argv[3], 'GENERATED\\n' + source)\n",
    )
    const contract = currentPorting(s).authoritativeImplementation
    writePorting(s, {
      authoritativeImplementation: {
        sources: contract.sources,
        validationCommands: contract.validationCommands,
        generatedArtifacts: [
          {
            id: 'any-build',
            sources: ['src/ported.ts'],
            artifacts: ['dist/**/*'],
            reproduce: [process.execPath, builder, 'src/ported.ts', artifactRel],
          },
        ],
        tests: contract.tests,
      },
    })
    mkdirSync(join(s.worktreePath, 'docs'), { recursive: true })
    writeFileSync(join(s.worktreePath, 'docs', 'app.md'), '# app\n')
    writeFileSync(join(s.worktreePath, 'src', 'app.html'), '<html></html>\n')
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    const clean = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, pass],
      runId: 'run-prove-any-fallback-clean',
    })
    expect(clean.outcome).toBe('passed')
    writeFileSync(join(s.worktreePath, 'src', 'app.js'), 'module.exports = 1\n')
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-any-fallback-duplicate',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_UNDECLARED_RUNTIME_DUPLICATE' })
  })

  it('refuses a hand-maintained duplicate inside ignored node_modules', async () => {
    const s = setup()
    writeFileSync(join(s.worktreePath, '.gitignore'), 'node_modules/\n')
    mkdirSync(join(s.worktreePath, 'node_modules', 'local-pkg'), { recursive: true })
    writeFileSync(
      join(s.worktreePath, 'node_modules', 'local-pkg', 'app.js'),
      'module.exports = 1\n',
    )
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    let caught: unknown
    try {
      await provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-node-modules-duplicate',
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({ code: 'ATLAS_PROVING_UNDECLARED_RUNTIME_DUPLICATE' })
    expect((caught as Error & { why?: string }).why).toContain('node_modules/local-pkg/app.js')
  })

  it('includes contract-selected node_modules sources and generated artifacts', async () => {
    const s = setup()
    writeFileSync(join(s.worktreePath, '.gitignore'), 'node_modules/\n')
    mkdirSync(join(s.worktreePath, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(
      join(s.worktreePath, 'node_modules', 'pkg', 'extra.ts'),
      'export const extra = 1\n',
    )
    const artifactRel = 'node_modules/gen/generated.out'
    const artifactAbsolute = join(s.worktreePath, artifactRel)
    mkdirSync(dirname(artifactAbsolute), { recursive: true })
    const sourceContent = readFileSync(join(s.worktreePath, 'src', 'ported.ts'), 'utf8')
    writeFileSync(artifactAbsolute, `GENERATED\n${sourceContent}`)
    const builder = stubScript(
      s,
      'build-node-modules.cjs',
      "const fs = require('node:fs')\nconst path = require('node:path')\nconst source = fs.readFileSync(process.argv[2], 'utf8')\nfs.mkdirSync(path.dirname(process.argv[3]), { recursive: true })\nfs.writeFileSync(process.argv[3], 'GENERATED\\n' + source)\n",
    )
    const contract = currentPorting(s).authoritativeImplementation
    writePorting(s, {
      authoritativeImplementation: {
        ...contract,
        sources: { include: ['**/*.ts'], exclude: ['**/*.test.ts'] },
        generatedArtifacts: [
          {
            id: 'node-modules-build',
            sources: ['src/ported.ts'],
            artifacts: ['node_modules/gen/**/*.out'],
            reproduce: [process.execPath, builder, 'src/ported.ts', artifactRel],
          },
        ],
      },
    })
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, pass],
      runId: 'run-prove-node-modules-selected',
    })
    expect(result.outcome).toBe('passed')
    const binding = requirePortItem(s.registryDir, s.itemId).proof?.authoritativeValidation
    expect(binding?.implementationRevision.authoritativeSourceCount).toBe(3)
    expect(binding?.generatedArtifacts[0]?.artifacts).toEqual([
      { path: artifactRel, sha256: sha256Hex(`GENERATED\n${sourceContent}`) },
    ])
  })

  it('refuses an escaping junction or symlink named node_modules', async () => {
    const s = setup()
    const outside = join(s.root, 'outside-node-modules')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'package.json'), '{}\n')
    symlinkSync(
      outside,
      join(s.worktreePath, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-node-modules-escape',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_SYMLINK_ESCAPE' })
  })

  it('refuses an internal directory symlink explicitly', async () => {
    const s = setup()
    symlinkSync(
      join(s.worktreePath, 'src'),
      join(s.worktreePath, 'src', 'linked'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        runId: 'run-prove-internal-symlink',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_SYMLINK_UNSUPPORTED' })
  })

  it('refuses a direct core timeout above the Node timer bound', async () => {
    const s = setup()
    const before = sha256Hex(itemBytes(s))
    const pass = stubScript(s, 'pass.cjs', NODE_PASS_2)
    await expect(
      provePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        testCommand: [process.execPath, pass],
        timeoutMs: MAX_TIMEOUT_MS + 1,
        runId: 'run-prove-timeout-bound',
      }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_VALIDATION_CONFIG_MISMATCH' })
    expect(sha256Hex(itemBytes(s))).toBe(before)
    expect(existsSync(join(s.cacheDir, 'runs', 'run-prove-timeout-bound'))).toBe(false)
  })

  it('keeps the return card blocked when a disposed absorption loses its supporting proof context', async () => {
    const s = setup()
    const absorbingBase: PortItem = {
      schemaVersion: 1,
      id: 'F-002',
      title: 'Absorbing item',
      area: 'Ask',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/src/absorb.py'],
      links: [],
      tickets: [],
      criteria: {
        revision: 1,
        entries: [
          {
            id: 'A-1',
            tier: 'tier2',
            currentBehaviour: 'greets by name',
            expectedBehaviour: 'greets by name',
            evidence: ['agent-desk:File/src/app.py'],
          },
          {
            id: 'A-2',
            tier: 'tier3',
            currentBehaviour: 'empty name preserved',
            expectedBehaviour: 'empty name preserved',
            evidence: ['agent-desk:File/src/app.py'],
          },
        ],
        advisorNotes: [],
        approval: { revision: 1, by: 'owner', at: ISO },
      },
    }
    const absorbingProof = verifiedProofFixture(
      s.registryDir,
      absorbingBase,
      {
        behaviourChecks: [
          { kind: 'unit', name: 'absorb check', result: 'passed', evidence: 'pr-absorb output' },
        ],
        tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
          tier,
          outcome: 'matched' as const,
          sourcePointer: 'agent-desk:' + tier,
          targetPointer: 'nexuus-bot:' + tier,
        })),
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 0 },
      },
      { criteriaRevision: 1, criteria: ['A-1', 'A-2'] },
    )
    savePortItem(s.registryDir, { ...absorbingBase, proof: absorbingProof })
    const implementation = (absorbingProof as ProofRecord).authoritativeValidation
      ?.implementationRevision
    if (implementation === undefined) throw new Error('no binding')
    recordAbsorption({
      registryDir: s.registryDir,
      itemId: 'F-001',
      absorbingItemId: 'F-002',
      targetRevision: {
        portingRunId: implementation.portingRunId,
        branch: implementation.branch,
        baseCommit: implementation.baseCommit,
        headCommit: implementation.headCommit,
        treeHash: implementation.treeHash,
      },
      proofDigest: proofDigest(absorbingProof),
      criteria: [
        {
          criterionId: 'hello-works',
          coveredBy: [
            { criterionId: 'A-1', checkNames: ['absorb check'], evidence: ['pr-absorb output'] },
          ],
        },
        {
          criterionId: 'hello-empty',
          coveredBy: [
            { criterionId: 'A-2', checkNames: ['absorb check'], evidence: ['pr-absorb output'] },
          ],
        },
      ],
      decisionRef: 'shared:Decision/adr-a',
      by: 'owner',
      now: () => new Date(ISO),
    })
    disposeAbsorbedItem({
      registryDir: s.registryDir,
      itemId: 'F-001',
      decisionRef: 'shared:Decision/adr-d',
      by: 'owner',
      now: () => new Date(ISO),
    })
    expect(findPortItem(s.registryDir, 'F-001')?.absorbedBy?.disposition).toBeDefined()
    writeFileSync(
      join(s.registryDir, 'acceptance', 'suites', 'SUITE-1', 'v1', 'files', 'case.cjs'),
      'process.exit(1)',
    )
    const pass = stubScript(s, 'pass-absorption.cjs', NODE_PASS_2)
    const result = await provePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      testCommand: [process.execPath, pass],
      runId: 'run-prove-absorption-invalidated',
    })
    expect(result.outcome).toBe('passed')
    expect(result.card.column).toBe('blocked')
    expect(result.card.status).not.toBe('skipped')
    expect(result.card.absorptionBlockers.length).toBeGreaterThan(0)
  })
})
