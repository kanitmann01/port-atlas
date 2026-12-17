import { spawnSync } from 'node:child_process'
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { type EventLog, EventLog as EventLogCtor } from '../events/log.ts'
import { assertNotVerifierIdentity, isValidationWorkspace } from '../identity/store.ts'
import { JobStore } from '../jobs/store.ts'
import { loadQueueRecord, loadQueueRecordForActor, releaseQueuedItem } from '../queue/store.ts'
import { requirePortItem, savePortItem } from '../registry/items.ts'
import { DB_FILE, samePath, type Workspace } from '../workspace/config.ts'
import { parseNulPaths, parsePorcelainZ, statusEntryLine } from './git-status.ts'
import { computeTreeHash, type PortingOutcomeRecord, portingOutcomeSchema } from './prove.ts'
import { portingBundleFileName } from './run-port.ts'

/**
 * Governed promotion (ticket #159): commit the proven, uncommitted porting
 * worktree diff on its own `port/<item>-<run>` branch under Atlas's hand,
 * then fast-forward the target checkout HEAD to that commit. Porting
 * adapters are edit-only and never commit (#149), and proving records
 * machine proof without committing either (#150), so without promotion
 * proven work is invisible to `atlas build`, which pins the target HEAD.
 *
 * Gates, in order, each a coded refusal writing nothing (before the commit
 * step) or leaving the commit on its branch with the target untouched
 * (the fast-forward step):
 * - Outcome: the latest successful porting outcome for the item, scanned
 *   from cache/runs by folder name newest first and zod-validated against
 *   the writer shape (#150 trust boundary). A malformed outcome anywhere
 *   refuses ATLAS_PORTING_PROMOTE_OUTCOME_INVALID; no successful outcome
 *   refuses ATLAS_PORTING_PROMOTE_NO_OUTCOME. The recorded worktree path
 *   must be the canonical cacheDir/port-worktrees/<item>-<run> path.
 * - Holder: the assignment must still be held by the outcome's agent. The
 *   promotion actor is Atlas itself on behalf of that holder's proven
 *   work, so a released or reassigned assignment refuses
 *   ATLAS_PORTING_PROMOTE_HOLDER_MISMATCH: the worktree belongs to the old
 *   holder's run. A caller agentId, when given, must also be that holder.
 * - Proof: the item proof must exist with at least one behaviour check and
 *   every check passed (machine prove evidence, #150 semantics, results
 *   only). Missing or failed proof refuses ATLAS_PORTING_NOT_PROVEN.
 * - Worktree: the recorded worktree must exist, be the git toplevel, share
 *   the assignment target's common git dir, and sit on the recorded
 *   branch, else ATLAS_PORTING_PROMOTE_WORKTREE_MISMATCH.
 * - Bundle artifact: a present port-bundle-<run>.json in the worktree
 *   status refuses ATLAS_PORTING_PROMOTE_BUNDLE_ARTIFACT naming it, rather
 *   than committing Atlas transport into the target.
 *
 * Execution: `git add -A` in the worktree (gitignore respected). When
 * HEAD still equals the outcome base and nothing is staged, promotion
 * refuses ATLAS_PORTING_NOTHING_TO_PROMOTE and makes no commit. When the
 * porting run already committed (HEAD ahead of base, clean tree), that
 * existing tip is promoted as-is and Atlas commits nothing new. Otherwise
 * Atlas commits the staged diff with subject `feat: port <title>
 * (<itemId>)` and a body naming the item, run and branch. Identity is the
 * target repository's configured user.name/user.email when both are set,
 * else a per-invocation `-c` fallback (kanitmann01 noreply address): the
 * fallback is passed only to the commit command and never written to any
 * git config.
 *
 * The target fast-forward is `git merge --ff-only <branch>` in the target
 * checkout, never a force. A diverged or non-fast-forward target refuses
 * ATLAS_PORTING_PROMOTE_DIVERGED: the promotion commit stays on the port
 * branch (worktree kept for inspection or retry) and the target HEAD is
 * verified unchanged in that path. Success records a `porting.promoted`
 * event and a `promote` job (started by the holder), and leaves the
 * worktree and branch in place: cleanup is a later operations step.
 *
 * Queue release (ticket #178): a successful fast-forward is the terminal
 * port-lifecycle transition for the holder, so promotion then releases
 * the queue assignment through the holder-scoped `releaseQueuedItem`
 * semantics (recording `queue.released`). Release happens only after the
 * merge succeeds and only while the original holder still holds the
 * assignment; every refusal path above leaves the assignment in place
 * for retry or re-port, and a mid-promotion reassignment is never
 * released from under its new holder. Release cannot conflict with proof
 * return (`recordAgentReturn` in prove): proving already recorded its
 * return before promotion is attempted, and release is the last step of
 * a landed promotion, not a precondition of any later proof write.
 */

export interface PromotePortedItemInput {
  workspace?: Workspace | undefined
  registryDir?: string | undefined
  cacheDir?: string | undefined
  itemId: string
  /** Optional caller identity; when given it must be the assignment holder. */
  agentId?: string | undefined
  /** Bound acting identity for validation simulation queue release and attribution. */
  identityId?: string | undefined
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
}

export interface PromotionPlan {
  itemId: string
  itemTitle: string
  holderAgentId: string
  portingRunId: string
  worktreePath: string
  targetPath: string
  branch: string
  baseCommit: string
  headCommit: string
  targetHead: string
  /** Status lines from `git status --porcelain -z`, exact and unquoted (`old -> new` for renames). */
  status: string[]
  /** Exact repo-relative paths parsed from the status records (new path for renames). */
  changedFiles: string[]
  bundleFileName: string
  agentCommitted: boolean
  validationOnly?: boolean
}

