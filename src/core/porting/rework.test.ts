import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { authoritativeValidationFixture } from '../../testing/acceptance-fixture.ts'
import { EventLog } from '../events/log.ts'
import { addIdentity, ensureIdentityStore, setWorkspaceClassification } from '../identity/store.ts'
import { assignQueuedItem, enqueueItem, loadQueueRecordForActor } from '../queue/store.ts'
import { requirePortItem, savePortItem } from '../registry/items.ts'
import type { Workspace } from '../workspace/config.ts'
import { promotePortedItem } from './promote.ts'
import { computeTreeHash, provePortedItem, scanPortingOutcomes } from './prove.ts'
import { reanchorValidationProof } from './reanchor.ts'
import { reworkValidationItem } from './rework.ts'

const ISO = '2026-12-17T00:00:00.000Z'
const roots: string[] = []

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()
    if (root !== undefined) rmSync(root, { recursive: true, force: true, maxRetries: 10 })
  }
})

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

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

interface StoreFixture {
  registryDir: string
  cacheDir: string
  ownerCredential: string
}

function createStore(root: string, cacheDir = join(root, '.atlas')): StoreFixture {
  const registryDir = join(root, 'registry')
  mkdirSync(join(registryDir, 'items'), { recursive: true })
  mkdirSync(cacheDir, { recursive: true })
  const ensured = ensureIdentityStore(registryDir)
  if (ensured.ownerCredential === undefined) throw new Error('missing owner credential')
  for (const [id, kind] of [
    ['validator', 'validation'],
    ['agent-1', 'agent'],
    ['verifier-1', 'verifier'],
    ['delegate-1', 'delegated-operator'],
  ] as const) {
    addIdentity({ registryDir, credential: ensured.ownerCredential, id, kind })
  }
  return { registryDir, cacheDir, ownerCredential: ensured.ownerCredential }
}

function validationStore(root: string, options: { cacheDir?: string } = {}) {
  const fixture = createStore(root, options.cacheDir)
  setWorkspaceClassification(fixture.registryDir, 'validation', fixture.ownerCredential)
  return fixture
}

function workspaceFor(
  root: string,
  registryDir: string,
  cacheDir: string,
  sourcePath: string,
  targetPath: string,
  withContract = false,
): Workspace {
  return {
    root,
    registryDir,
    cacheDir,
    config: {
      repositories: [
        { path: sourcePath, role: 'source', name: 'source' },
        { path: targetPath, role: 'target', name: 'target' },
      ],
      ...(withContract
        ? {
            porting: {
              authoritativeImplementation: {
                sources: { include: ['src/**/*.ts'], exclude: [] },
                validationCommands: [{ id: 'validate', argv: ['node', '-e', ''] }],
                generatedArtifacts: [],
                tests: { command: ['node', '--test'], checkKind: 'unit' },
              },
            },
          }
        : {}),
    },
  } as unknown as Workspace
}

function saveItem(registryDir: string, options: { proof?: Record<string, unknown> } = {}): void {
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
      approval: { revision: 1, by: 'owner', at: ISO },
    },
    ...(options.proof === undefined ? {} : { proof: options.proof }),
  } as never)
}

function passedProof() {
  return {
    behaviourChecks: [
      {
        kind: 'unit' as const,
        name: 'app works',
        result: 'passed' as const,
        evidence: 'porting test run fixture',
      },
    ],
    tiers: [],
    exceptions: [],
  }
}

function outcomeRecord(fields: {
  runId: string
  baseCommit: string
  worktreePath: string
  branch: string
  validationOnly?: boolean
  itemId?: string
  agentId?: string
}): Record<string, unknown> {
  const runFolder = join(dirname(dirname(fields.worktreePath)), 'runs', fields.runId)
  return {
    runId: fields.runId,
    itemId: fields.itemId ?? 'F-001',
    agentId: fields.agentId ?? 'agent-1',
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
    ...(fields.validationOnly === false ? {} : { validationOnly: true }),
  }
}

