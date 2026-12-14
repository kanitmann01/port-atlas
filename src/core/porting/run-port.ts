import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { Runner, RunnerBundle, RunnerEvent } from '../../swarm/runner.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { type EventLog, EventLog as EventLogCtor } from '../events/log.ts'
import { GraphStore } from '../graph/store.ts'
import { JobStore } from '../jobs/store.ts'
import { assertExecutionTargetAllowed } from '../queue/job-sheet.ts'
import { loadQueueRecord, releaseQueuedItem } from '../queue/store.ts'
import { DB_FILE, repositoryByRole, repositoryPath, type Workspace } from '../workspace/config.ts'

/**
 * Native porting execution (ticket #149): consume one queued, assigned job
 * sheet, create an isolated git worktree of the target repository inside the
 * workspace cache, invoke one runner adapter there in worktree mode with the
 * job sheet as its bundle, and record the outcome truthfully.
 *
 * Boundaries held here:
 * - The holder check is the gate: the item must be assigned, and the caller
 *   must be the assignment holder, or the run is refused writing nothing.
 * - The target comes from the assignment record and must stay outside the
 *   source checkout (`assertExecutionTargetAllowed` with the workspace config
 *   source path), the source stays pinned read-only, and the agent works only
 *   in the worktree, never in a sibling checkout in place.
 * - A dirty target checkout does not block the run: the worktree is added
 *   from HEAD, so the base commit is recorded and the dirt is named in the
 *   plan and the result.
 * - Success leaves the assignment assigned (returning proof is the holder's
 *   next step, ticket #150 territory); failure, cancel and timeout release
 *   the assignment through the queue store and keep the worktree for
 *   inspection. Nothing here marks proof or done.
 * - The agent commits its own work with a conventional message when it
 *   commits; Atlas never commits for it and records the uncommitted diff
 *   stat instead.
 */

export type PortingOutcome = 'succeeded' | 'failed' | 'cancelled' | 'timeout'

export interface PortingPlan {
  runId: string
  itemId: string
  agentId: string
  runnerName: string
  model: string | null
  jobSheetRevision: number
  targetPath: string
  sourcePath: string
  worktreePath: string
  branch: string
  baseCommit: string
  /** True when the target checkout had uncommitted changes (the worktree still bases on HEAD). */
  targetDirty: boolean
  targetStatus: string[]
  /** Absolute source file paths resolved from the job sheet pointers (bounded to those pointers). */
  sourceFiles: string[]
  sourcePointers: string[]
  runFolder: string
  /** The target package.json test script name when one is declared, else null. */
  targetTestScript: string | null
}

export interface PortingResult {
  runId: string
  itemId: string
  agentId: string
  runnerName: string
  model: string | null
  outcome: PortingOutcome
  worktreePath: string
  branch: string
  baseCommit: string
  headCommit?: string
  /** True when the agent committed (HEAD moved past the base commit). */
  agentCommitted: boolean
  changedFiles: string[]
  diffStat: string
  targetDirty: boolean
  targetStatus: string[]
  sourceFiles: string[]
  transcriptPath: string
  runFolder: string
  error?: { code: string; message: string }
}

export interface RunPortingInput {
  /** The workspace; supplies registryDir, cacheDir and the config source path when given. */
  workspace?: Workspace | undefined
  registryDir?: string | undefined
  cacheDir?: string | undefined
  itemId: string
  /** The caller identity; must equal the assignment holder. Defaults to the holder. */
  agentId?: string | undefined
  /** A runner instance, or a factory as `startRun` takes; one is required to execute. */
  runner?: Runner | undefined
  createRunner?: (() => Runner) | undefined
  /** The runner name for planning and records when no instance is given yet. */
  runnerName?: string | undefined
  model?: string | undefined
  timeoutMs?: number | undefined
  signal?: AbortSignal | undefined
  now?: (() => Date) | undefined
  runId?: string | undefined
  eventLog?: EventLog | undefined
  /** An injected graph store for source file resolution; the caller keeps ownership. */
  graphStore?: GraphStore | undefined
}