export interface PromotionResult {
  itemId: string
  itemTitle: string
  holderAgentId: string
  portingRunId: string
  worktreePath: string
  targetPath: string
  branch: string
  baseCommit: string
  /** Worktree HEAD before promotion committed anything. */
  headCommit: string
  /** The commit the target now points at (newly made, or the pre-existing branch tip). */
  commit: string
  /** True when promotion made the commit; false when the branch tip already carried it. */
  committedByPromote: boolean
  targetHeadBefore: string
  targetHeadAfter: string
  changedFiles: string[]
  /** True when successful promotion released the holder's queue assignment. */
  queueReleased: boolean
  /** Present and true when the landed promotion skipped queue release (reassigned holder or release failure). */
  skippedQueueRelease?: boolean
  /** True when validation-classified workspace simulation recorded this promotion without touching the target. */
  validationOnly?: boolean
  /** True when the promotion was only simulated and no git commit or target fast-forward happened. */
  simulated?: boolean
}

const FALLBACK_NAME = 'kanitmann01'
const FALLBACK_EMAIL = 'kanitmann01@users.noreply.github.com'

interface GitResult {
  ok: boolean
  status: number | null
  stdout: string
  stderr: string
}

function git(cwd: string, args: readonly string[], trim = true): GitResult {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      throw new AtlasError({
        code: ATLAS_CODES.gitMissing,
        message: 'git was not found on PATH',
        why: 'promotion needs git',
        fix: 'Install git, then retry',
        preserved: 'nothing was changed',
      })
    }
    throw new AtlasError({
      code: ATLAS_CODES.gitFailed,
      message: `git ${args[0] ?? ''} could not run in ${cwd}`,
      why: result.error.message,
      fix: 'Check the porting worktree and target, then retry',
      preserved: 'nothing was changed',
    })
  }
  const stdout = result.stdout ?? ''
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: trim ? stdout.trim() : stdout,
    stderr: (result.stderr ?? '').trim(),
  }
}

function registryDirOf(input: PromotePortedItemInput): string {
  const dir = input.workspace?.registryDir ?? input.registryDir
  if (dir === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.usage,
      message: 'A promotion needs the workspace registry folder',
      why: 'neither a workspace nor a registryDir was given',
      fix: 'Pass the workspace (or its registryDir) naming the item',
      preserved: 'nothing was changed',
    })
  }
  return resolve(dir)
}

function cacheDirOf(input: PromotePortedItemInput, registryDir: string): string {
  const dir = input.workspace?.cacheDir ?? input.cacheDir
  if (dir !== undefined) return resolve(dir)
  return join(dirname(registryDir), '.atlas')
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '-') || 'item'
}

function outcomeInvalid(path: string, why: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.portingPromoteOutcomeInvalid,
    message: `The porting outcome at ${path} is invalid and cannot be trusted as promotion input`,
    why,
    fix: 'Re-run the porting execution for this item so a fresh outcome is recorded, then retry',
    preserved: 'nothing was changed: no commit was made and the target was not touched',
  })
}

interface OutcomeCandidate {
  folder: string
  record: PortingOutcomeRecord
}

/**
 * Scan cache/runs for outcome.json files, newest folder first, the #150
 * pattern: selection is by folder run id, never by a field inside the
 * JSON, and a malformed outcome anywhere refuses coded.
 */
