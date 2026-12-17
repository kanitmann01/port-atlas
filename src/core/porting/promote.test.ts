import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { authoritativeValidationFixture } from '../../testing/acceptance-fixture.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { addIdentity, ensureIdentityStore, setWorkspaceClassification } from '../identity/store.ts'
import { JobStore } from '../jobs/store.ts'
import {
  assignQueuedItem,
  enqueueItem,
  loadQueueRecord,
  loadQueueRecordForActor,
  previewHandOff,
  releaseQueuedItem,
} from '../queue/store.ts'
import { requirePortItem, savePortItem } from '../registry/items.ts'
import { planPromotion, promotePortedItem } from './promote.ts'
import { computeTreeHash } from './prove.ts'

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
  validation?:
    | {
        validatorCredential: string
        agentCredential: string
      }
    | undefined
}

function passedProof() {
  return {
    behaviourChecks: [
      {
        kind: 'unit' as const,
        name: 'hello-works hello greets by name',
        result: 'passed' as const,
        evidence: 'porting test run run-prove-1: exit 0 skipped:0 tests:executed(1)',
      },
    ],
    tiers: [],
    exceptions: [],
  }
}

function failedProof() {
  return {
    behaviourChecks: [
      {
        kind: 'unit' as const,
        name: 'hello-works hello greets by name',
        result: 'failed' as const,
        evidence: 'porting test run run-prove-1: exit 2 FAILED: test exit 2',
      },
    ],
    tiers: [],
    exceptions: [],
  }
}

function setup(
  options: {
    proof?: ReturnType<typeof passedProof> | ReturnType<typeof failedProof> | undefined
    dirty?: boolean
    validation?: boolean
  } = {},
): Setup {
  const root = mkdtempSync(join(tmpdir(), 'atlas-promote-'))
  roots.push(root)
  const registryDir = join(root, 'registry')
  const cacheDir = join(root, '.atlas')
  mkdirSync(join(registryDir, 'items'), { recursive: true })
  mkdirSync(cacheDir, { recursive: true })
  let validation: Setup['validation']
  if (options.validation === true) {
    const ensured = ensureIdentityStore(registryDir)
    if (ensured.ownerCredential === undefined) throw new Error('missing owner credential')
    const validator = addIdentity({
      registryDir,
      credential: ensured.ownerCredential,
      id: 'validator',
      kind: 'validation',
    })
    const agent = addIdentity({
      registryDir,
      credential: ensured.ownerCredential,
      id: 'agent-1',
      kind: 'agent',
    })
    setWorkspaceClassification(registryDir, 'validation', ensured.ownerCredential)
    validation = {
      validatorCredential: validator.credential,
      agentCredential: agent.credential,
    }
  }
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
      ],
      advisorNotes: [],
      approval: { revision: 1, by: 'owner', at: ISO },
    },
    ...(options.proof === null
      ? {}
      : {
          proof:
            validation === undefined
              ? (options.proof ?? passedProof())
              : {
                  ...(options.proof ?? passedProof()),
                  authoritativeValidation: authoritativeValidationFixture({
                    baseCommit,
                    headCommit: baseCommit,
                  }),
                },
        }),
  })
  enqueueItem({
    registryDir,
    itemId,
    ...(validation === undefined ? {} : { identity: 'validator' }),
  })
  assignQueuedItem({
    registryDir,
    itemId,
    agentId: 'agent-1',
    targetPath: target,
    sourcePath: source,
    ...(validation === undefined ? {} : { identity: 'validator', concurrencyLimit: 2 }),
  })

  const portingRunId = 'run-20261213T000000Z-abc123'
  const worktreePath = join(cacheDir, 'port-worktrees', `F-001-${portingRunId}`)
  git(target, 'worktree', 'add', '-b', `port/F-001-${portingRunId}`, worktreePath, 'HEAD')
  if (options.dirty !== false) {
    writeFileSync(
      join(worktreePath, 'src', 'ported.ts'),
      'export function greet() {\n  return 1\n}\n',
    )
    writeFileSync(join(worktreePath, 'src', 'app.ts'), 'export const x = 1\nexport const y = 2\n')
  }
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
        changedFiles: ['src/app.ts', 'src/ported.ts'],
        diffStat: '',
        targetDirty: false,
        targetStatus: [],
        sourceFiles: [],
        transcriptPath: join(runFolder, 'transcript.jsonl'),
        runFolder,
        ...(validation === undefined ? {} : { validationOnly: true }),
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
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
    validation,
  }
}