const ACTOR = 'porting'
const DIFF_STAT_LIMIT = 8000
const STATUS_LIMIT = 50

/** A run id that sorts by time, the swarm pattern: run-<UTC stamp>-<random>. */
export function newPortingRunId(now: Date = new Date()): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  return `run-${stamp}-${randomBytes(3).toString('hex')}`
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '-') || 'item'
}

interface GitResult {
  ok: boolean
  stdout: string
  stderr: string
}

function git(cwd: string, args: readonly string[]): GitResult {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      throw new AtlasError({
        code: ATLAS_CODES.gitMissing,
        message: 'git was not found on PATH',
        why: 'creating and inspecting the porting worktree needs git',
        fix: 'Install git, then retry',
        preserved: 'nothing was changed',
      })
    }
    throw new AtlasError({
      code: ATLAS_CODES.gitFailed,
      message: `git ${args[0] ?? ''} could not run`,
      why: result.error.message,
      fix: 'Check the target repository, then retry',
      preserved: 'nothing was changed',
    })
  }
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
  }
}

function gitLines(cwd: string, args: readonly string[]): string[] {
  const result = git(cwd, args)
  if (!result.ok) return []
  return result.stdout === '' ? [] : result.stdout.split('\n')
}

function registryDirOf(input: RunPortingInput): string {
  const dir = input.workspace?.registryDir ?? input.registryDir
  if (dir === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.usage,
      message: 'A porting run needs the workspace registry folder',
      why: 'neither a workspace nor a registryDir was given',
      fix: 'Pass the workspace (or its registryDir) naming the queue record',
      preserved: 'nothing was changed',
    })
  }
  return resolve(dir)
}

function cacheDirOf(input: RunPortingInput, registryDir: string): string {
  const dir = input.workspace?.cacheDir ?? input.cacheDir
  if (dir !== undefined) return resolve(dir)
  return join(dirname(registryDir), '.atlas')
}

function eventLogOf(input: RunPortingInput, registryDir: string): EventLog {
  return input.eventLog ?? new EventLogCtor(join(registryDir, 'events.jsonl'))
}

function runnerNameOf(input: RunPortingInput): string | undefined {
  if (input.runnerName !== undefined) return input.runnerName
  if (input.runner !== undefined) return input.runner.name
  if (input.createRunner !== undefined) return input.createRunner().name
  return undefined
}

/** Refuse a runner that cannot confine worktree writes, before anything is written. */
function assertWorktreeRunnerAllowed(runnerName: string): void {
  if (runnerName !== 'hermes') return
  throw new AtlasError({
    code: ATLAS_CODES.runnerModeUnsupported,
    message:
      'Hermes cannot run a porting execution: it has no documented tool gating, so its writes cannot be confined to the target worktree',
    why: 'chat mode documents no read-only or workspace-confined toolset switch, and faking confinement would risk edits outside the worktree',
    fix: 'Retry with --runner opencode, pi, codex or claude',
    preserved: 'nothing was changed: no worktree was created and the assignment is unchanged',
  })
}

/**
 * Resolve source files from the job sheet pointers through the graph store,
 * bounded to those pointers. A missing database or build resolves to no
 * files (the pointers themselves still travel in the bundle); the store is
 * opened read-only so planning writes nothing.
 */