function scanOutcomes(
  cacheDir: string,
  itemId: string,
  options: { validationOnly?: boolean | undefined } = {},
): OutcomeCandidate | null {
  const wantValidation = options.validationOnly === true
  const runsDir = join(cacheDir, 'runs')
  if (!existsSync(runsDir)) return null
  const folders = readdirSync(runsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a))
  let selected: OutcomeCandidate | null = null
  for (const folder of folders) {
    const outcomePath = join(runsDir, folder, 'outcome.json')
    if (!existsSync(outcomePath)) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(outcomePath, 'utf8'))
    } catch (error) {
      throw outcomeInvalid(
        outcomePath,
        `outcome.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const validated = portingOutcomeSchema.safeParse(parsed)
    if (!validated.success) {
      const issues = validated.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')
      throw outcomeInvalid(
        outcomePath,
        `outcome.json does not match the porting writer shape: ${issues}`,
      )
    }
    const record = validated.data
    if (record.runId !== folder) {
      throw outcomeInvalid(
        outcomePath,
        `outcome runId "${record.runId}" does not equal its folder name "${folder}"`,
      )
    }
    if (
      selected === null &&
      record.itemId === itemId &&
      record.outcome === 'succeeded' &&
      (record.validationOnly === true) === wantValidation
    ) {
      selected = { folder, record }
    }
  }
  return selected
}

function gitCommonDir(cwd: string): string | null {
  const result = git(cwd, ['rev-parse', '--git-common-dir'])
  if (!result.ok || result.stdout === '') return null
  return resolve(cwd, result.stdout)
}

interface Resolved {
  plan: PromotionPlan
  registryDir: string
  cacheDir: string
  outcome: PortingOutcomeRecord
}

/**
 * Resolve a promotion plan: validated latest successful outcome, holder
 * still holding the assignment, passed machine proof, and the recorded
 * worktree verified against the assignment target and branch. Reads only:
 * no commit, no event, no job, no target write.
 */
export function planPromotion(input: PromotePortedItemInput): PromotionPlan {
  return resolvePromotion(input).plan
}

function resolvePromotion(input: PromotePortedItemInput): Resolved {
  const registryDir = registryDirOf(input)
  const cacheDir = cacheDirOf(input, registryDir)
  const item = requirePortItem(registryDir, input.itemId)
  const validationOnly = isValidationWorkspace(registryDir)

  const candidate = scanOutcomes(cacheDir, input.itemId, { validationOnly })
  if (candidate === null) {
    throw new AtlasError({
      code: ATLAS_CODES.portingPromoteNoOutcome,
      message: `Item ${input.itemId} has no successful porting outcome to promote`,
      why: `no outcome.json under ${join(cacheDir, 'runs')} records a succeeded ${validationOnly ? 'validation-only' : 'production'} run for ${input.itemId}`,
      fix: 'Port the item first (atlas run port), then retry',
      preserved: 'nothing was changed: no commit was made and the target was not touched',
    })
  }
  const outcome = candidate.record
  const outcomePath = join(cacheDir, 'runs', candidate.folder, 'outcome.json')
  const worktreePath = resolve(outcome.worktreePath)
  const expectedWorktree = resolve(
    join(cacheDir, 'port-worktrees', `${sanitize(input.itemId)}-${candidate.folder}`),
  )
  if (!samePath(worktreePath, expectedWorktree)) {
    throw outcomeInvalid(
      outcomePath,
      `recorded worktreePath ${worktreePath} is not the canonical ${expectedWorktree} for run ${candidate.folder}`,
    )
  }

  const queueRecord = validationOnly
    ? loadQueueRecordForActor(registryDir, { validationOnly: true })
    : loadQueueRecord(registryDir)
  const entry = queueRecord.entries.find((candidateEntry) => candidateEntry.itemId === input.itemId)
  const holder =
    entry?.state === 'assigned' && entry.assignment !== undefined ? entry.assignment.agentId : null
  const agentId = input.agentId?.trim() === '' ? undefined : input.agentId
  if (holder !== null) {
    assertNotVerifierIdentity({
      registryDir,
      identityId: holder,
      subject: `promote item ${input.itemId}`,
    })
  }
  if (agentId !== undefined) {
    assertNotVerifierIdentity({
      registryDir,
      identityId: agentId,
      subject: `promote item ${input.itemId}`,
    })
  }
  if (
    holder === null ||
    holder !== outcome.agentId ||
    (agentId !== undefined && agentId !== holder)
  ) {
    throw new AtlasError({
      code: ATLAS_CODES.portingPromoteHolderMismatch,
      message: `Item ${input.itemId} is not held by the agent of its latest porting run`,
      why:
        holder === null
          ? `porting run ${outcome.runId} was made for ${outcome.agentId}, but the item is no longer assigned (released or reassigned after proving), so its worktree belongs to that old holder run`
          : `the assignment is held by ${holder} but porting run ${outcome.runId} was made for ${outcome.agentId}${agentId !== undefined && agentId !== holder ? `, and the caller named ${agentId}` : ''}`,
      fix: 'Reassign the item to the porting agent and re-port and re-prove, then retry',
      preserved: 'nothing was changed: no commit was made and the target was not touched',
    })
  }
  const assignment = entry?.state === 'assigned' ? entry.assignment : undefined
  const targetPath = resolve(assignment?.targetPath ?? '')

  const checks = item.proof?.behaviourChecks ?? []
  if (!validationOnly && item.proof?.validationOnly === true) {
    throw new AtlasError({
      code: ATLAS_CODES.portingNotProven,
      message: `Item ${input.itemId} has only validation-only proof and cannot be promoted in production`,
      why: 'validation simulation evidence never qualifies a production promotion',
      fix: 'Prove the item in a production-classified workspace as the assignment holder, then retry',
      preserved: 'nothing was changed: no commit was made and the target was not touched',
    })
  }
  if (checks.length === 0 || checks.some((check) => check.result !== 'passed')) {
    throw new AtlasError({
      code: ATLAS_CODES.portingNotProven,
      message: `Item ${input.itemId} has no passed machine proof to promote`,
      why:
        checks.length === 0
          ? 'the item proof carries no behaviour checks, so no machine proving run (#150) has returned passed evidence for it yet'
          : `${checks.filter((check) => check.result !== 'passed').length} of ${checks.length} behaviour check(s) are not passed`,
      fix: 'Prove the item first (atlas run prove) until every check passes, then retry',
      preserved: 'nothing was changed: no commit was made and the target was not touched',
    })
  }

  const mismatch = (message: string, why: string): AtlasError =>
    new AtlasError({
      code: ATLAS_CODES.portingPromoteWorktreeMismatch,
      message,
      why,
      fix: 'Re-run the porting execution for this item, then retry',
      preserved: 'nothing was changed: no commit was made and the target was not touched',
    })
  if (!existsSync(worktreePath)) {
    throw mismatch(
      `The porting worktree for item ${input.itemId} is missing: ${worktreePath}`,
      `porting run ${outcome.runId} recorded this worktree, but it no longer exists`,
    )
  }
  const toplevel = git(worktreePath, ['rev-parse', '--show-toplevel'])
  const worktreeCommon = gitCommonDir(worktreePath)
  const targetCommon = existsSync(targetPath) ? gitCommonDir(targetPath) : null
  if (
    !toplevel.ok ||
    !samePath(toplevel.stdout, worktreePath) ||
    worktreeCommon === null ||
    targetCommon === null ||
    !samePath(worktreeCommon, targetCommon)
  ) {
    throw mismatch(
      `The recorded worktree ${worktreePath} is not a git worktree of the assigned target ${targetPath}`,
      `worktree common dir ${worktreeCommon ?? '(none)'} does not match the target common dir ${targetCommon ?? '(none)'}, or the worktree root check failed`,
    )
  }
  const head = git(worktreePath, ['rev-parse', 'HEAD'])
  if (!head.ok || head.stdout === '') {
    throw mismatch(
      `The porting worktree ${worktreePath} has no HEAD commit`,
      head.stderr === '' ? 'git rev-parse HEAD returned nothing' : head.stderr,
    )
  }
  const branchNow = git(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (!branchNow.ok || branchNow.stdout !== outcome.branch) {
    throw mismatch(
      `The worktree branch ${branchNow.ok ? branchNow.stdout : '(unreadable)'} does not match the recorded porting branch ${outcome.branch}`,
      `porting run ${outcome.runId} recorded branch ${outcome.branch}, and promotion must commit that exact branch`,
    )
  }
  const targetHead = git(targetPath, ['rev-parse', 'HEAD'])
  if (!targetHead.ok || targetHead.stdout === '') {
    throw mismatch(
      `The assigned target ${targetPath} has no HEAD commit to fast-forward`,
      targetHead.stderr === '' ? 'git rev-parse HEAD returned nothing' : targetHead.stderr,
    )
  }
  const statusResult = git(
    worktreePath,
    ['status', '--porcelain', '-z', '--untracked-files=all'],
    false,
  )
  const statusEntries = statusResult.ok ? parsePorcelainZ(statusResult.stdout) : []
  const status = statusEntries.map(statusEntryLine)
  const plan: PromotionPlan = {
    itemId: input.itemId,
    itemTitle: item.title,
    holderAgentId: holder,
    portingRunId: outcome.runId,
    worktreePath,
    targetPath,
    branch: outcome.branch,
    baseCommit: outcome.baseCommit,
    headCommit: head.stdout,
    targetHead: targetHead.stdout,
    status,
    changedFiles: statusEntries.map((entry) => entry.path),
    bundleFileName: portingBundleFileName(outcome.runId),
    agentCommitted: outcome.agentCommitted,
    ...(validationOnly ? { validationOnly: true } : {}),
  }
  return { plan, registryDir, cacheDir, outcome }
}

function everyOk(label: string, result: GitResult, cwd: string): void {
  if (result.ok) return
  throw new AtlasError({
    code: ATLAS_CODES.gitFailed,
    message: `git ${label} failed in ${cwd}`,
    why: result.stderr === '' ? `git ${label} exited without output` : result.stderr,
    fix: 'Check the porting worktree and target, then retry',
    preserved: 'see the preserved note on the promotion refusal: no fast-forward was forced',
  })
}

/**
 * Commit the proven worktree diff on its port branch and fast-forward the
 * target HEAD to it. See the module docstring for the gates, identity
 * rule, and the diverged-target guarantee.
 */
export function promotePortedItem(input: PromotePortedItemInput): PromotionResult {
  const resolved = resolvePromotion(input)
  const { plan, registryDir, cacheDir } = resolved
  const now = input.now ?? (() => new Date())
  const startedAt = now().toISOString()

  if (plan.changedFiles.includes(plan.bundleFileName)) {
    throw new AtlasError({
      code: ATLAS_CODES.portingPromoteBundleArtifact,
      message: `Refusing to promote item ${plan.itemId}: the bundle transport artifact ${plan.bundleFileName} is present in the porting worktree`,
      why: `${plan.bundleFileName} is Atlas bundle transport for porting run ${plan.portingRunId}, never ported work, and committing it would land it in the target`,
      fix: `Remove ${plan.bundleFileName} from ${plan.worktreePath}, then retry`,
      preserved: 'nothing was changed: no commit was made and the target was not touched',
    })
  }

  if (plan.validationOnly === true) {
    return simulatePromotion(input, resolved, startedAt)
  }

  const targetHeadBefore = plan.targetHead
  let commit: string
  let committedByPromote = false
  if (plan.headCommit !== plan.baseCommit && plan.status.length === 0) {
    // The porting run already committed its tip on this branch: promote
    // that commit as-is, committing nothing new.
    commit = plan.headCommit
  } else {
    everyOk('add', git(plan.worktreePath, ['add', '-A']), plan.worktreePath)
    const staged = git(plan.worktreePath, ['diff', '--cached', '--quiet'])
    if (staged.status === 0) {
      throw new AtlasError({
        code: ATLAS_CODES.portingNothingToPromote,
        message: `Item ${plan.itemId} has nothing to promote: the porting worktree matches its base commit`,
        why: `worktree HEAD is the outcome base ${plan.baseCommit} with no staged or unstaged changes, so a promotion commit would be empty`,
        fix: 'Make the ported changes in the worktree (or re-run the port), then retry',
        preserved: 'nothing was changed: no commit was made and the target was not touched',
      })
    }
    if (staged.status !== 1) {
      everyOk('diff', staged, plan.worktreePath)
    }
    const targetName = git(plan.targetPath, ['config', 'user.name'])
    const targetEmail = git(plan.targetPath, ['config', 'user.email'])
    const identityArgs: string[] =
      targetName.ok && targetName.stdout !== '' && targetEmail.ok && targetEmail.stdout !== ''
        ? []
        : ['-c', `user.name=${FALLBACK_NAME}`, '-c', `user.email=${FALLBACK_EMAIL}`]
    const cleanTitle = plan.itemTitle.replace(/\s+/g, ' ').trim()
    const subject = `feat: port ${cleanTitle} (${plan.itemId})`
    const body = [
      `Port Atlas item ${plan.itemId}: ${cleanTitle}`,
      `Porting run: ${plan.portingRunId}`,
      `Branch: ${plan.branch}`,
      `Base commit: ${plan.baseCommit}`,
    ].join('\n')
    const committed = git(plan.worktreePath, [
      ...identityArgs,
      'commit',
      '-q',
      '-m',
      subject,
      '-m',
      body,
    ])
    if (!committed.ok) {
      throw new AtlasError({
        code: ATLAS_CODES.gitFailed,
        message: `Could not commit the proven worktree diff for item ${plan.itemId}`,
        why: committed.stderr === '' ? 'git commit failed without output' : committed.stderr,
        fix: 'Check the porting worktree git state, then retry',
        preserved: 'the changes stay staged in the worktree and the target was not touched',
      })
    }
    committedByPromote = true
    const head = git(plan.worktreePath, ['rev-parse', 'HEAD'])
    if (!head.ok || head.stdout === '') {
      throw new AtlasError({
        code: ATLAS_CODES.gitFailed,
        message: `The promotion commit for item ${plan.itemId} could not be read back`,
        why: head.stderr === '' ? 'git rev-parse HEAD returned nothing after commit' : head.stderr,
        fix: 'Check the porting worktree, then retry',
        preserved: `the commit is on branch ${plan.branch} in ${plan.worktreePath}; the target was not touched`,
      })
    }
    commit = head.stdout
  }

  const merged = git(plan.targetPath, ['merge', '--ff-only', plan.branch])
  if (!merged.ok) {
    const targetHeadNow = git(plan.targetPath, ['rev-parse', 'HEAD'])
    const unchanged = targetHeadNow.ok && targetHeadNow.stdout === targetHeadBefore
    throw new AtlasError({
      code: ATLAS_CODES.portingPromoteDiverged,
      message: `Target HEAD cannot fast-forward to the promotion commit for item ${plan.itemId}`,
      why:
        `git merge --ff-only ${plan.branch} (${merged.stderr === '' ? 'failed without output' : merged.stderr}); ` +
        'the target has moved past the promotion base or otherwise diverged, and promotion never forces',
      fix: 'Move the port onto the current target HEAD (re-port from the new base), then re-prove and retry',
      preserved:
        `commit ${commit} stays on branch ${plan.branch} in the worktree at ${plan.worktreePath}; ` +
        `target HEAD ${unchanged ? 'is unchanged at' : 'was read as'} ${targetHeadNow.ok ? targetHeadNow.stdout : '(unreadable)'} with no merge applied`,
    })
  }
  const targetHeadAfterResult = git(plan.targetPath, ['rev-parse', 'HEAD'])
  const targetHeadAfter =
    targetHeadAfterResult.ok && targetHeadAfterResult.stdout !== ''
      ? targetHeadAfterResult.stdout
      : commit
  const changedFilesResult = git(
    plan.worktreePath,
    ['diff', '--name-only', '-z', `${commit}^`, commit],
    false,
  )
  const changedFiles = changedFilesResult.ok ? parseNulPaths(changedFilesResult.stdout) : []

  const endedAt = now().toISOString()
  const eventLog: EventLog = input.eventLog ?? new EventLogCtor(join(registryDir, 'events.jsonl'))
  // Terminal-transition queue release (ticket #178): the fast-forward has
  // landed, so the holder's assignment is released through the product,
  // holder-scoped exactly like the failed-port release in run-port.ts.
  // A reassigned holder is never released from under them, and a release
  // failure cannot un-land the commit: it is recorded, not retried here.
  let queueReleased = false
  let skippedQueueRelease = false
  try {
    const current = loadQueueRecord(registryDir).entries.find(
      (candidate) => candidate.itemId === plan.itemId,
    )
    if (current?.assignment?.agentId === plan.holderAgentId) {
      releaseQueuedItem({
        registryDir,
        itemId: plan.itemId,
        by: plan.holderAgentId,
        eventLog,
        ...(input.now === undefined ? {} : { now: input.now }),
      })
      queueReleased = true
    } else {
      skippedQueueRelease = true
    }
  } catch {
    skippedQueueRelease = true
  }
  try {
    eventLog.append({
      kind: 'porting.promoted',
      subjectId: plan.itemId,
      actor: plan.holderAgentId,
      time: endedAt,
      after: {
        itemId: plan.itemId,
        runId: plan.portingRunId,
        commit,
        branch: plan.branch,
        targetHeadBefore,
        targetHeadAfter,
        baseCommit: plan.baseCommit,
        worktreePath: plan.worktreePath,
        targetPath: plan.targetPath,
        committedByPromote,
        changedFiles,
        queueReleased,
        ...(skippedQueueRelease ? { skippedQueueRelease: true } : {}),
      },
    })
  } catch {
    // The landed commit and fast-forward stand without this event.
  }
  const jobs = new JobStore(join(cacheDir, DB_FILE))
  try {
    const job = jobs.create({
      name: `Promotion ${plan.itemId}`,
      type: 'promote',
      startedBy: plan.holderAgentId,
      runner: null,
      model: null,
    })
    jobs.update(job.id, {
      state: 'succeeded',
      phase: 'Promoted',
      done: 1,
      total: 1,
      startedAt,
      endedAt,
      error: null,
      preserved: null,
    })
  } catch {
    // The landed commit and fast-forward are the record; a job write failure must not undo them.
  } finally {
    jobs.close()
  }

  return {
    itemId: plan.itemId,
    itemTitle: plan.itemTitle,
    holderAgentId: plan.holderAgentId,
    portingRunId: plan.portingRunId,
    worktreePath: plan.worktreePath,
    targetPath: plan.targetPath,
    branch: plan.branch,
    baseCommit: plan.baseCommit,
    headCommit: plan.headCommit,
    commit,
    committedByPromote,
    targetHeadBefore,
    targetHeadAfter,
    changedFiles,
    queueReleased,
    ...(skippedQueueRelease ? { skippedQueueRelease: true } : {}),
  }
}

/** Validation promotion pointer files live in the ignored workspace cache. */
const VALIDATION_TARGET_FILE = 'validation-target.json'
const VALIDATION_LOCK_FILE = 'validation-target.lock'
const VALIDATION_LOCK_TIMEOUT_MS = 30_000
const VALIDATION_LOCK_RETRY_MS = 25

function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

function readValidationTargetHead(cacheDir: string): string | null {
  const path = join(cacheDir, VALIDATION_TARGET_FILE)
  if (!existsSync(path)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.gitFailed,
      message: 'The validation porting base pointer is not valid JSON',
      why: `${path}: ${error instanceof Error ? error.message : String(error)}`,
      fix: 'Inspect the workspace cache and re-run validation promotion from a clean validation base',
      preserved: 'nothing was changed: no validation base write was made',
    })
  }
  const head =
    typeof parsed === 'object' && parsed !== null && 'head' in parsed
      ? (parsed as { head?: unknown }).head
      : undefined
  if (typeof head !== 'string' || !/^[0-9a-f]{40,64}$/i.test(head)) {
    throw new AtlasError({
      code: ATLAS_CODES.gitFailed,
      message: 'The validation porting base pointer has no valid head commit',
      why: `${path} does not carry a 40-64 character commit hash in head`,
      fix: 'Inspect the workspace cache and re-run validation promotion from a clean validation base',
      preserved: 'nothing was changed: no validation base write was made',
    })
  }
  return head
}

function writeValidationTargetAtomic(
  cacheDir: string,
  value: { head: string; itemId: string; runId: string; updatedAt: string },
): void {
  const target = join(cacheDir, VALIDATION_TARGET_FILE)
  const temp = join(
    cacheDir,
    `.${VALIDATION_TARGET_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  )
  writeFileSync(temp, `${JSON.stringify({ schemaVersion: 1, ...value }, null, 2)}\n`, 'utf8')
  renameSync(temp, target)
}

function withValidationPromotionLock<T>(cacheDir: string, action: () => T): T {
  const lock = join(cacheDir, VALIDATION_LOCK_FILE)
  const deadline = Date.now() + VALIDATION_LOCK_TIMEOUT_MS
  for (;;) {
    try {
      writeFileSync(lock, `${process.pid}\n`, { encoding: 'utf8', flag: 'wx' })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new AtlasError({
          code: ATLAS_CODES.gitFailed,
          message: 'Could not acquire the validation promotion lock',
          why: `creating ${lock} failed: ${error instanceof Error ? error.message : String(error)}`,
          fix: 'Check the workspace cache permissions, then retry',
          preserved: 'nothing was changed: the validation base is unchanged',
        })
      }
      if (Date.now() >= deadline) {
        throw new AtlasError({
          code: ATLAS_CODES.portingAlreadyRunning,
          message: 'Another validation promotion is updating the accumulated validation tree',
          why: `the lock ${lock} is still held after ${VALIDATION_LOCK_TIMEOUT_MS}ms`,
          fix: 'Wait for the other validation promotion to finish, then retry',
          preserved: 'nothing was changed: the validation base is unchanged',
        })
      }
      sleepSync(VALIDATION_LOCK_RETRY_MS)
    }
  }
  try {
    return action()
  } finally {
    try {
      unlinkSync(lock)
    } catch {
      // The lock is best-effort cleanup after the protected update.
    }
  }
}