interface ExtraValidationItem {
  itemId: string
  runId: string
  branch: string
  worktreePath: string
  baseCommit: string
}

function addValidationItem(
  s: Setup,
  itemId: string,
  file: string,
  content: string,
): ExtraValidationItem {
  const baseCommit = git(s.target, 'rev-parse', 'HEAD')
  savePortItem(s.registryDir, {
    schemaVersion: 1,
    id: itemId,
    title: `Port ${itemId}`,
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: [`agent-desk:File/src/${itemId}.py`],
    links: [],
    tickets: [],
    criteria: {
      revision: 1,
      entries: [
        {
          id: `${itemId.toLowerCase()}-works`,
          tier: 'tier2',
          currentBehaviour: `${itemId} works`,
          expectedBehaviour: `${itemId} works`,
          evidence: [`agent-desk:File/src/${itemId}.py`],
        },
      ],
      advisorNotes: [],
      approval: { revision: 1, by: 'owner', at: ISO },
    },
    proof: {
      ...passedProof(),
      authoritativeValidation: authoritativeValidationFixture({
        baseCommit,
        headCommit: baseCommit,
      }),
    },
  })
  enqueueItem({ registryDir: s.registryDir, itemId, identity: 'validator' })
  assignQueuedItem({
    registryDir: s.registryDir,
    itemId,
    identity: 'validator',
    agentId: 'agent-1',
    targetPath: s.target,
    sourcePath: s.source,
    concurrencyLimit: 2,
  })
  const runId = `run-20261213T000001Z-${itemId.toLowerCase()}`
  const branch = `port/${itemId}-${runId}`
  const worktreePath = join(s.cacheDir, 'port-worktrees', `${itemId}-${runId}`)
  git(s.target, 'worktree', 'add', '-b', branch, worktreePath, baseCommit)
  const targetFile = join(worktreePath, ...file.split('/'))
  mkdirSync(dirname(targetFile), { recursive: true })
  writeFileSync(targetFile, content)
  const runFolder = join(s.cacheDir, 'runs', runId)
  mkdirSync(runFolder, { recursive: true })
  writeFileSync(
    join(runFolder, 'outcome.json'),
    `${JSON.stringify(
      {
        runId,
        itemId,
        agentId: 'agent-1',
        runnerName: 'claude',
        model: null,
        outcome: 'succeeded',
        worktreePath,
        branch,
        baseCommit,
        sourceCommit: null,
        agentCommitted: false,
        changedFiles: [file],
        diffStat: '',
        targetDirty: false,
        targetStatus: [],
        sourceFiles: [],
        transcriptPath: join(runFolder, 'transcript.jsonl'),
        runFolder,
        ...(s.validation === undefined ? {} : { validationOnly: true }),
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  return { itemId, runId, branch, worktreePath, baseCommit }
}

function validationPointer(s: Setup): string {
  const path = join(s.cacheDir, 'validation-target.json')
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { head: string }
  return parsed.head
}

function promoteJobs(s: Setup) {
  const jobs = new JobStore(join(s.cacheDir, 'graph.db'))
  try {
    return jobs.list().filter((job) => job.type === 'promote')
  } finally {
    jobs.close()
  }
}

/**
 * Reassign the item during promotion's commit (issue #186): a git hook
 * rewrites the queue record right after the worktree commit, before the
 * post-merge holder-scoped release check runs. The hook lives in the
 * throwaway repository's common hooks folder and mutates only its own
 * queue file.
 */
function reassignDuringCommit(s: Setup): void {
  const queuePath = join(s.registryDir, 'queue.json').replace(/\\/g, '/')
  const scriptPath = join(s.root, 'reassign-during-commit.cjs').replace(/\\/g, '/')
  writeFileSync(
    scriptPath,
    [
      "const fs = require('node:fs')",
      `const queuePath = ${JSON.stringify(queuePath)}`,
      "const record = JSON.parse(fs.readFileSync(queuePath, 'utf8'))",
      'for (const entry of record.entries) {',
      `  if (entry.itemId === ${JSON.stringify(s.itemId)} && entry.assignment) entry.assignment.agentId = 'agent-2'`,
      '}',
      "fs.writeFileSync(queuePath, JSON.stringify(record, null, 2) + '\\n')",
      '',
    ].join('\n'),
  )
  const commonDir = resolve(s.target, git(s.target, 'rev-parse', '--git-common-dir'))
  const hooksDir = join(commonDir, 'hooks')
  mkdirSync(hooksDir, { recursive: true })
  const hookPath = join(hooksDir, 'post-commit')
  const nodePath = process.execPath.replace(/\\/g, '/')
  writeFileSync(hookPath, `#!/bin/sh\n"${nodePath}" "${scriptPath}"\n`)
  chmodSync(hookPath, 0o755)
}

function eventsText(s: Setup): string {
  const path = join(s.registryDir, 'events.jsonl')
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

function entryOf(s: Setup) {
  return loadQueueRecord(s.registryDir).entries.find((entry) => entry.itemId === s.itemId)
}

function refusalCode(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    if (error instanceof AtlasError) return error.code
    throw error
  }
  throw new Error('expected a coded refusal, but the call succeeded')
}

describe('governed promotion (promotePortedItem)', () => {
  it('commits the proven diff on the port branch and fast-forwards the target HEAD', () => {
    const s = setup()
    const sourceHeadBefore = git(s.source, 'rev-parse', 'HEAD')
    const sourceStatusBefore = git(s.source, 'status', '--porcelain', '--untracked-files=all')
    const result = promotePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
    })

    expect(result.commit).not.toBe(s.baseCommit)
    expect(result.targetHeadBefore).toBe(s.baseCommit)
    expect(result.targetHeadAfter).toBe(result.commit)
    expect(result.committedByPromote).toBe(true)
    expect(result.changedFiles).toEqual(['src/app.ts', 'src/ported.ts'])
    // Target HEAD fast-forwarded to the promotion commit; the file landed.
    expect(git(s.target, 'rev-parse', 'HEAD')).toBe(result.commit)
    expect(readFileSync(join(s.target, 'src', 'ported.ts'), 'utf8')).toContain('greet')
    // Commit sits on the port branch, conventional subject naming item, body naming run and branch.
    expect(git(s.worktreePath, 'rev-parse', 'HEAD')).toBe(result.commit)
    expect(git(s.worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(result.branch)
    const log = git(s.target, 'log', '-1', '--format=%s%n%b')
    expect(log).toContain('feat: port Port hello (F-001)')
    expect(log).toContain(`Porting run: ${s.portingRunId}`)
    expect(log).toContain(`Branch: ${result.branch}`)
    // Worktree is clean and left in place; source untouched.
    expect(git(s.worktreePath, 'status', '--porcelain', '--untracked-files=all')).toBe('')
    expect(git(s.source, 'rev-parse', 'HEAD')).toBe(sourceHeadBefore)
    expect(git(s.source, 'status', '--porcelain', '--untracked-files=all')).toBe(sourceStatusBefore)
    // Event and job recorded.
    expect(eventsText(s)).toContain('porting.promoted')
    expect(eventsText(s)).toContain(result.commit)
    // Terminal transition releases the holder through the product (ticket #178).
    expect(result.queueReleased).toBe(true)
    expect(result.skippedQueueRelease).toBeUndefined()
    expect('skippedQueueRelease' in result).toBe(false)
    expect(entryOf(s)?.state).toBe('waiting')
    expect(entryOf(s)?.assignment).toBeUndefined()
    expect(eventsText(s)).toContain('queue.released')
    const jobs = promoteJobs(s)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]?.state).toBe('succeeded')
    expect(jobs[0]?.startedBy).toBe('agent-1')
  })

  it('planPromotion is read-only: no commit, no event, no job, no target change', () => {
    const s = setup()
    const eventsBefore = eventsText(s)
    const plan = planPromotion({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
    })
    expect(plan.itemId).toBe(s.itemId)
    expect(plan.branch).toBe(`port/F-001-${s.portingRunId}`)
    expect(plan.baseCommit).toBe(s.baseCommit)
    expect(plan.targetHead).toBe(s.baseCommit)
    expect(plan.changedFiles).toEqual(expect.arrayContaining(['src/app.ts', 'src/ported.ts']))
    expect(plan.status.length).toBeGreaterThan(0)
    expect(git(s.worktreePath, 'rev-parse', 'HEAD')).toBe(s.baseCommit)
    expect(git(s.target, 'rev-parse', 'HEAD')).toBe(s.baseCommit)
    expect(eventsText(s)).toBe(eventsBefore)
    expect(promoteJobs(s)).toHaveLength(0)
  })

  it('refuses a clean worktree with nothing to promote and makes no commit', () => {
    const s = setup({ dirty: false })
    const code = refusalCode(() =>
      promotePortedItem({ registryDir: s.registryDir, cacheDir: s.cacheDir, itemId: s.itemId }),
    )
    expect(code).toBe(ATLAS_CODES.portingNothingToPromote)
    expect(git(s.worktreePath, 'rev-parse', 'HEAD')).toBe(s.baseCommit)
    expect(git(s.target, 'rev-parse', 'HEAD')).toBe(s.baseCommit)
    expect(promoteJobs(s)).toHaveLength(0)
    expect(eventsText(s)).not.toContain('porting.promoted')
    // A failed promotion keeps the assignment for retry (ticket #178).
    expect(entryOf(s)?.state).toBe('assigned')
    expect(entryOf(s)?.assignment?.agentId).toBe('agent-1')
    expect(eventsText(s)).not.toContain('queue.released')
  })

  it('refuses an unproven item (failed checks, and no checks at all) writing nothing', () => {
    const failed = setup({ proof: failedProof() })
    expect(
      refusalCode(() =>
        promotePortedItem({
          registryDir: failed.registryDir,
          cacheDir: failed.cacheDir,
          itemId: failed.itemId,
        }),
      ),
    ).toBe(ATLAS_CODES.portingNotProven)
    expect(git(failed.target, 'rev-parse', 'HEAD')).toBe(failed.baseCommit)
    expect(git(failed.worktreePath, 'rev-parse', 'HEAD')).toBe(failed.baseCommit)

    const missing = setup({
      proof: { behaviourChecks: [], tiers: [], exceptions: [] } as ReturnType<typeof passedProof>,
    })
    expect(
      refusalCode(() =>
        promotePortedItem({
          registryDir: missing.registryDir,
          cacheDir: missing.cacheDir,
          itemId: missing.itemId,
        }),
      ),
    ).toBe(ATLAS_CODES.portingNotProven)
    expect(git(missing.target, 'rev-parse', 'HEAD')).toBe(missing.baseCommit)
  })

  it('refuses a diverged target: commit stays on the branch, target HEAD unchanged', () => {
    const s = setup()
    // Advance the target main checkout past the base with unrelated work.
    writeFileSync(join(s.target, 'src', 'other.ts'), 'export const other = 1\n')
    git(s.target, 'add', '-A')
    git(s.target, 'commit', '-q', '-m', 'unrelated target work')
    const divergedHead = git(s.target, 'rev-parse', 'HEAD')

    const code = refusalCode(() =>
      promotePortedItem({ registryDir: s.registryDir, cacheDir: s.cacheDir, itemId: s.itemId }),
    )
    expect(code).toBe(ATLAS_CODES.portingPromoteDiverged)
    // Target untouched by the failed fast-forward...
    expect(git(s.target, 'rev-parse', 'HEAD')).toBe(divergedHead)
    // ...but the promotion commit was retained on the port branch, parented on the base.
    const branchHead = git(s.worktreePath, 'rev-parse', 'HEAD')
    expect(branchHead).not.toBe(s.baseCommit)
    expect(git(s.worktreePath, 'rev-parse', 'HEAD^')).toBe(s.baseCommit)
    expect(promoteJobs(s)).toHaveLength(0)
    expect(eventsText(s)).not.toContain('porting.promoted')
    // Diverged promotion is retryable work, not a terminal transition:
    // the assignment stays with its holder (ticket #178).
    expect(entryOf(s)?.state).toBe('assigned')
    expect(entryOf(s)?.assignment?.agentId).toBe('agent-1')
    expect(eventsText(s)).not.toContain('queue.released')
  })

  it('frees the concurrency slot so the next item previews and assigns without a manual release (ticket #178)', () => {
    const s = setup()
    promotePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
    })
    savePortItem(s.registryDir, {
      schemaVersion: 1,
      id: 'F-002',
      title: 'Port next',
      area: 'Ask',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/src/other.py'],
      links: [],
      tickets: [],
      criteria: {
        revision: 1,
        entries: [
          {
            id: 'next-works',
            tier: 'tier2',
            currentBehaviour: 'next works',
            expectedBehaviour: 'next works',
            evidence: ['agent-desk:File/src/other.py'],
          },
        ],
        advisorNotes: [],
        approval: { revision: 1, by: 'owner', at: ISO },
      },
    })
    enqueueItem({ registryDir: s.registryDir, itemId: 'F-002' })
    // Default concurrency 1: this preview refused ATLAS_QUEUE_LIMIT_REACHED
    // before ticket #178 until the operator released F-001 over HTTP.
    const handOff = previewHandOff({
      registryDir: s.registryDir,
      itemId: 'F-002',
      agentId: 'agent-2',
      targetPath: s.target,
      sourcePath: s.source,
    })
    expect(handOff.itemId).toBe('F-002')
    const assigned = assignQueuedItem({
      registryDir: s.registryDir,
      itemId: 'F-002',
      agentId: 'agent-2',
      targetPath: s.target,
      sourcePath: s.source,
    })
    expect(assigned.entry.state).toBe('assigned')
  })

  it('refuses when the bundle transport artifact is present, naming it', () => {
    const s = setup()
    const bundleName = `port-bundle-${s.portingRunId}.json`
    writeFileSync(join(s.worktreePath, bundleName), '{}\n')
    let caught: AtlasError | undefined
    try {
      promotePortedItem({ registryDir: s.registryDir, cacheDir: s.cacheDir, itemId: s.itemId })
    } catch (error) {
      caught = error as AtlasError
    }
    expect(caught?.code).toBe(ATLAS_CODES.portingPromoteBundleArtifact)
    expect(caught?.message).toContain(bundleName)
    expect(git(s.worktreePath, 'rev-parse', 'HEAD')).toBe(s.baseCommit)
    expect(git(s.target, 'rev-parse', 'HEAD')).toBe(s.baseCommit)
  })

  it('refuses when the assignment was released/reassigned after proving (holder mismatch)', () => {
    const s = setup()
    releaseQueuedItem({ registryDir: s.registryDir, itemId: s.itemId, by: 'agent-1' })
    assignQueuedItem({
      registryDir: s.registryDir,
      itemId: s.itemId,
      agentId: 'agent-2',
      targetPath: s.target,
      sourcePath: s.source,
    })
    expect(entryOf(s)?.assignment?.agentId).toBe('agent-2')
    const code = refusalCode(() =>
      promotePortedItem({ registryDir: s.registryDir, cacheDir: s.cacheDir, itemId: s.itemId }),
    )
    expect(code).toBe(ATLAS_CODES.portingPromoteHolderMismatch)
    expect(git(s.worktreePath, 'rev-parse', 'HEAD')).toBe(s.baseCommit)
    expect(git(s.target, 'rev-parse', 'HEAD')).toBe(s.baseCommit)
    expect(promoteJobs(s)).toHaveLength(0)
  })

  it('refuses a malformed outcome coded, writing nothing', () => {
    const s = setup()
    const outcomePath = join(s.cacheDir, 'runs', s.portingRunId, 'outcome.json')
    writeFileSync(outcomePath, '{"runId": 42}\n')
    const code = refusalCode(() =>
      promotePortedItem({ registryDir: s.registryDir, cacheDir: s.cacheDir, itemId: s.itemId }),
    )
    expect(code).toBe(ATLAS_CODES.portingPromoteOutcomeInvalid)
    expect(git(s.target, 'rev-parse', 'HEAD')).toBe(s.baseCommit)
  })

  it('promotes a tip the porting run already committed without committing again', () => {
    const s = setup()
    git(s.worktreePath, 'add', '-A')
    git(s.worktreePath, 'commit', '-q', '-m', 'feat: agent commit')
    const agentTip = git(s.worktreePath, 'rev-parse', 'HEAD')
    const result = promotePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
    })
    expect(result.committedByPromote).toBe(false)
    expect(result.commit).toBe(agentTip)
    expect(git(s.target, 'rev-parse', 'HEAD')).toBe(agentTip)
  })

  it('records skippedQueueRelease on the result when the holder changes during promotion (issue #186)', () => {
    const s = setup()
    reassignDuringCommit(s)
    const result = promotePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
    })
    expect(result.queueReleased).toBe(false)
    expect(result.skippedQueueRelease).toBe(true)
    expect(entryOf(s)?.state).toBe('assigned')
    expect(entryOf(s)?.assignment?.agentId).toBe('agent-2')
    expect(eventsText(s)).toContain('"skippedQueueRelease":true')
    expect(eventsText(s)).not.toContain('queue.released')
  })

  it('promotes non-ASCII changed and untracked paths exactly through the real git seam (issue #186)', () => {
    const s = setup()
    writeFileSync(join(s.worktreePath, 'src', 'naïve.ts'), 'export const naive = 1\n')
    const plan = planPromotion({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
    })
    expect(plan.changedFiles).toEqual(
      expect.arrayContaining(['src/app.ts', 'src/ported.ts', 'src/naïve.ts']),
    )
    expect(plan.status.some((line) => line.includes('src/naïve.ts'))).toBe(true)
    expect(plan.status.some((line) => line.includes('\\303'))).toBe(false)
    const result = promotePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
    })
    expect(result.changedFiles).toEqual(
      expect.arrayContaining(['src/app.ts', 'src/ported.ts', 'src/naïve.ts']),
    )
    expect(result.changedFiles.every((path) => !path.startsWith('"'))).toBe(true)
    expect(readFileSync(join(s.target, 'src', 'naïve.ts'), 'utf8')).toContain('naive')
  })
})

