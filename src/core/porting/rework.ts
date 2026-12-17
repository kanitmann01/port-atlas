import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { type EventLog, EventLog as EventLogCtor } from '../events/log.ts'
import { assertNotVerifierIdentity, authorizeAction, loadIdentityStore } from '../identity/store.ts'
import { JobStore } from '../jobs/store.ts'
import { assertExecutionTargetAllowed, isPathInsideOrEqual } from '../queue/job-sheet.ts'
import { loadQueueRecordForActor } from '../queue/store.ts'
import { requirePortItem } from '../registry/items.ts'
import { DB_FILE, repositoryByRole, repositoryPath, type Workspace } from '../workspace/config.ts'
import { parseNulPaths, parsePorcelainZ } from './git-status.ts'
import { computeTreeHash, portingOutcomeSchema, scanPortingOutcomes } from './prove.ts'
import {
  assertNoEscapingTrackedSymlinks,
  assertRunIdValid,
  newPortingRunId,
  type PortingResult,
} from './run-port.ts'

export interface ValidationReworkInput {
  workspace: Workspace
  itemId: string
  patchPath: string
  agentId?: string | undefined
  now?: (() => Date) | undefined
  runId?: string | undefined
  eventLog?: EventLog | undefined
}

export interface ValidationReworkResult extends PortingResult {
  runnerName: 'validation-rework'
  outcome: 'succeeded'
  validationOnly: true
}

interface GitResult {
  ok: boolean
  status: number | null
  stdout: string
  stderr: string
}

function git(
  cwd: string,
  args: readonly string[],
  options: { input?: string | undefined; trim?: boolean | undefined } = {},
): GitResult {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    ...(options.input === undefined ? {} : { input: options.input }),
  })
  if (result.error !== undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.gitFailed,
      message: `git ${args[0] ?? ''} could not run in ${cwd}`,
      why: result.error.message,
      fix: 'Check the git installation and target worktree, then retry',
      preserved: 'nothing was changed: the validation rework did not apply',
    })
  }
  const stdout = result.stdout ?? ''
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: options.trim === false ? stdout : stdout.trim(),
    stderr: (result.stderr ?? '').trim(),
  }
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '-') || 'item'
}

function statusLines(cwd: string): string[] {
  const result = git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all'], {
    trim: false,
  })
  if (!result.ok) return []
  return parsePorcelainZ(result.stdout)
    .map((entry) =>
      entry.from === undefined
        ? `${entry.code} ${entry.path}`
        : `${entry.code} ${entry.from} -> ${entry.path}`,
    )
    .slice(0, 50)
}

function validationBaseCommit(targetPath: string, cacheDir: string): string | null {
  const pointer = join(cacheDir, 'validation-target.json')
  if (!existsSync(pointer)) return null
  try {
    const parsed = JSON.parse(readFileSync(pointer, 'utf8')) as { head?: unknown }
    if (typeof parsed.head !== 'string' || !/^[0-9a-f]{40,64}$/i.test(parsed.head)) return null
    return git(targetPath, ['cat-file', '-e', `${parsed.head}^{commit}`]).ok ? parsed.head : null
  } catch {
    return null
  }
}

function acquireLaunchLock(cacheDir: string, itemId: string, runId: string, holder: string) {
  const locksDir = join(cacheDir, 'port-worktrees', '.locks')
  mkdirSync(locksDir, { recursive: true })
  const path = join(locksDir, `${sanitize(itemId)}.lock`)
  let fd: number
  try {
    fd = openSync(path, 'wx')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new AtlasError({
        code: ATLAS_CODES.portingAlreadyRunning,
        message: `Item ${itemId} already has a porting or rework launch running`,
        why: 'the per-item launch lock is held, so a second process must not write the same item at once',
        fix: 'Wait for the running operation to finish, then retry',
        preserved: 'nothing was changed: no worktree was created',
      })
    }
    throw error
  }
  try {
    writeSync(fd, `${runId}\n${holder}\n`)
  } finally {
    closeSync(fd)
  }
  return path
}