function promotionIdentityArgs(targetPath: string): string[] {
  const targetName = git(targetPath, ['config', 'user.name'])
  const targetEmail = git(targetPath, ['config', 'user.email'])
  return targetName.ok && targetName.stdout !== '' && targetEmail.ok && targetEmail.stdout !== ''
    ? []
    : ['-c', `user.name=${FALLBACK_NAME}`, '-c', `user.email=${FALLBACK_EMAIL}`]
}

/**
 * Validation promotion commits the proven worktree content and may merge the
 * accumulated validation tree into it, so the worktree HEAD and its tree
 * difference no longer equal the pre-promotion binding captured by proving.
 * Re-anchor the validation-only proof to the post-promotion commit and the
 * tree hash verification recomputes against the proof's base commit. All
 * other proof content, results and validation provenance stay unchanged.
 */
function reanchorValidationProof(input: {
  registryDir: string
  itemId: string
  worktreePath: string
  headCommit: string
}): void {
  const item = requirePortItem(input.registryDir, input.itemId)
  const proof = item.proof
  if (proof?.validationOnly !== true) return
  const authoritative = proof.authoritativeValidation
  if (authoritative === undefined) return
  const baseCommit = authoritative.implementationRevision.baseCommit
  const treeHash = computeTreeHash(input.worktreePath, baseCommit)
  savePortItem(input.registryDir, {
    ...item,
    proof: {
      ...proof,
      authoritativeValidation: {
        ...authoritative,
        implementationRevision: {
          ...authoritative.implementationRevision,
          headCommit: input.headCommit,
          treeHash,
        },
      },
    },
  })
}