describe('validation promotion simulation cumulative chain', () => {
  it('re-anchors the validation proof and releases an agent-held validation assignment', () => {
    const s = setup({ validation: true })
    const result = promotePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      identityId: 'validator',
    })
    expect(result.validationOnly).toBe(true)
    expect(result.simulated).toBe(true)
    expect(result.queueReleased).toBe(true)
    expect(result.skippedQueueRelease).toBeUndefined()
    expect(result.commit).not.toBe(s.baseCommit)
    expect(git(s.target, 'rev-parse', 'HEAD')).toBe(s.baseCommit)
    expect(existsSync(join(s.target, 'src', 'ported.ts'))).toBe(false)

    const saved = requirePortItem(s.registryDir, s.itemId)
    expect(saved.proof?.validationOnly).toBe(true)
    expect(saved.proof?.behaviourChecks.map((check) => check.name)).toEqual([
      'hello-works hello greets by name',
    ])
    const revision = saved.proof?.authoritativeValidation?.implementationRevision
    expect(revision?.headCommit).toBe(result.commit)
    expect(revision?.treeHash).toBe(
      computeTreeHash(s.worktreePath, revision?.baseCommit ?? s.baseCommit),
    )
    expect(validationPointer(s)).toBe(result.commit)

    const entries = loadQueueRecordForActor(s.registryDir, { validationOnly: true }).entries
    const entry = entries.find((candidate) => candidate.itemId === s.itemId)
    expect(entry?.state).toBe('waiting')
    expect(entry?.assignment).toBeUndefined()
    expect(entry?.validationOnly).toBe(true)
    expect(existsSync(join(s.registryDir, 'queue.json'))).toBe(false)
    expect(existsSync(join(s.registryDir, 'queue.validation.json'))).toBe(true)
    expect(eventsText(s)).toContain('queue.released')
  })

  it('merges an out-of-order validation promotion into the accumulated tree preserving parentage and content', () => {
    const s = setup({ validation: true })
    const first = promotePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      identityId: 'validator',
    })
    const second = addValidationItem(s, 'F-002', 'src/second.ts', 'export const second = 2\n')
    const secondResult = promotePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: second.itemId,
      identityId: 'validator',
    })
    expect(secondResult.validationOnly).toBe(true)
    expect(secondResult.commit).not.toBe(first.commit)
    expect(validationPointer(s)).toBe(secondResult.commit)

    const parents = git(
      second.worktreePath,
      'rev-list',
      '--parents',
      '-n',
      '1',
      secondResult.commit,
    )
      .split(' ')
      .slice(1)
    expect(parents).toHaveLength(2)
    expect(parents).toContain(first.commit)
    const itemCommit = parents.find((commit) => commit !== first.commit)
    expect(itemCommit).toBeDefined()
    expect(
      git(second.worktreePath, 'merge-base', '--is-ancestor', first.commit, secondResult.commit),
    ).toBe('')
    expect(
      git(
        second.worktreePath,
        'merge-base',
        '--is-ancestor',
        itemCommit ?? '',
        secondResult.commit,
      ),
    ).toBe('')
    expect(git(second.worktreePath, 'show', `${secondResult.commit}:src/ported.ts`)).toContain(
      'greet',
    )
    expect(git(second.worktreePath, 'show', `${secondResult.commit}:src/second.ts`)).toContain(
      'second = 2',
    )
    expect(git(s.target, 'rev-parse', 'HEAD')).toBe(s.baseCommit)
    expect(existsSync(join(s.target, 'src', 'ported.ts'))).toBe(false)
    expect(existsSync(join(s.target, 'src', 'second.ts'))).toBe(false)

    const savedSecond = requirePortItem(s.registryDir, 'F-002')
    const revision = savedSecond.proof?.authoritativeValidation?.implementationRevision
    expect(revision?.headCommit).toBe(secondResult.commit)
    expect(revision?.treeHash).toBe(
      computeTreeHash(second.worktreePath, revision?.baseCommit ?? s.baseCommit),
    )
  })

  it('merges an out-of-order validation promotion without configured git identity', () => {
    const s = setup({ validation: true })
    const emptyConfig = join(s.root, 'empty.gitconfig')
    writeFileSync(emptyConfig, '')
    const previousGlobal = process.env.GIT_CONFIG_GLOBAL
    const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM
    process.env.GIT_CONFIG_GLOBAL = emptyConfig
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    try {
      const first = promotePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: s.itemId,
        identityId: 'validator',
      })
      const second = addValidationItem(s, 'F-002', 'src/second.ts', 'export const second = 2\n')
      const secondResult = promotePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: second.itemId,
        identityId: 'validator',
      })
      const parents = git(
        second.worktreePath,
        'rev-list',
        '--parents',
        '-n',
        '1',
        secondResult.commit,
      )
        .split(' ')
        .slice(1)
      expect(parents).toHaveLength(2)
      expect(parents).toContain(first.commit)
      expect(validationPointer(s)).toBe(secondResult.commit)
    } finally {
      if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = previousGlobal
      if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
      else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem
    }
  })

  it('refuses a conflicting validation promotion and keeps the accumulated pointer and target unchanged', () => {
    const s = setup({ validation: true })
    const first = promotePortedItem({
      registryDir: s.registryDir,
      cacheDir: s.cacheDir,
      itemId: s.itemId,
      identityId: 'validator',
    })
    const second = addValidationItem(
      s,
      'F-002',
      'src/ported.ts',
      'export function other() {\n  return 2\n}\n',
    )
    const code = refusalCode(() =>
      promotePortedItem({
        registryDir: s.registryDir,
        cacheDir: s.cacheDir,
        itemId: second.itemId,
        identityId: 'validator',
      }),
    )
    expect(code).toBe(ATLAS_CODES.portingPromoteDiverged)
    expect(validationPointer(s)).toBe(first.commit)
    expect(git(s.target, 'rev-parse', 'HEAD')).toBe(s.baseCommit)
    const mergeHead = git(second.worktreePath, 'rev-parse', '--git-path', 'MERGE_HEAD')
    expect(existsSync(resolve(second.worktreePath, mergeHead))).toBe(false)
    expect(git(second.worktreePath, 'rev-parse', 'HEAD')).not.toBe(first.commit)
    expect(git(second.worktreePath, 'rev-list', '--count', 'HEAD')).toBe('2')
    expect(existsSync(join(s.target, 'src', 'ported.ts'))).toBe(false)
  })
})