function writeOutcome(
  cacheDir: string,
  fields: {
    runId: string
    baseCommit: string
    worktreePath?: string
    branch?: string
    validationOnly?: boolean
    itemId?: string
    agentId?: string
  },
): void {
  const worktreePath =
    fields.worktreePath ?? join(cacheDir, 'port-worktrees', `F-001-${fields.runId}`)
  const branch = fields.branch ?? `port/F-001-${fields.runId}`
  const runFolder = join(cacheDir, 'runs', fields.runId)
  mkdirSync(runFolder, { recursive: true })
  writeFileSync(
    join(runFolder, 'outcome.json'),
    `${JSON.stringify(
      outcomeRecord({
        runId: fields.runId,
        baseCommit: fields.baseCommit,
        worktreePath,
        branch,
        ...(fields.validationOnly === undefined ? {} : { validationOnly: fields.validationOnly }),
        ...(fields.itemId === undefined ? {} : { itemId: fields.itemId }),
        ...(fields.agentId === undefined ? {} : { agentId: fields.agentId }),
      }),
      null,
      2,
    )}\n`,
    'utf8',
  )
}

const PATCH = [
  'diff --git a/src/app.ts b/src/app.ts',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -1 +1,2 @@',
  ' export const x = 1',
  '+export const y = 2',
  '',
].join('\n')

interface ReworkCase {
  root: string
  registryDir: string
  cacheDir: string
  target: string
  source: string
  baseCommit: string
  patchPath: string
  workspace: Workspace
  priorRunId: string
}

function prepareReworkCase(
  options: {
    validation?: boolean
    targetPath?: string
    sourcePath?: string
    cacheDir?: string
    configSourcePath?: string
    assignmentSourcePath?: string
    priorOutcomeValidationOnly?: boolean | null
    patchText?: string
    symlinkEscape?: boolean
    workspaceConfigSource?: string
  } = {},
): ReworkCase {
  const root = tempRoot('atlas-rework-')
  const source = options.sourcePath ?? join(root, 'source')
  mkdirSync(source, { recursive: true })
  const target = options.targetPath ?? join(root, 'target')
  if (!existsSync(join(target, '.git'))) {
    initRepo(target, { 'src/app.ts': 'export const x = 1\n' })
  }
  if (options.symlinkEscape === true) {
    writeFileSync(join(target, 'link-target.txt'), '../../outside\n')
    const blob = git(target, 'hash-object', '-w', 'link-target.txt')
    git(target, 'update-index', '--add', '--cacheinfo', `120000,${blob},src/escape-link`)
    git(target, 'commit', '-q', '-m', 'tracked escaping symlink')
  }
  const cacheDir = options.cacheDir ?? join(root, '.atlas')
  const store =
    options.validation === false ? createStore(root, cacheDir) : validationStore(root, { cacheDir })
  saveItem(store.registryDir)
  const baseCommit = git(target, 'rev-parse', 'HEAD')
  const priorRunId = 'run-20261217T000000Z-prior'
  if (options.validation !== false) {
    enqueueItem({ registryDir: store.registryDir, itemId: 'F-001', identity: 'validator' })
    assignQueuedItem({
      registryDir: store.registryDir,
      itemId: 'F-001',
      identity: 'validator',
      agentId: 'agent-1',
      targetPath: target,
      sourcePath: options.assignmentSourcePath ?? source,
    })
    if (options.priorOutcomeValidationOnly !== null) {
      writeOutcome(cacheDir, {
        runId: priorRunId,
        baseCommit,
        validationOnly: options.priorOutcomeValidationOnly ?? true,
        worktreePath: join(cacheDir, 'port-worktrees', `F-001-${priorRunId}`),
      })
    }
  }
  const patchPath = join(root, 'fix.patch')
  writeFileSync(patchPath, options.patchText ?? PATCH, 'utf8')
  const workspace = workspaceFor(
    root,
    store.registryDir,
    cacheDir,
    options.workspaceConfigSource ?? options.configSourcePath ?? source,
    target,
  )
  return {
    root,
    registryDir: store.registryDir,
    cacheDir,
    target,
    source,
    baseCommit,
    patchPath,
    workspace,
    priorRunId,
  }
}

