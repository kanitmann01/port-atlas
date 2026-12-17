import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { authoritativeValidationFixture } from '../../testing/acceptance-fixture.ts'
import { EventLog } from '../events/log.ts'
import {
  addIdentity,
  ensureIdentityStore,
  loadIdentityStore,
  setWorkspaceClassification,
} from '../identity/store.ts'
import { assignQueuedItem, enqueueItem, loadQueueRecordForActor } from '../queue/store.ts'
import { requirePortItem, savePortItem } from '../registry/items.ts'
import type { Workspace } from '../workspace/config.ts'
import { computeTreeHash, scanPortingOutcomes } from './prove.ts'
import { reanchorValidationProof } from './reanchor.ts'
import { reworkValidationItem } from './rework.ts'

const roots: string[] = []

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()
    if (root !== undefined) rmSync(root, { recursive: true, force: true })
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
    const file = join(path, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  git(path, 'add', '-A')
  git(path, 'commit', '-q', '-m', 'initial')
}

function validationBase(root: string) {
  const registryDir = join(root, 'registry')
  const cacheDir = join(root, '.atlas')
  mkdirSync(join(registryDir, 'items'), { recursive: true })
  mkdirSync(cacheDir, { recursive: true })
  const ensured = ensureIdentityStore(registryDir)
  if (ensured.ownerCredential === undefined) throw new Error('missing owner credential')
  addIdentity({
    registryDir,
    credential: ensured.ownerCredential,
    id: 'validator',
    kind: 'validation',
  })
  addIdentity({
    registryDir,
    credential: ensured.ownerCredential,
    id: 'agent-1',
    kind: 'agent',
  })
  setWorkspaceClassification(registryDir, 'validation', ensured.ownerCredential)
  return { registryDir, cacheDir }
}

function saveValidationItem(registryDir: string, proof?: Record<string, unknown>): void {
  savePortItem(registryDir, {
    schemaVersion: 1,
    id: 'F-001',
    title: 'Port app',
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['gocost-web:File/src/app.ts'],
    links: [],
    tickets: [],
    criteria: {
      revision: 1,
      entries: [
        {
          id: 'app-works',
          tier: 'tier2',
          currentBehaviour: 'app works',
          expectedBehaviour: 'app works',
          evidence: ['gocost-web:File/src/app.ts'],
        },
      ],
      advisorNotes: [],
      approval: { revision: 1, by: 'owner', at: '2026-12-17T00:00:00.000Z' },
    },
    ...(proof === undefined ? {} : { proof }),
  } as never)
}

function outcomeRecord(fields: {
  runId: string
  baseCommit: string
  worktreePath: string
  branch: string
}): Record<string, unknown> {
  const runFolder = join(dirname(dirname(fields.worktreePath)), 'runs', fields.runId)
  return {
    runId: fields.runId,
    itemId: 'F-001',
    agentId: 'agent-1',
    runnerName: 'opencode',
    model: null,
    outcome: 'succeeded',
    worktreePath: fields.worktreePath,
    branch: fields.branch,
    baseCommit: fields.baseCommit,
    sourceCommit: '0'.repeat(40),
    agentCommitted: false,
    changedFiles: ['src/app.ts'],
    diffStat: '',
    targetDirty: false,
    targetStatus: [],
    sourceFiles: ['src/app.ts'],
    transcriptPath: join(runFolder, 'transcript.jsonl'),
    runFolder,
    validationOnly: true,
  }
}

describe('validation rework (ticket #214)', () => {
  it('applies a correction patch in a new canonical validation worktree and records an outcome', () => {
    const root = mkdtempSync(join(tmpdir(), 'atlas-rework-'))
    roots.push(root)
    const { registryDir, cacheDir } = validationBase(root)
    const source = join(root, 'source')
    mkdirSync(source, { recursive: true })
    const target = join(root, 'target')
    initRepo(target, { 'src/app.ts': 'export const x = 1\n' })
    const baseCommit = git(target, 'rev-parse', 'HEAD')
    saveValidationItem(registryDir)
    enqueueItem({ registryDir, itemId: 'F-001', identity: 'validator' })
    assignQueuedItem({
      registryDir,
      itemId: 'F-001',
      identity: 'validator',
      agentId: 'agent-1',
      targetPath: target,
      sourcePath: source,
    })
    const priorRunId = 'run-20261217T000000Z-prior'
    const runFolder = join(cacheDir, 'runs', priorRunId)
    mkdirSync(runFolder, { recursive: true })
    writeFileSync(
      join(runFolder, 'outcome.json'),
      `${JSON.stringify(
        outcomeRecord({
          runId: priorRunId,
          baseCommit,
          worktreePath: join(cacheDir, 'port-worktrees', `F-001-${priorRunId}`),
          branch: `port/F-001-${priorRunId}`,
        }),
        null,
        2,
      )}\n`,
    )
    const patchPath = join(root, 'fix.patch')
    writeFileSync(
      patchPath,
      [
        'diff --git a/src/app.ts b/src/app.ts',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -1 +1,2 @@',
        ' export const x = 1',
        '+export const y = 2',
        '',
      ].join('\n'),
    )
    const workspace = { registryDir, cacheDir } as Workspace
    const result = reworkValidationItem({ workspace, itemId: 'F-001', patchPath })
    expect(result.runnerName).toBe('validation-rework')
    expect(result.validationOnly).toBe(true)
    expect(result.changedFiles).toEqual(['src/app.ts'])
    expect(result.treeHash).toBe(computeTreeHash(result.worktreePath, baseCommit))
    expect(readFileSync(join(result.worktreePath, 'src', 'app.ts'), 'utf8')).toContain(
      'export const y = 2',
    )
    expect(git(target, 'rev-parse', 'HEAD')).toBe(baseCommit)
    expect(existsSync(join(target, 'src', 'app.ts'))).toBe(true)
    expect(readFileSync(join(target, 'src', 'app.ts'), 'utf8')).toBe('export const x = 1\n')
    const latest = scanPortingOutcomes(cacheDir, 'F-001')
    expect(latest?.folder).toBe(result.runId)
    expect(latest?.record.validationOnly).toBe(true)
    expect(latest?.record.treeHash).toBe(result.treeHash)
    expect(requirePortItem(registryDir, 'F-001').proof).toBeUndefined()
    const queue = loadQueueRecordForActor(registryDir, { validationOnly: true })
    expect(queue.entries.find((entry) => entry.itemId === 'F-001')?.state).toBe('assigned')
  })
})