function resolveSourceFiles(
  input: RunPortingInput,
  cacheDir: string,
  sourcePath: string,
  pointers: readonly string[],
): string[] {
  if (pointers.length === 0) return []
  const files = new Set<string>()
  const collect = (store: GraphStore): void => {
    for (const node of store.getNodes(pointers)) {
      const raw = node.file ?? (typeof node.props.file === 'string' ? node.props.file : undefined)
      if (raw !== undefined && raw !== '') {
        files.add(isAbsolute(raw) ? raw : join(sourcePath, raw))
      }
    }
  }
  if (input.graphStore !== undefined) {
    try {
      collect(input.graphStore)
    } catch {
      return []
    }
    return [...files]
  }
  const dbPath = join(cacheDir, DB_FILE)
  if (!existsSync(dbPath)) return []
  let store: GraphStore | undefined
  try {
    store = new GraphStore(dbPath, { readonly: true })
    collect(store)
  } catch {
    return []
  } finally {
    store?.close()
  }
  return [...files]
}

function targetTestScript(targetPath: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(join(targetPath, 'package.json'), 'utf8')) as {
      scripts?: Record<string, unknown>
    }
    return typeof raw.scripts?.test === 'string' ? 'test' : null
  } catch {
    return null
  }
}

interface Resolved {
  plan: PortingPlan
  registryDir: string
  cacheDir: string
}

/**
 * Resolve a porting plan: queue holder check, target-in-source refusal,
 * target git state, source files and the worktree path and branch. Reads
 * only: no worktree, no run folder, no event, no queue write.
 */
export function planPorting(input: RunPortingInput): PortingPlan {
  return resolvePorting(input).plan
}