describe('validation rework (ticket #214)', () => {
  it('applies a correction patch in a new canonical validation worktree and records an outcome', () => {
    const f = prepareReworkCase()
    const result = reworkValidationItem({
      workspace: f.workspace,
      itemId: 'F-001',
      patchPath: f.patchPath,
    })
    expect(result.runnerName).toBe('validation-rework')
    expect(result.validationOnly).toBe(true)
    expect(result.changedFiles).toEqual(['src/app.ts'])
    expect(result.treeHash).toBe(computeTreeHash(result.worktreePath, f.baseCommit))
    expect(readFileSync(join(result.worktreePath, 'src', 'app.ts'), 'utf8')).toContain(
      'export const y = 2',
    )
    expect(git(f.target, 'rev-parse', 'HEAD')).toBe(f.baseCommit)
    expect(readFileSync(join(f.target, 'src', 'app.ts'), 'utf8')).toBe('export const x = 1\n')
    const validationOutcome = scanPortingOutcomes(f.cacheDir, 'F-001', { validationOnly: true })
    expect(validationOutcome?.folder).toBe(result.runId)
    expect(validationOutcome?.record.validationOnly).toBe(true)
    expect(validationOutcome?.record.treeHash).toBe(result.treeHash)
    expect(scanPortingOutcomes(f.cacheDir, 'F-001', { validationOnly: false })).toBeNull()
    expect(requirePortItem(f.registryDir, 'F-001').proof).toBeUndefined()
    const queue = loadQueueRecordForActor(f.registryDir, { validationOnly: true })
    expect(queue.entries.find((entry) => entry.itemId === 'F-001')?.state).toBe('assigned')
  })

  it('refuses non-validation workspaces and non-validation items', () => {
    const production = prepareReworkCase({ validation: false })
    expect(() =>
      reworkValidationItem({
        workspace: production.workspace,
        itemId: 'F-001',
        patchPath: production.patchPath,
      }),
    ).toThrow(/validation-classified workspace/)
    expect(existsSync(join(production.cacheDir, 'port-worktrees'))).toBe(false)

    const root = tempRoot('atlas-rework-prod-item-')
    const source = join(root, 'source')
    mkdirSync(source, { recursive: true })
    const target = join(root, 'target')
    initRepo(target, { 'src/app.ts': 'export const x = 1\n' })
    const store = createStore(root)
    saveItem(store.registryDir)
    setWorkspaceClassification(store.registryDir, 'validation', store.ownerCredential)
    const patchPath = join(root, 'fix.patch')
    writeFileSync(patchPath, PATCH)
    const workspace = workspaceFor(root, store.registryDir, store.cacheDir, source, target)
    expect(() => reworkValidationItem({ workspace, itemId: 'F-001', patchPath })).toThrow(
      /not a validation-only simulation item/,
    )
  })

  it('refuses missing, empty, oversized and unapplicable patches with cleanup', () => {
    const f = prepareReworkCase()
    const beforeWorktrees = existsSync(join(f.cacheDir, 'port-worktrees'))
      ? readdirSync(join(f.cacheDir, 'port-worktrees')).sort()
      : []
    expect(() =>
      reworkValidationItem({
        workspace: f.workspace,
        itemId: 'F-001',
        patchPath: join(f.root, 'missing.patch'),
      }),
    ).toThrow(/Could not read the rework patch/)
    const empty = join(f.root, 'empty.patch')
    writeFileSync(empty, '')
    expect(() =>
      reworkValidationItem({ workspace: f.workspace, itemId: 'F-001', patchPath: empty }),
    ).toThrow(/patch is empty/)
    const oversized = join(f.root, 'oversized.patch')
    writeFileSync(oversized, 'x'.repeat(4 * 1024 * 1024 + 10))
    expect(() =>
      reworkValidationItem({ workspace: f.workspace, itemId: 'F-001', patchPath: oversized }),
    ).toThrow(/exceeds the 4 MiB bound/)
    const invalid = join(f.root, 'invalid.patch')
    writeFileSync(invalid, 'this is not a unified diff\n')
    const runId = 'run-20261217T000002Z-invalid'
    expect(() =>
      reworkValidationItem({
        workspace: f.workspace,
        itemId: 'F-001',
        patchPath: invalid,
        runId,
      }),
    ).toThrow(/does not apply/)
    expect(existsSync(join(f.cacheDir, 'port-worktrees', `F-001-${runId}`))).toBe(false)
    expect(existsSync(join(f.cacheDir, 'runs', runId))).toBe(false)
    expect(git(f.target, 'branch', '--list', `port/F-001-${runId}`)).toBe('')
    const afterWorktrees = existsSync(join(f.cacheDir, 'port-worktrees'))
      ? readdirSync(join(f.cacheDir, 'port-worktrees'))
          .filter((name) => name !== '.locks')
          .sort()
      : []
    expect(afterWorktrees).toEqual(beforeWorktrees)
  })

  it('validates run ids and refuses an existing run folder', () => {
    const f = prepareReworkCase()
    expect(() =>
      reworkValidationItem({
        workspace: f.workspace,
        itemId: 'F-001',
        patchPath: f.patchPath,
        runId: '../escape',
      }),
    ).toThrow(/Invalid porting run id/)
    const taken = 'run-20261217T000003Z-taken'
    mkdirSync(join(f.cacheDir, 'runs', taken), { recursive: true })
    expect(() =>
      reworkValidationItem({
        workspace: f.workspace,
        itemId: 'F-001',
        patchPath: f.patchPath,
        runId: taken,
      }),
    ).toThrow(/run folder already exists/)
    expect(existsSync(join(f.cacheDir, 'port-worktrees', `F-001-${taken}`))).toBe(false)
  })

  it('refuses a cache directory inside the source checkout', () => {
    const root = tempRoot('atlas-rework-cache-source-')
    const source = join(root, 'source')
    const target = join(root, 'target')
    mkdirSync(source, { recursive: true })
    initRepo(target, { 'src/app.ts': 'export const x = 1\n' })
    const f = prepareReworkCase({
      targetPath: target,
      sourcePath: source,
      cacheDir: join(source, '.atlas'),
    })
    expect(() =>
      reworkValidationItem({ workspace: f.workspace, itemId: 'F-001', patchPath: f.patchPath }),
    ).toThrow(/inside or around the source checkout/)
    expect(existsSync(join(source, '.atlas', 'port-worktrees'))).toBe(false)
  })

  it('refuses a cache directory inside the target checkout', () => {
    const root = tempRoot('atlas-rework-cache-target-')
    const source = join(root, 'source')
    const target = join(root, 'target')
    mkdirSync(source, { recursive: true })
    initRepo(target, { 'src/app.ts': 'export const x = 1\n' })
    const f = prepareReworkCase({
      targetPath: target,
      sourcePath: source,
      cacheDir: join(target, '.atlas'),
    })
    expect(() =>
      reworkValidationItem({ workspace: f.workspace, itemId: 'F-001', patchPath: f.patchPath }),
    ).toThrow(/inside the target checkout/)
    expect(existsSync(join(target, '.atlas', 'port-worktrees'))).toBe(false)
  })

  it('refuses target inside source, source inside target, target subdirectory and escaping symlinks', () => {
    const root1 = tempRoot('atlas-rework-target-in-source-')
    const bigSource = join(root1, 'big-source')
    const target1 = join(bigSource, 'target')
    mkdirSync(bigSource, { recursive: true })
    initRepo(target1, { 'src/app.ts': 'export const x = 1\n' })
    const otherSource = join(root1, 'other-source')
    mkdirSync(otherSource, { recursive: true })
    const f1 = prepareReworkCase({
      targetPath: target1,
      sourcePath: otherSource,
      configSourcePath: bigSource,
      workspaceConfigSource: bigSource,
    })
    expect(() =>
      reworkValidationItem({ workspace: f1.workspace, itemId: 'F-001', patchPath: f1.patchPath }),
    ).toThrow(/inside the pinned source|inside the source|inside the target/)

    const root2 = tempRoot('atlas-rework-source-in-target-')
    const target2 = join(root2, 'target')
    const source2 = join(target2, 'inner-source')
    initRepo(target2, { 'src/app.ts': 'export const x = 1\n' })
    mkdirSync(source2, { recursive: true })
    const f2 = prepareReworkCase({
      targetPath: target2,
      sourcePath: source2,
      workspaceConfigSource: source2,
    })
    expect(() =>
      reworkValidationItem({ workspace: f2.workspace, itemId: 'F-001', patchPath: f2.patchPath }),
    ).toThrow(/source inside the target/)

    // Assign the target subdirectory through the product queue store.
    const f3sub = (() => {
      const caseRoot = tempRoot('atlas-rework-subdir-case-')
      const t = join(caseRoot, 'target')
      initRepo(t, { 'src/app.ts': 'export const x = 1\n' })
      const s = join(caseRoot, 'source')
      mkdirSync(s, { recursive: true })
      const subdir = join(t, 'sub')
      mkdirSync(subdir, { recursive: true })
      const store = validationStore(caseRoot)
      saveItem(store.registryDir)
      enqueueItem({ registryDir: store.registryDir, itemId: 'F-001', identity: 'validator' })
      assignQueuedItem({
        registryDir: store.registryDir,
        itemId: 'F-001',
        identity: 'validator',
        agentId: 'agent-1',
        targetPath: subdir,
        sourcePath: s,
      })
      writeOutcome(store.cacheDir, {
        runId: 'run-20261217T000000Z-prior',
        baseCommit: git(t, 'rev-parse', 'HEAD'),
        validationOnly: true,
      })
      const patchPath = join(caseRoot, 'fix.patch')
      writeFileSync(patchPath, PATCH)
      return {
        workspace: workspaceFor(caseRoot, store.registryDir, store.cacheDir, s, t),
        patchPath,
      }
    })()
    expect(() =>
      reworkValidationItem({
        workspace: f3sub.workspace,
        itemId: 'F-001',
        patchPath: f3sub.patchPath,
      }),
    ).toThrow(/not the git worktree root/)

    const root4 = tempRoot('atlas-rework-symlink-')
    const target4 = join(root4, 'target')
    initRepo(target4, { 'src/app.ts': 'export const x = 1\n' })
    writeFileSync(join(target4, 'link-target.txt'), '../../outside\n')
    const blob = git(target4, 'hash-object', '-w', 'link-target.txt')
    git(target4, 'update-index', '--add', '--cacheinfo', `120000,${blob},src/escape-link`)
    git(target4, 'commit', '-q', '-m', 'escaping tracked symlink')
    const source4 = join(root4, 'source')
    mkdirSync(source4, { recursive: true })
    const f4 = prepareReworkCase({ targetPath: target4, sourcePath: source4 })
    expect(() =>
      reworkValidationItem({ workspace: f4.workspace, itemId: 'F-001', patchPath: f4.patchPath }),
    ).toThrow(/tracked symlink/)
    expect(existsSync(join(f4.cacheDir, 'port-worktrees'))).toBe(false)
  })

  it('requires a previous validation-only outcome and ignores production outcomes', () => {
    const productionOnly = prepareReworkCase({ priorOutcomeValidationOnly: false })
    expect(() =>
      reworkValidationItem({
        workspace: productionOnly.workspace,
        itemId: 'F-001',
        patchPath: productionOnly.patchPath,
      }),
    ).toThrow(/no successful validation-only porting outcome/)
    expect(existsSync(join(productionOnly.cacheDir, 'port-worktrees'))).toBe(false)

    const mixed = prepareReworkCase()
    const newerProduction = 'run-20261217T000001Z-newer-prod'
    writeOutcome(mixed.cacheDir, {
      runId: newerProduction,
      baseCommit: mixed.baseCommit,
      validationOnly: false,
    })
    expect(scanPortingOutcomes(mixed.cacheDir, 'F-001', { validationOnly: true })?.folder).toBe(
      mixed.priorRunId,
    )
    expect(scanPortingOutcomes(mixed.cacheDir, 'F-001', { validationOnly: false })?.folder).toBe(
      newerProduction,
    )
    const newerValidation = 'run-20261217T000002Z-newer-validation'
    writeOutcome(mixed.cacheDir, {
      runId: newerValidation,
      baseCommit: mixed.baseCommit,
      validationOnly: true,
    })
    expect(scanPortingOutcomes(mixed.cacheDir, 'F-001', { validationOnly: true })?.folder).toBe(
      newerValidation,
    )
    expect(scanPortingOutcomes(mixed.cacheDir, 'F-001', { validationOnly: false })?.folder).toBe(
      newerProduction,
    )
    const result = reworkValidationItem({
      workspace: mixed.workspace,
      itemId: 'F-001',
      patchPath: mixed.patchPath,
    })
    expect(result.changedFiles).toEqual(['src/app.ts'])
  })
})