describe('validation proof re-anchor (ticket #214)', () => {
  it('re-anchors an old validation proof to its product-promoted commit once', () => {
    const root = mkdtempSync(join(tmpdir(), 'atlas-reanchor-'))
    roots.push(root)
    const { registryDir, cacheDir } = validationBase(root)
    const target = join(root, 'target')
    initRepo(target, { 'src/app.ts': 'export const x = 1\n' })
    const baseCommit = git(target, 'rev-parse', 'HEAD')
    const runId = 'run-20261217T000001Z-promote'
    const branch = `port/F-001-${runId}`
    const worktreePath = join(cacheDir, 'port-worktrees', `F-001-${runId}`)
    git(target, 'worktree', 'add', '-q', '-b', branch, worktreePath, baseCommit)
    writeFileSync(join(worktreePath, 'src', 'app.ts'), 'export const x = 1\nexport const z = 3\n')
    git(worktreePath, 'add', '-A')
    git(worktreePath, 'commit', '-q', '-m', 'feat: port app (F-001)')
    const promoted = git(worktreePath, 'rev-parse', 'HEAD')
    saveValidationItem(registryDir, {
      validationOnly: true,
      behaviourChecks: [
        {
          kind: 'unit',
          name: 'app works',
          result: 'passed',
          evidence: 'porting test run fixture',
        },
      ],
      tiers: [],
      exceptions: [],
      authoritativeValidation: authoritativeValidationFixture({
        portingRunId: runId,
        branch,
        baseCommit,
        headCommit: baseCommit,
        treeHash: 'e'.repeat(64),
      }),
    })
    const runFolder = join(cacheDir, 'runs', runId)
    mkdirSync(runFolder, { recursive: true })
    writeFileSync(
      join(runFolder, 'outcome.json'),
      `${JSON.stringify(outcomeRecord({ runId, baseCommit, worktreePath, branch }), null, 2)}\n`,
    )
    const log = new EventLog(join(registryDir, 'events.jsonl'))
    log.append({
      kind: 'porting.promoted',
      subjectId: 'F-001',
      actor: 'agent-1',
      validationOnly: true,
      workspaceClassification: 'validation',
      time: '2026-12-17T00:02:00.000Z',
      after: {
        itemId: 'F-001',
        runId,
        simulated: true,
        commit: promoted,
        baseCommit,
        validationBaseCommit: promoted,
      },
    })
    const workspace = { registryDir, cacheDir } as Workspace
    const identity = loadIdentityStore(registryDir).identities.find(
      (entry) => entry.id === 'validator',
    )
    if (identity === undefined) throw new Error('missing validator')
    const result = reanchorValidationProof({ workspace, itemId: 'F-001', identity: 'validator' })
    expect(result.status).toBe('reanchored')
    expect(result.previousHead).toBe(baseCommit)
    expect(result.headCommit).toBe(promoted)
    expect(result.treeHash).toBe(computeTreeHash(worktreePath, baseCommit))
    const saved = requirePortItem(registryDir, 'F-001')
    const revision = saved.proof?.authoritativeValidation?.implementationRevision
    expect(saved.validationOnly).toBe(true)
    expect(saved.proof?.validationOnly).toBe(true)
    expect(revision?.headCommit).toBe(promoted)
    expect(revision?.treeHash).toBe(result.treeHash)
    expect(saved.proof?.behaviourChecks.map((check) => check.name)).toEqual(['app works'])
    expect(log.read().some((event) => event.kind === 'porting.proofReanchored')).toBe(true)
    expect(
      reanchorValidationProof({ workspace, itemId: 'F-001', identity: 'validator' }).status,
    ).toBe('unchanged')
  })
})