function resolvePorting(input: RunPortingInput): Resolved {
  const registryDir = registryDirOf(input)
  const cacheDir = cacheDirOf(input, registryDir)
  const runnerName = runnerNameOf(input)
  if (runnerName === undefined || runnerName.trim() === '') {
    throw new AtlasError({
      code: ATLAS_CODES.usage,
      message: 'A porting run needs a runner',
      why: 'no runner instance, factory or runnerName was given',
      fix: 'Choose a runner (opencode, pi, codex or claude) and retry',
      preserved: 'nothing was changed',
    })
  }
  assertWorktreeRunnerAllowed(runnerName)

  const record = loadQueueRecord(registryDir)
  const entry = record.entries.find((candidate) => candidate.itemId === input.itemId)
  if (entry === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.queueNotQueued,
      message: `Item ${input.itemId} is not queued`,
      why: `the queue record carries no entry for ${input.itemId}`,
      fix: 'Enqueue the item first, then retry',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  if (entry.state !== 'assigned' || entry.assignment === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.queueNotAssigned,
      message: `Item ${input.itemId} is not assigned to any agent`,
      why: 'its queue entry is waiting, so no agent holds its job sheet',
      fix: 'Assign the item first, then retry',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  const agentId = input.agentId?.trim() === '' ? undefined : input.agentId
  if (agentId !== undefined && agentId !== entry.assignment.agentId) {
    throw new AtlasError({
      code: ATLAS_CODES.portingNotHolder,
      message: `Agent ${agentId} does not hold item ${input.itemId}`,
      why: `the job sheet is assigned to ${entry.assignment.agentId}, and only the holder may launch its porting execution`,
      fix: `Retry as ${entry.assignment.agentId}, or release and reassign the item first`,
      preserved: 'nothing was changed: no worktree was created and the assignment is unchanged',
    })
  }
  const holder = entry.assignment.agentId

  const targetPath = resolve(entry.assignment.targetPath)
  const sourcePath =
    input.workspace === undefined
      ? resolve(entry.assignment.sourcePath)
      : repositoryPath(input.workspace, repositoryByRole(input.workspace.config, 'source'))
  assertExecutionTargetAllowed(targetPath, sourcePath)

  const inside = git(targetPath, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok || inside.stdout !== 'true') {
    throw new AtlasError({
      code: ATLAS_CODES.portingTargetNotGit,
      message: `The target ${targetPath} is not a git work tree`,
      why: inside.stderr === '' ? 'git rev-parse did not confirm a work tree' : inside.stderr,
      fix: 'Point the assignment at the target git repository, then retry',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  const head = git(targetPath, ['rev-parse', 'HEAD'])
  if (!head.ok || head.stdout === '') {
    throw new AtlasError({
      code: ATLAS_CODES.portingTargetNotGit,
      message: `The target ${targetPath} has no HEAD commit to port onto`,
      why: head.stderr === '' ? 'git rev-parse HEAD returned nothing' : head.stderr,
      fix: 'Commit to the target repository first, then retry',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  const targetStatus = gitLines(targetPath, ['status', '--porcelain']).slice(0, STATUS_LIMIT)
  const now = input.now ?? (() => new Date())
  const runId = input.runId ?? newPortingRunId(now())
  const suffix = `${sanitize(input.itemId)}-${runId}`
  const sourceFiles = resolveSourceFiles(input, cacheDir, sourcePath, entry.jobSheet.sourcePointers)
  const plan: PortingPlan = {
    runId,
    itemId: input.itemId,
    agentId: holder,
    runnerName,
    model: input.model ?? null,
    jobSheetRevision: entry.jobSheet.revision,
    targetPath,
    sourcePath,
    worktreePath: join(cacheDir, 'port-worktrees', suffix),
    branch: `port/${suffix}`,
    baseCommit: head.stdout,
    targetDirty: targetStatus.length > 0,
    targetStatus,
    sourceFiles,
    sourcePointers: [...entry.jobSheet.sourcePointers],
    runFolder: join(cacheDir, 'runs', runId),
    targetTestScript: targetTestScript(targetPath),
  }
  return { plan, registryDir, cacheDir }
}

/** The bundle content an agent receives: job sheet, source files, worktree-only instructions. */
export function buildPortingBundle(plan: PortingPlan, jobSheet: unknown): string {
  const lines = [
    'You are porting one item from the pinned source into the target, one-to-one.',
    `Implement in THIS worktree only: ${plan.worktreePath} (branch ${plan.branch}, base ${plan.baseCommit}).`,
    'Read the source at the absolute source paths below; the source is pinned read-only and must never be edited.',
    'Follow the behaviours in the job sheet. Internal code shape follows target conventions; observable behaviour stays faithful to the source.',
    plan.targetTestScript === null
      ? 'Run the target tests if the worktree package.json declares them.'
      : `Run the target tests declared in the worktree package.json (script: ${plan.targetTestScript}) when you finish.`,
    'Commit your work with a conventional message (type(scope): imperative subject), for example feat(<area>): port <item>.',
    'If you do not commit, Atlas records the uncommitted diff stat and does NOT commit for you.',
    'Do not mark anything done and do not record proof: returning proof is a separate later step by the assignment holder.',
    '',
    'Source files (read-only, absolute):',
    ...(plan.sourceFiles.length === 0
      ? ['(none resolved from the graph; use the source pointers in the job sheet)']
      : plan.sourceFiles.map((file) => `- ${file}`)),
    '',
    'Job sheet (JSON):',
    JSON.stringify(jobSheet, null, 2),
  ]
  return `${lines.join('\n')}\n`
}

function statusPaths(lines: readonly string[]): string[] {
  return lines.map((line) => {
    const rest = line.length > 3 ? line.slice(3) : line
    const arrow = rest.lastIndexOf(' -> ')
    const path = arrow === -1 ? rest : rest.slice(arrow + 4)
    return path.replace(/^"|"$/g, '')
  })
}

/**
 * Execute one porting run in an isolated target worktree. Refusals before
 * the run starts (holder mismatch, target inside the source, runner that
 * cannot confine writes, target not a git work tree) throw a coded
 * AtlasError writing nothing. A runner failure, cancel or timeout returns a
 * failed result, releases the assignment and keeps the worktree.
 */
export async function runPorting(input: RunPortingInput): Promise<PortingResult> {
  const { plan, registryDir, cacheDir } = resolvePorting(input)
  const runner = input.runner ?? input.createRunner?.()
  if (runner === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.usage,
      message: 'A porting run needs a runner',
      why: 'no runner instance or createRunner factory was given',
      fix: 'Pass a runner or a createRunner factory, then retry',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  const eventLog = eventLogOf(input, registryDir)
  const record = loadQueueRecord(registryDir)
  const entry = record.entries.find((candidate) => candidate.itemId === plan.itemId)
  if (entry === undefined) throw new Error(`queue entry vanished for ${plan.itemId}`)

  mkdirSync(join(cacheDir, 'port-worktrees'), { recursive: true })
  mkdirSync(plan.runFolder, { recursive: true })
  const added = git(plan.targetPath, [
    'worktree',
    'add',
    '-b',
    plan.branch,
    plan.worktreePath,
    'HEAD',
  ])
  if (!added.ok) {
    throw new AtlasError({
      code: ATLAS_CODES.gitFailed,
      message: `Could not create the porting worktree at ${plan.worktreePath}`,
      why: added.stderr === '' ? 'git worktree add failed' : added.stderr,
      fix: 'Check the target repository state, then retry',
      preserved:
        'the assignment is unchanged and no agent ran; remove any partial worktree folder before retrying',
    })
  }
  const bundleContent = buildPortingBundle(plan, entry.jobSheet)
  const bundle: RunnerBundle = { content: bundleContent, fileName: 'bundle.json' }
  writeFileSync(join(plan.runFolder, 'bundle.json'), bundleContent, 'utf8')
  const transcriptPath = join(plan.runFolder, 'transcript.jsonl')
  writeFileSync(transcriptPath, '', 'utf8')

  const startedAt = (input.now ?? (() => new Date()))().toISOString()
  eventLog.append({
    kind: 'porting.started',
    subjectId: plan.itemId,
    actor: plan.agentId,
    time: startedAt,
    after: {
      runId: plan.runId,
      runner: plan.runnerName,
      ...(plan.model === null ? {} : { model: plan.model }),
      worktreePath: plan.worktreePath,
      branch: plan.branch,
      baseCommit: plan.baseCommit,
      jobSheetRevision: plan.jobSheetRevision,
    },
  })

  const jobs = new JobStore(join(cacheDir, DB_FILE))
  let jobId: string | undefined
  try {
    const job = jobs.create({
      name: `Porting run ${plan.itemId}`,
      type: 'porting',
      startedBy: 'cli',
      runner: plan.runnerName,
      model: plan.model,
    })
    jobId = job.id
    jobs.update(job.id, {
      state: 'running',
      startedAt,
      phase: 'Porting in worktree',
      total: 1,
    })

    const events: RunnerEvent[] = []
    let failure: { code: string; message: string } | undefined
    let sawResult = false
    try {
      for await (const event of runner.run(bundle, {
        cwd: plan.worktreePath,
        mode: 'worktree',
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })) {
        events.push(event)
        if (event.type === 'result') sawResult = true
        if (event.type === 'error') {
          failure ??= { code: event.code ?? ATLAS_CODES.runnerFailed, message: event.message }
        }
      }
    } catch (error) {
      failure ??= {
        code: error instanceof AtlasError ? error.code : ATLAS_CODES.runFailed,
        message: error instanceof Error ? error.message : String(error),
      }
    } finally {
      // A file-transported bundle lands in the worktree cwd by adapter design;
      // Atlas owns that artifact and removes it before reading git state.
      rmSync(join(plan.worktreePath, bundle.fileName), { force: true })
    }
    writeFileSync(
      transcriptPath,
      `${events.map((event) => JSON.stringify(event)).join('\n')}${events.length === 0 ? '' : '\n'}`,
      'utf8',
    )

    const cancelled = input.signal?.aborted === true
    let outcome: PortingOutcome
    if (cancelled) {
      outcome = 'cancelled'
      failure ??= { code: ATLAS_CODES.runCancelled, message: 'The porting run was cancelled' }
    } else if (failure?.code === ATLAS_CODES.runnerTimeout) {
      outcome = 'timeout'
    } else if (failure !== undefined || !sawResult) {
      outcome = 'failed'
      failure ??= {
        code: ATLAS_CODES.runnerFailed,
        message: 'The runner ended without a result',
      }
    } else {
      outcome = 'succeeded'
    }

    const headAfter = git(plan.worktreePath, ['rev-parse', 'HEAD'])
    const headCommit = headAfter.ok ? headAfter.stdout : plan.baseCommit
    const agentCommitted = headCommit !== plan.baseCommit
    const porcelain = gitLines(plan.worktreePath, ['status', '--porcelain'])
    const diffNames = gitLines(plan.worktreePath, ['diff', '--name-only', plan.baseCommit])
    const changedFiles = [...new Set([...statusPaths(porcelain), ...diffNames])].sort()
    const trackedStat = git(plan.worktreePath, ['diff', '--stat', plan.baseCommit]).stdout
    // Untracked files never appear in a diff stat, so name them explicitly:
    // an agent that did not commit still leaves a truthful record.
    const untracked = statusPaths(porcelain.filter((line) => line.startsWith('??')))
    const diffStat = [trackedStat, ...untracked.map((path) => `${path} (untracked, not committed)`)]
      .filter((line) => line !== '')
      .join('\n')
      .slice(0, DIFF_STAT_LIMIT)

    if (outcome !== 'succeeded') {
      releaseQueuedItem({
        registryDir,
        itemId: plan.itemId,
        by: plan.agentId,
        eventLog,
        ...(input.now === undefined ? {} : { now: input.now }),
      })
    }

    const endedAt = (input.now ?? (() => new Date()))().toISOString()
    eventLog.append({
      kind: 'porting.finished',
      subjectId: plan.itemId,
      actor: plan.agentId,
      time: endedAt,
      after: {
        runId: plan.runId,
        runner: plan.runnerName,
        ...(plan.model === null ? {} : { model: plan.model }),
        worktreePath: plan.worktreePath,
        branch: plan.branch,
        baseCommit: plan.baseCommit,
        ...(agentCommitted ? { headCommit, commit: headCommit } : {}),
        outcome,
        agentCommitted,
        changedFiles,
      },
    })

    const preserved = `worktree kept at ${plan.worktreePath} for inspection`
    jobs.update(job.id, {
      state:
        outcome === 'succeeded' ? 'succeeded' : outcome === 'cancelled' ? 'cancelled' : 'failed',
      phase: `Porting ${outcome}`,
      done: outcome === 'succeeded' ? 1 : 0,
      total: 1,
      endedAt,
      error:
        outcome === 'succeeded' || failure === undefined
          ? null
          : {
              code: failure.code,
              message: failure.message,
              why:
                outcome === 'timeout'
                  ? 'the runner did not finish within its timeout'
                  : outcome === 'cancelled'
                    ? 'the porting run was cancelled before the agent finished'
                    : 'the runner ended in failure',
              preserved,
            },
      preserved: outcome === 'succeeded' ? null : preserved,
    })

    const result: PortingResult = {
      runId: plan.runId,
      itemId: plan.itemId,
      agentId: plan.agentId,
      runnerName: plan.runnerName,
      model: plan.model,
      outcome,
      worktreePath: plan.worktreePath,
      branch: plan.branch,
      baseCommit: plan.baseCommit,
      ...(agentCommitted ? { headCommit } : {}),
      agentCommitted,
      changedFiles,
      diffStat,
      targetDirty: plan.targetDirty,
      targetStatus: plan.targetStatus,
      sourceFiles: plan.sourceFiles,
      transcriptPath,
      runFolder: plan.runFolder,
      ...(outcome === 'succeeded' || failure === undefined ? {} : { error: failure }),
    }
    writeFileSync(
      join(plan.runFolder, 'outcome.json'),
      `${JSON.stringify(result, null, 2)}\n`,
      'utf8',
    )
    return result
  } finally {
    jobs.close()
  }
}