interface ReanchorCase {
  root: string
  registryDir: string
  cacheDir: string
  target: string
  worktreePath: string
  branch: string
  runId: string
  promoted: string
  baseCommit: string
  workspace: Workspace
  log: EventLog
}

function prepareReanchor(
  options: {
    classification?: 'validation' | 'production'
    outcomeValidationOnly?: boolean
    outcomeBaseCommit?: string
    outcomeWorktreePath?: string
    outcomeBranch?: string
    event?: 'valid' | 'missing' | 'wrong-branch' | 'wrong-worktree' | 'wrong-base' | 'not-simulated'
    extraParentCommit?: boolean
    dirtyWorktree?: boolean
    moveHeadAfterSetup?: boolean
    newerOutcomeRunId?: string
    productionProof?: boolean
  } = {},
): ReanchorCase {
  const root = tempRoot('atlas-reanchor-')
  const source = join(root, 'source')
  mkdirSync(source, { recursive: true })
  const target = join(root, 'target')
  initRepo(target, { 'src/app.ts': 'export const x = 1\n' })
  const baseCommit = git(target, 'rev-parse', 'HEAD')
  const store = options.productionProof === true ? createStore(root) : validationStore(root)
  if (options.productionProof === true) {
    saveItem(store.registryDir, { proof: passedProof() })
    setWorkspaceClassification(store.registryDir, 'validation', store.ownerCredential)
  }
  const runId = 'run-20261217T000001Z-promote'
  const branch = `port/F-001-${runId}`
  const worktreePath = join(store.cacheDir, 'port-worktrees', `F-001-${runId}`)
  git(target, 'worktree', 'add', '-q', '-b', branch, worktreePath, baseCommit)
  writeFileSync(join(worktreePath, 'src', 'app.ts'), 'export const x = 1\nexport const z = 3\n')
  git(worktreePath, 'add', '-A')
  git(worktreePath, 'commit', '-q', '-m', 'feat: port app (F-001)')
  if (options.extraParentCommit === true) {
    writeFileSync(join(worktreePath, 'src', 'app.ts'), 'export const x = 2\n')
    git(worktreePath, 'add', '-A')
    git(worktreePath, 'commit', '-q', '-m', 'second commit')
  }
  const promoted = git(worktreePath, 'rev-parse', 'HEAD')
  if (options.productionProof !== true) {
    saveItem(store.registryDir, {
      proof: {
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
      },
    })
  }
  if (options.classification === 'production') {
    setWorkspaceClassification(store.registryDir, 'production', store.ownerCredential)
  }
  writeOutcome(store.cacheDir, {
    runId,
    baseCommit: options.outcomeBaseCommit ?? baseCommit,
    validationOnly: options.outcomeValidationOnly ?? true,
    worktreePath: options.outcomeWorktreePath ?? worktreePath,
    branch: options.outcomeBranch ?? branch,
  })
  if (options.newerOutcomeRunId !== undefined) {
    const newer = options.newerOutcomeRunId
    writeOutcome(store.cacheDir, {
      runId: newer,
      baseCommit,
      validationOnly: true,
      worktreePath: join(store.cacheDir, 'port-worktrees', `F-001-${newer}`),
      branch: `port/F-001-${newer}`,
    })
  }
  if (options.dirtyWorktree === true) {
    writeFileSync(join(worktreePath, 'src', 'app.ts'), 'dirty\n')
  }
  if (options.moveHeadAfterSetup === true) {
    writeFileSync(join(worktreePath, 'src', 'app.ts'), 'moved\n')
    git(worktreePath, 'add', '-A')
    git(worktreePath, 'commit', '-q', '-m', 'moved head')
  }
  const log = new EventLog(join(store.registryDir, 'events.jsonl'))
  const event = options.event ?? 'valid'
  if (event !== 'missing') {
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
        simulated: event !== 'not-simulated',
        commit: promoted,
        baseCommit: event === 'wrong-base' ? 'f'.repeat(40) : baseCommit,
        branch: event === 'wrong-branch' ? 'port/wrong' : branch,
        worktreePath:
          event === 'wrong-worktree'
            ? join(store.cacheDir, 'port-worktrees', 'wrong-path')
            : worktreePath,
      },
    })
  }
  return {
    root,
    registryDir: store.registryDir,
    cacheDir: store.cacheDir,
    target,
    worktreePath,
    branch,
    runId,
    promoted,
    baseCommit,
    workspace: workspaceFor(root, store.registryDir, store.cacheDir, source, target),
    log,
  }
}