function releaseLaunchLock(path: string, runId: string): void {
  try {
    const held = readFileSync(path, 'utf8').trim().split('\n')[0]
    if (held === runId) rmSync(path, { force: true })
  } catch {
    // Releasing a lock must never fail a completed rework.
  }
}

function removeCreatedWorktree(targetPath: string, worktreePath: string, branch: string): void {
  git(targetPath, ['worktree', 'remove', '--force', worktreePath])
  git(targetPath, ['branch', '-D', branch])
}

/**
 * Validation-only rework run (ticket #214): applies an explicit correction
 * patch to a fresh canonical port worktree based on the current accumulated
 * validation base and records a normal validation-only porting outcome. No
 * target HEAD or production state is touched; proving, promotion and
 * verification then follow the ordinary product path.
 */
export function reworkValidationItem(input: ValidationReworkInput): ValidationReworkResult {
  assertRunIdValid(input.runId)
  const registryDir = input.workspace.registryDir
  const cacheDir = input.workspace.cacheDir
  const store = loadIdentityStore(registryDir)
  if (store.workspaceClassification !== 'validation') {
    throw new AtlasError({
      code: ATLAS_CODES.validationWorkspaceRequired,
      message: 'Validation rework runs only in a validation-classified workspace',
      why: `this workspace is classified ${store.workspaceClassification}; rework is an isolated validation-only correction path`,
      fix: 'Classify the workspace validation for simulation, or use normal porting in production',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  const entryItem = requirePortItem(registryDir, input.itemId)
  if (entryItem.validationOnly !== true) {
    throw new AtlasError({
      code: ATLAS_CODES.validationWorkspaceRequired,
      message: `Item ${input.itemId} is not a validation-only simulation item`,
      why: 'validation rework applies only to reached validation snapshots, never production items',
      fix: 'Use the normal porting workflow for production items',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  const queue = loadQueueRecordForActor(registryDir, { validationOnly: true })
  const entry = queue.entries.find((candidate) => candidate.itemId === input.itemId)
  if (entry === undefined || entry.state !== 'assigned' || entry.assignment === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.queueNotAssigned,
      message: `Item ${input.itemId} is not assigned to an implementation agent`,
      why: 'validation rework writes a worktree on behalf of the current job sheet holder',
      fix: 'Assign the item to its implementation agent again, then retry',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  const holder = entry.assignment.agentId
  if (
    input.agentId !== undefined &&
    input.agentId.trim() !== '' &&
    input.agentId.trim() !== holder
  ) {
    throw new AtlasError({
      code: ATLAS_CODES.portingNotHolder,
      message: `Agent ${input.agentId} does not hold item ${input.itemId}`,
      why: `the job sheet is assigned to ${holder}`,
      fix: `Retry as ${holder}, or release and reassign the item first`,
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  assertNotVerifierIdentity({
    registryDir,
    identityId: holder,
    subject: `rework item ${input.itemId}`,
  })
  const holderEntry = store.identities.find((identity) => identity.id === holder)
  if (holderEntry !== undefined) {
    authorizeAction({
      registryDir,
      identity: holder,
      action: 'board.return',
      by: holder,
      store,
    })
  }
  const previous = scanPortingOutcomes(cacheDir, input.itemId, { validationOnly: true })
  if (previous === null || previous.record.validationOnly !== true) {
    throw new AtlasError({
      code: ATLAS_CODES.portingSourceUnresolved,
      message: `Item ${input.itemId} has no successful validation-only porting outcome to inherit its pinned source binding`,
      why: 'validation rework inherits sourceCommit and sourceFiles only from the item latest successful validation-only outcome',
      fix: 'Port the item normally in the validation workspace first, then rework it',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  const targetPath = resolve(entry.assignment.targetPath)
  const sourcePath = repositoryPath(
    input.workspace,
    repositoryByRole(input.workspace.config, 'source'),
  )
  assertExecutionTargetAllowed(targetPath, sourcePath)
  if (isPathInsideOrEqual(sourcePath, targetPath)) {
    throw new AtlasError({
      code: ATLAS_CODES.portingTargetOverlapsSource,
      message: `Refusing to rework from a source inside the target: ${sourcePath} is inside ${targetPath}`,
      why: 'source and target must be disjoint roots for validation rework, or writes cannot be told apart from source edits',
      fix: 'Point the assignment at the target repository root, disjoint from the source root',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  const inside = git(targetPath, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok || inside.stdout !== 'true') {
    throw new AtlasError({
      code: ATLAS_CODES.portingTargetNotGit,
      message: `The assigned target ${targetPath} is not a git work tree`,
      why: inside.stderr === '' ? 'git rev-parse did not confirm a work tree' : inside.stderr,
      fix: 'Point the assignment at the target repository root, then retry',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  const toplevel = git(targetPath, ['rev-parse', '--show-toplevel'])
  if (
    !toplevel.ok ||
    toplevel.stdout === '' ||
    !(
      isPathInsideOrEqual(toplevel.stdout, targetPath) &&
      isPathInsideOrEqual(targetPath, toplevel.stdout)
    )
  ) {
    throw new AtlasError({
      code: ATLAS_CODES.portingTargetNotTopLevel,
      message: `The target ${targetPath} is not the git worktree root`,
      why:
        toplevel.stdout === ''
          ? 'git rev-parse --show-toplevel returned nothing'
          : `the worktree root is ${toplevel.stdout}, so rework would silently scope to a subdirectory`,
      fix: 'Point the assignment at the target repository root',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  const head = git(targetPath, ['rev-parse', 'HEAD'])
  if (!head.ok || head.stdout === '') {
    throw new AtlasError({
      code: ATLAS_CODES.portingTargetNotGit,
      message: `The target ${targetPath} has no HEAD commit`,
      why: head.stderr === '' ? 'git rev-parse HEAD returned nothing' : head.stderr,
      fix: 'Commit to the target repository first, then retry',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  const baseCommit = validationBaseCommit(targetPath, cacheDir) ?? head.stdout
  const now = input.now ?? (() => new Date())
  const runId = input.runId ?? newPortingRunId(now())
  const suffix = `${sanitize(input.itemId)}-${runId}`
  const worktreePath = join(cacheDir, 'port-worktrees', suffix)
  const branch = `port/${suffix}`
  if (
    isPathInsideOrEqual(worktreePath, sourcePath) ||
    isPathInsideOrEqual(cacheDir, sourcePath) ||
    isPathInsideOrEqual(sourcePath, cacheDir) ||
    isPathInsideOrEqual(sourcePath, worktreePath)
  ) {
    throw new AtlasError({
      code: ATLAS_CODES.portingTargetOverlapsSource,
      message: `Refusing to create the validation rework worktree inside or around the source checkout: ${worktreePath}`,
      why: 'the workspace cache and worktree must stay outside the pinned source, or writes could land in the source',
      fix: 'Move the workspace cache outside the source repository, then retry',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  if (
    isPathInsideOrEqual(cacheDir, targetPath) ||
    isPathInsideOrEqual(targetPath, cacheDir) ||
    isPathInsideOrEqual(worktreePath, targetPath) ||
    isPathInsideOrEqual(targetPath, worktreePath)
  ) {
    throw new AtlasError({
      code: ATLAS_CODES.portingTargetOverlapsSource,
      message: `Refusing to create the validation rework worktree inside the target checkout: ${worktreePath}`,
      why: 'the validation worktree must be an isolated git worktree, not a path inside the target main checkout',
      fix: 'Move the workspace cache outside the target repository, then retry',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  assertNoEscapingTrackedSymlinks(targetPath, baseCommit, worktreePath)
  const runFolder = join(cacheDir, 'runs', runId)
  if (existsSync(runFolder)) {
    throw new AtlasError({
      code: ATLAS_CODES.portingAlreadyRunning,
      message: `The validation rework run folder already exists: ${runFolder}`,
      why: 'run history is append-only and an existing run folder is never overwritten',
      fix: 'Retry with a fresh run id',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  if (existsSync(worktreePath)) {
    throw new AtlasError({
      code: ATLAS_CODES.portingAlreadyRunning,
      message: `The validation rework worktree already exists: ${worktreePath}`,
      why: 'a canonical worktree path must be new so an earlier run is never overwritten',
      fix: 'Retry with a fresh run id',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  const patchAbsolute = resolve(input.patchPath)
  let patchText: string
  try {
    patchText = readFileSync(patchAbsolute, 'utf8')
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.usage,
      message: `Could not read the rework patch ${patchAbsolute}`,
      why: error instanceof Error ? error.message : String(error),
      fix: 'Pass --patch pointing at a readable unified diff file, then retry',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  if (patchText.trim() === '') {
    throw new AtlasError({
      code: ATLAS_CODES.usage,
      message: 'The validation rework patch is empty',
      why: 'an empty patch cannot produce a corrected implementation tree',
      fix: 'Pass a non-empty unified diff, then retry',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  if (Buffer.byteLength(patchText, 'utf8') > 4 * 1024 * 1024) {
    throw new AtlasError({
      code: ATLAS_CODES.usage,
      message: 'The validation rework patch exceeds the 4 MiB bound',
      why: 'validation rework patches are focused corrections, not whole-tree transport',
      fix: 'Split the correction into smaller focused patches, then retry',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  const lock = acquireLaunchLock(cacheDir, input.itemId, runId, holder)
  let createdWorktree = false
  let runFolderCreated = false
  const startedAt = now().toISOString()
  const startedEvent: Record<string, unknown> = {
    kind: 'porting.started',
    subjectId: input.itemId,
    actor: holder,
    validationOnly: true,
    workspaceClassification: 'validation',
    time: startedAt,
    after: {
      runId,
      runner: 'validation-rework',
      worktreePath,
      branch,
      baseCommit,
      ...(previous.record.sourceCommit === null
        ? {}
        : { sourceCommit: previous.record.sourceCommit }),
      jobSheetRevision: entry.jobSheet.revision,
      rework: true,
      patchDigest: createHash('sha256').update(patchText, 'utf8').digest('hex'),
    },
  }
  const eventLog = input.eventLog ?? new EventLogCtor(join(registryDir, 'events.jsonl'))
  try {
    mkdirSync(join(cacheDir, 'port-worktrees'), { recursive: true })
    const added = git(targetPath, ['worktree', 'add', '-b', branch, worktreePath, baseCommit])
    if (!added.ok) {
      throw new AtlasError({
        code: ATLAS_CODES.gitFailed,
        message: `Could not create the validation rework worktree at ${worktreePath}`,
        why: added.stderr === '' ? 'git worktree add failed' : added.stderr,
        fix: 'Check the target repository state, then retry',
        preserved: 'nothing was changed: no worktree was created',
      })
    }
    createdWorktree = true
    const applied = git(worktreePath, ['apply', '--whitespace=nowarn', '-'], {
      input: patchText,
    })
    if (!applied.ok) {
      throw new AtlasError({
        code: ATLAS_CODES.gitFailed,
        message: `The validation rework patch does not apply to item ${input.itemId}`,
        why: applied.stderr === '' ? 'git apply failed without output' : applied.stderr,
        fix: 'Rebase the patch on the current accumulated validation base commit, then retry',
        preserved: 'nothing was changed: the new worktree was removed',
      })
    }
    const statusResult = git(
      worktreePath,
      ['status', '--porcelain', '-z', '--untracked-files=all'],
      { trim: false },
    )
    const statusEntries = statusResult.ok ? parsePorcelainZ(statusResult.stdout) : []
    const diffResult = git(worktreePath, ['diff', '--name-only', '-z', baseCommit], {
      trim: false,
    })
    const diffNames = diffResult.ok ? parseNulPaths(diffResult.stdout) : []
    const changedFiles = [
      ...new Set([...statusEntries.map((entry) => entry.path), ...diffNames]),
    ].sort()
    if (changedFiles.length === 0) {
      throw new AtlasError({
        code: ATLAS_CODES.portingNothingToPromote,
        message: `The validation rework patch for item ${input.itemId} produced no changes`,
        why: 'the applied tree matches the accumulated validation base commit',
        fix: 'Provide a patch that changes target files, then retry',
        preserved: 'nothing was changed: the new worktree was removed',
      })
    }
    const trackedStat = git(worktreePath, [
      '-c',
      'core.quotePath=false',
      'diff',
      '--stat',
      baseCommit,
    ]).stdout
    const untracked = statusEntries
      .filter((entry) => entry.code === '??')
      .map((entry) => entry.path)
    const diffStat = [trackedStat, ...untracked.map((path) => `${path} (untracked, not committed)`)]
      .filter((line) => line !== '')
      .join('\n')
      .slice(0, 8000)
    const treeHash = computeTreeHash(worktreePath, baseCommit)
    mkdirSync(runFolder, { recursive: true })
    runFolderCreated = true
    const transcriptPath = join(runFolder, 'transcript.jsonl')
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: 'result',
        runner: 'validation-rework',
        text: 'Applied an explicit validation correction patch in a new canonical port worktree.',
      })}\n`,
      'utf8',
    )
    const targetStatus = statusLines(targetPath)
    const rawResult = {
      runId,
      itemId: input.itemId,
      agentId: holder,
      runnerName: 'validation-rework' as const,
      model: null,
      outcome: 'succeeded' as const,
      worktreePath,
      branch,
      baseCommit,
      sourceCommit: previous.record.sourceCommit,
      treeHash,
      agentCommitted: false,
      changedFiles,
      diffStat,
      targetDirty: targetStatus.length > 0,
      targetStatus,
      sourceFiles: [...previous.record.sourceFiles],
      transcriptPath,
      runFolder,
      validationOnly: true as const,
    }
    const result = rawResult as ValidationReworkResult
    const validatedOutcome = portingOutcomeSchema.parse(result)
    writeFileSync(
      join(runFolder, 'outcome.json'),
      `${JSON.stringify(validatedOutcome, null, 2)}\n`,
      'utf8',
    )
    eventLog.append(startedEvent as never)
    const endedAt = now().toISOString()
    try {
      eventLog.append({
        kind: 'porting.finished',
        subjectId: input.itemId,
        actor: holder,
        validationOnly: true,
        workspaceClassification: 'validation',
        time: endedAt,
        after: {
          runId,
          runner: 'validation-rework',
          worktreePath,
          branch,
          baseCommit,
          ...(previous.record.sourceCommit === null
            ? {}
            : { sourceCommit: previous.record.sourceCommit }),
          outcome: 'succeeded',
          agentCommitted: false,
          changedFiles,
          treeHash,
          transcriptPath,
          rework: true,
        },
      })
    } catch {
      // The outcome and result stand without the duplicate finished event.
    }
    try {
      const jobs = new JobStore(join(cacheDir, DB_FILE))
      try {
        const job = jobs.create({
          name: `Validation rework ${input.itemId}`,
          type: 'porting',
          startedBy: 'cli',
          runner: 'validation-rework',
          model: null,
          validationOnly: true,
        })
        jobs.update(job.id, {
          state: 'succeeded',
          phase: 'Validation rework prepared',
          done: 1,
          total: 1,
          startedAt,
          endedAt,
          error: null,
          preserved: null,
        })
      } finally {
        jobs.close()
      }
    } catch {
      // The recorded outcome is the record.
    }
    return result
  } catch (error) {
    if (createdWorktree) removeCreatedWorktree(targetPath, worktreePath, branch)
    if (runFolderCreated) rmSync(runFolder, { recursive: true, force: true })
    throw error
  } finally {
    releaseLaunchLock(lock, runId)
  }
}