/**
 * Validation-classified workspace promotion simulation: every gate above ran
 * unchanged, the proven diff commits on its port branch, and the validation
 * base pointer advances to a cumulative commit that includes every previous
 * validation promotion. Concurrent or out-of-order promotions merge cleanly
 * under an atomic lock or refuse on conflict; the target repository HEAD and
 * worktree are never touched. The event and job are recorded validation-only
 * so production views ignore them after reclassification.
 */
function simulatePromotion(
  input: PromotePortedItemInput,
  resolved: Resolved,
  startedAt: string,
): PromotionResult {
  const { plan, registryDir, cacheDir } = resolved
  const now = input.now ?? (() => new Date())
  const endedAt = now().toISOString()
  const eventLog: EventLog = input.eventLog ?? new EventLogCtor(join(registryDir, 'events.jsonl'))
  // Validation simulation commits the proven diff on its own port branch so
  // the next validation porting item can base on the accumulated tree. The
  // target repository HEAD and worktree are still never touched; the
  // validation base pointer lives in the ignored workspace cache.
  let commit = plan.headCommit
  let committedByPromote = false
  let changedFiles = plan.changedFiles
  if (plan.headCommit !== plan.baseCommit && plan.status.length === 0) {
    const diff = git(plan.worktreePath, ['diff', '--name-only', '-z', `${commit}^`, commit], false)
    changedFiles = diff.ok ? parseNulPaths(diff.stdout) : plan.changedFiles
  } else {
    everyOk('add', git(plan.worktreePath, ['add', '-A']), plan.worktreePath)
    const staged = git(plan.worktreePath, ['diff', '--cached', '--quiet'])
    if (staged.status === 0) {
      throw new AtlasError({
        code: ATLAS_CODES.portingNothingToPromote,
        message: `Item ${plan.itemId} has nothing to promote: the porting worktree matches its base commit`,
        why: `worktree HEAD is the outcome base ${plan.baseCommit} with no staged or unstaged changes, so a promotion commit would be empty`,
        fix: 'Make the ported changes in the worktree (or re-run the port), then retry',
        preserved:
          'nothing was changed: no commit was made and the target and validation base were not touched',
      })
    }
    if (staged.status !== 1) everyOk('diff', staged, plan.worktreePath)
    const identityArgs = promotionIdentityArgs(plan.targetPath)
    const cleanTitle = plan.itemTitle.replace(/\s+/g, ' ').trim()
    const subject = `feat: port ${cleanTitle} (${plan.itemId})`
    const body = [
      `Port Atlas item ${plan.itemId}: ${cleanTitle}`,
      `Porting run: ${plan.portingRunId}`,
      `Branch: ${plan.branch}`,
      `Base commit: ${plan.baseCommit}`,
    ].join('\n')
    const committed = git(plan.worktreePath, [
      ...identityArgs,
      'commit',
      '-q',
      '-m',
      subject,
      '-m',
      body,
    ])
    if (!committed.ok) {
      throw new AtlasError({
        code: ATLAS_CODES.gitFailed,
        message: `Could not commit the proven worktree diff for item ${plan.itemId}`,
        why: committed.stderr === '' ? 'git commit failed without output' : committed.stderr,
        fix: 'Check the porting worktree git state, then retry',
        preserved:
          'the changes stay staged in the worktree and the target and validation base were not touched',
      })
    }
    committedByPromote = true
    const head = git(plan.worktreePath, ['rev-parse', 'HEAD'])
    if (!head.ok || head.stdout === '') {
      throw new AtlasError({
        code: ATLAS_CODES.gitFailed,
        message: `The promotion commit for item ${plan.itemId} could not be read back`,
        why: head.stderr === '' ? 'git rev-parse HEAD returned nothing after commit' : head.stderr,
        fix: 'Check the porting worktree, then retry',
        preserved: `the commit is on branch ${plan.branch} in ${plan.worktreePath}; the target was not touched`,
      })
    }
    commit = head.stdout
    const diff = git(plan.worktreePath, ['diff', '--name-only', '-z', `${commit}^`, commit], false)
    changedFiles = diff.ok ? parseNulPaths(diff.stdout) : plan.changedFiles
  }
  let validationMerged = false
  try {
    commit = withValidationPromotionLock(cacheDir, () => {
      const currentHead = readValidationTargetHead(cacheDir)
      let head = commit
      if (currentHead !== null && currentHead !== commit) {
        const currentInCommit = git(plan.worktreePath, [
          'merge-base',
          '--is-ancestor',
          currentHead,
          commit,
        ])
        if (!currentInCommit.ok) {
          const commitInCurrent = git(plan.worktreePath, [
            'merge-base',
            '--is-ancestor',
            commit,
            currentHead,
          ])
          if (commitInCurrent.ok) {
            head = currentHead
          } else {
            const identityArgs = promotionIdentityArgs(plan.targetPath)
            const merge = git(plan.worktreePath, [
              ...identityArgs,
              'merge',
              '--no-ff',
              '--no-commit',
              currentHead,
            ])
            if (!merge.ok) {
              const mergeOutput = `${merge.stdout}
${merge.stderr}`
              const conflict = /conflict|automatic merge failed|fix conflicts/i.test(mergeOutput)
              const aborted = git(plan.worktreePath, ['merge', '--abort'])
              const status = git(plan.worktreePath, ['status', '--porcelain'])
              if (!aborted.ok || !status.ok || status.stdout !== '') {
                git(plan.worktreePath, ['reset', '--hard', commit])
              }
              if (!conflict) {
                throw new AtlasError({
                  code: ATLAS_CODES.gitFailed,
                  message: `Could not merge the accumulated validation tree into item ${plan.itemId}`,
                  why: `git merge --no-ff --no-commit ${currentHead} failed: ${mergeOutput.trim() || '(no output)'}`,
                  fix: 'Check the porting worktree git state, then retry',
                  preserved: `commit ${commit} stays on branch ${plan.branch}; the validation base and target are unchanged`,
                })
              }
              throw new AtlasError({
                code: ATLAS_CODES.portingPromoteDiverged,
                message: `Validation promotion for item ${plan.itemId} conflicts with the accumulated validation tree`,
                why: `git merge --no-commit ${currentHead} failed: ${merge.stderr === '' ? merge.stdout : merge.stderr}`,
                fix: 'Port the item from the current accumulated validation base, or split the conflicting change, then re-prove and retry',
                preserved: `commit ${commit} stays on branch ${plan.branch} in ${plan.worktreePath}; the validation base and target are unchanged`,
              })
            }
            const mergeTitle = plan.itemTitle.replace(/\s+/g, ' ').trim()
            const merged = git(plan.worktreePath, [
              ...identityArgs,
              'commit',
              '-q',
              '-m',
              `feat(validation): merge ${mergeTitle} (${plan.itemId})`,
              '-m',
              `Port Atlas validation item ${plan.itemId}\nPorting run: ${plan.portingRunId}\nBranch: ${plan.branch}\nMerged validation head: ${currentHead}`,
            ])
            if (!merged.ok) {
              git(plan.worktreePath, ['merge', '--abort'])
              throw new AtlasError({
                code: ATLAS_CODES.gitFailed,
                message: `Could not merge item ${plan.itemId} into the accumulated validation tree`,
                why: merged.stderr === '' ? 'git commit failed without output' : merged.stderr,
                fix: 'Check the porting worktree git state, then retry',
                preserved: `commit ${commit} stays on branch ${plan.branch}; the validation base is unchanged`,
              })
            }
            const mergedHead = git(plan.worktreePath, ['rev-parse', 'HEAD'])
            if (!mergedHead.ok || mergedHead.stdout === '') {
              throw new AtlasError({
                code: ATLAS_CODES.gitFailed,
                message: `The validation merge commit for item ${plan.itemId} could not be read back`,
                why:
                  mergedHead.stderr === ''
                    ? 'git rev-parse HEAD returned nothing'
                    : mergedHead.stderr,
                fix: 'Check the porting worktree, then retry',
                preserved: `commits ${commit} and ${currentHead} stay on branch ${plan.branch}; the validation base is unchanged`,
              })
            }
            head = mergedHead.stdout
            validationMerged = true
          }
        }
      }
      reanchorValidationProof({
        registryDir,
        itemId: plan.itemId,
        worktreePath: plan.worktreePath,
        headCommit: head,
      })
      writeValidationTargetAtomic(cacheDir, {
        head,
        itemId: plan.itemId,
        runId: plan.portingRunId,
        updatedAt: endedAt,
      })
      return head
    })
  } catch (error) {
    if (error instanceof AtlasError) throw error
    throw new AtlasError({
      code: ATLAS_CODES.gitFailed,
      message: `Could not record the validation porting base for item ${plan.itemId}`,
      why: error instanceof Error ? error.message : String(error),
      fix: 'Check the workspace cache permissions, then retry',
      preserved: `commit ${commit} stays on branch ${plan.branch} in ${plan.worktreePath}; the target was not touched`,
    })
  }
  let queueReleased = false
  let skippedQueueRelease = false
  try {
    const current = loadQueueRecordForActor(registryDir, { validationOnly: true }).entries.find(
      (candidate) => candidate.itemId === plan.itemId,
    )
    if (current?.assignment?.agentId === plan.holderAgentId) {
      releaseQueuedItem({
        registryDir,
        itemId: plan.itemId,
        by: plan.holderAgentId,
        identity: input.identityId ?? plan.holderAgentId,
        eventLog,
        ...(input.now === undefined ? {} : { now: input.now }),
      })
      queueReleased = true
    } else {
      skippedQueueRelease = true
    }
  } catch {
    skippedQueueRelease = true
  }
  try {
    eventLog.append({
      kind: 'porting.promoted',
      subjectId: plan.itemId,
      actor: plan.holderAgentId,
      validationOnly: true,
      workspaceClassification: 'validation',
      time: endedAt,
      after: {
        itemId: plan.itemId,
        runId: plan.portingRunId,
        simulated: true,
        commit,
        branch: plan.branch,
        targetHeadBefore: plan.targetHead,
        targetHeadAfter: plan.targetHead,
        baseCommit: plan.baseCommit,
        validationMerged,
        worktreePath: plan.worktreePath,
        targetPath: plan.targetPath,
        committedByPromote,
        changedFiles,
        queueReleased,
        ...(skippedQueueRelease ? { skippedQueueRelease: true } : {}),
      },
    })
  } catch {
    // The simulated promotion result stands without this event.
  }
  const jobs = new JobStore(join(cacheDir, DB_FILE))
  try {
    const job = jobs.create({
      name: `Promotion ${plan.itemId}`,
      type: 'promote',
      startedBy: plan.holderAgentId,
      runner: null,
      model: null,
      validationOnly: true,
    })
    jobs.update(job.id, {
      state: 'succeeded',
      phase: 'Promotion simulated (validation-only)',
      done: 1,
      total: 1,
      startedAt,
      endedAt,
      error: null,
      preserved: null,
    })
  } catch {
    // The simulated result is the record.
  } finally {
    jobs.close()
  }
  return {
    itemId: plan.itemId,
    itemTitle: plan.itemTitle,
    holderAgentId: plan.holderAgentId,
    portingRunId: plan.portingRunId,
    worktreePath: plan.worktreePath,
    targetPath: plan.targetPath,
    branch: plan.branch,
    baseCommit: plan.baseCommit,
    headCommit: plan.headCommit,
    commit,
    committedByPromote,
    targetHeadBefore: plan.targetHead,
    targetHeadAfter: plan.targetHead,
    changedFiles,
    queueReleased,
    validationOnly: true,
    simulated: true,
    ...(skippedQueueRelease ? { skippedQueueRelease: true } : {}),
  }
}