describe('validation proof re-anchor (ticket #214)', () => {
  it('re-anchors an old validation proof to its product-promoted commit once', () => {
    const f = prepareReanchor()
    const result = reanchorValidationProof({
      workspace: f.workspace,
      itemId: 'F-001',
      identity: 'validator',
    })
    expect(result.status).toBe('reanchored')
    expect(result.previousHead).toBe(f.baseCommit)
    expect(result.headCommit).toBe(f.promoted)
    expect(result.treeHash).toBe(computeTreeHash(f.worktreePath, f.baseCommit))
    const saved = requirePortItem(f.registryDir, 'F-001')
    const revision = saved.proof?.authoritativeValidation?.implementationRevision
    expect(saved.validationOnly).toBe(true)
    expect(saved.proof?.validationOnly).toBe(true)
    expect(revision?.headCommit).toBe(f.promoted)
    expect(revision?.treeHash).toBe(result.treeHash)
    expect(saved.proof?.behaviourChecks.map((check) => check.name)).toEqual(['app works'])
    expect(f.log.read().some((event) => event.kind === 'porting.proofReanchored')).toBe(true)
    expect(
      reanchorValidationProof({
        workspace: f.workspace,
        itemId: 'F-001',
        identity: 'validator',
      }).status,
    ).toBe('unchanged')
  })

  it('refuses non-validation workspaces and unconfigured or non-validation identities', () => {
    const production = prepareReanchor({ classification: 'production' })
    expect(() =>
      reanchorValidationProof({
        workspace: production.workspace,
        itemId: 'F-001',
        identity: 'validator',
      }),
    ).toThrow(/validation-classified workspace/)

    const f = prepareReanchor()
    const before = requirePortItem(f.registryDir, 'F-001').proof
    for (const identity of ['agent-1', 'verifier-1', 'delegate-1', 'ghost']) {
      expect(() =>
        reanchorValidationProof({
          workspace: f.workspace,
          itemId: 'F-001',
          identity,
        }),
      ).toThrow(/cannot re-anchor validation proofs/)
    }
    expect(requirePortItem(f.registryDir, 'F-001').proof).toEqual(before)
  })

  it('refuses production proofs and non-validation-only outcomes', () => {
    const productionProof = prepareReanchor({ productionProof: true })
    expect(() =>
      reanchorValidationProof({
        workspace: productionProof.workspace,
        itemId: 'F-001',
        identity: 'validator',
      }),
    ).toThrow(/no validation-only authoritative proof/)

    const outcomeProd = prepareReanchor({ outcomeValidationOnly: false })
    expect(() =>
      reanchorValidationProof({
        workspace: outcomeProd.workspace,
        itemId: 'F-001',
        identity: 'validator',
      }),
    ).toThrow(/no successful porting outcome/)
  })

  it('refuses dirty worktrees, moved heads, non-direct parents and non-canonical or mismatched worktrees', () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ dirtyWorktree: true }, /uncommitted changes/],
      [{ moveHeadAfterSetup: true }, /no validation promotion event/],
      [{ extraParentCommit: true }, /not a direct child/],
      [
        { outcomeWorktreePath: join(tempRoot('atlas-wrong-path-'), 'not-canonical') },
        /not the canonical port worktree/,
      ],
      [{ outcomeBaseCommit: 'a'.repeat(40) }, /outcome base commit/],
      [{ outcomeBranch: 'port/wrong' }, /does not match the proof-bound branch/],
      [{ newerOutcomeRunId: 'run-20261217T000002Z-newer' }, /latest validation outcome/],
    ]
    for (const [options, pattern] of cases) {
      const f = prepareReanchor(options as Parameters<typeof prepareReanchor>[0])
      expect(() =>
        reanchorValidationProof({
          workspace: f.workspace,
          itemId: 'F-001',
          identity: 'validator',
        }),
      ).toThrow(pattern)
    }
  })

  it('refuses missing or forged promotion events', () => {
    for (const event of [
      'missing',
      'wrong-branch',
      'wrong-worktree',
      'wrong-base',
      'not-simulated',
    ] as const) {
      const f = prepareReanchor({ event })
      expect(() =>
        reanchorValidationProof({
          workspace: f.workspace,
          itemId: 'F-001',
          identity: 'validator',
        }),
      ).toThrow(/no validation promotion event/)
    }
  })
})

describe('production isolation from validation-only outcomes (ticket #214)', () => {
  it('keeps production prove and promote from selecting a newer validation-only outcome', async () => {
    const root = tempRoot('atlas-reclassify-')
    const source = join(root, 'source')
    mkdirSync(source, { recursive: true })
    const target = join(root, 'target')
    initRepo(target, { 'src/app.ts': 'export const x = 1\n' })
    const store = createStore(root)
    const baseCommit = git(target, 'rev-parse', 'HEAD')
    saveItem(store.registryDir, { proof: passedProof() })
    const itemFile = join(store.registryDir, 'items', 'F-001.json')
    const before = readFileSync(itemFile, 'utf8')
    enqueueItem({ registryDir: store.registryDir, itemId: 'F-001' })
    assignQueuedItem({
      registryDir: store.registryDir,
      itemId: 'F-001',
      agentId: 'agent-1',
      targetPath: target,
      sourcePath: source,
    })
    const validationRunId = 'run-20261217T000999Z-validation-rework'
    writeOutcome(store.cacheDir, {
      runId: validationRunId,
      baseCommit,
      validationOnly: true,
      worktreePath: join(store.cacheDir, 'port-worktrees', `F-001-${validationRunId}`),
      branch: `port/F-001-${validationRunId}`,
    })
    const workspace = workspaceFor(root, store.registryDir, store.cacheDir, source, target, true)
    await expect(
      provePortedItem({ workspace, itemId: 'F-001', agentId: 'agent-1' }),
    ).rejects.toMatchObject({ code: 'ATLAS_PROVING_NO_PORTING_OUTCOME' })
    expect(() =>
      promotePortedItem({
        registryDir: store.registryDir,
        cacheDir: store.cacheDir,
        itemId: 'F-001',
      }),
    ).toThrow(/no successful porting outcome/)
    expect(readFileSync(itemFile, 'utf8')).toBe(before)
    expect(git(target, 'rev-parse', 'HEAD')).toBe(baseCommit)
  })
})
