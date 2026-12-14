import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { Dirent } from 'node:fs'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import type { PortItem, ProofRecord } from '../../shared/contracts.ts'
import type { BehaviourCheckKind } from '../../shared/vocab.ts'
import { deriveBoardState } from '../board/derive.ts'
import { recordAgentReturn } from '../board/store.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { type EventLog, EventLog as EventLogCtor } from '../events/log.ts'
import { ExecutableNotFoundError, resolveExecutable, runCommand } from '../exec/exec.ts'
import { JobStore } from '../jobs/store.ts'
import { loadQueueRecord } from '../queue/store.ts'
import { requirePortItem } from '../registry/items.ts'
import { DB_FILE, samePath, type Workspace } from '../workspace/config.ts'
import { newPortingRunId } from './run-port.ts'

/**
 * Machine-generated proof return (ticket #150): after a successful porting
 * run, run the target project's declared test command (an argv array, no
 * shell) inside the isolated porting worktree lineage, capture its output
 * to a log artifact under cache/runs/<proveRunId>/, and build the proof
 * record from that capture alone. No orchestrator-typed evidence: every
 * behaviour check records the run id, the argv, the exit code, a sha256
 * digest over (argv joined, exit code, output bytes, worktree HEAD), and
 * the log path relative to the cache.
 *
 * Suite-level mapping, disclosed rather than fabricated: one test-suite
 * run covers every criterion in the item's current criteria entries (the
 * job sheet behaviours). The declared test command is a suite, not a
 * per-criterion probe, so each criterion check carries the same suite
 * evidence and passes only when the suite exit is 0. This service never
 * invents per-test names or mappings the target did not report.
 *
 * Tiers and exceptions are preserved from the item's existing proof (the
 * accepted mapping wrote them); they are never invented here. When no
 * proof exists yet, tiers=[] and exceptions=[], so board derivation blocks
 * honestly until mapping acceptance fills them. Leanness is computed from
 * the target diff (see computeLeanness). No breachApprover is ever set:
 * breach judgement stays with the owner gate.
 *
 * Evidence integrity: each check evidence carries the exit code, the
 * skipped segment (a count parsed from an obvious generic summary such
 * as node:test `# skipped N`, TAP `# skip`, or a pytest/Jest `N skipped`
 * line, else skipped:unknown; 0 is never inferred from absence), a tests
 * segment (tests:executed(n) when a generic summary parses a positive
 * executed count, else tests:unknown, so a vacuous exit 0 over empty
 * output never reads as a genuine pass), the sha256 digest, and the log
 * path. The result outcome is passed (exit 0) or failed (exit != 0);
 * unavailable (spawn failure) and not-configured (no test command) are
 * coded refusals distinguishable by code and write no proof.
 *
 * Failure semantics: a missing or empty test command, a missing binary, a
 * non-holder, an unassigned item, no successful porting outcome, or a
 * worktree mismatch refuses coded writing no proof. A test run that
 * executes and exits non-zero is truthful failure evidence: the proof is
 * returned with failed checks and derivation blocks the item. A test run
 * stopped by timeout, output cap, or abort writes a log note under the
 * prove run folder, records a proofGenerated event with the error, and
 * refuses coded without a proof, so the holder can rerun with a longer
 * timeout instead of carrying a fabricated exit code.
 */

export interface ProvePortedItemInput {
  workspace?: Workspace | undefined
  registryDir?: string | undefined
  cacheDir?: string | undefined
  itemId: string
  /** The caller identity; must equal the assignment holder. Defaults to the holder. */
  agentId?: string | undefined
  /** The test command argv, run directly (no shell) in the worktree. Required. */
  testCommand: readonly string[]
  checkKind?: BehaviourCheckKind | undefined
  timeoutMs?: number | undefined
  signal?: AbortSignal | undefined
  now?: (() => Date) | undefined
  /** The prove run id; validated like a porting run id. Defaults to a fresh time-sorted id. */
  runId?: string | undefined
  env?: NodeJS.ProcessEnv | undefined
  eventLog?: EventLog | undefined
}

export interface ProvingPlan {
  proveRunId: string
  itemId: string
  holderAgentId: string
  worktreePath: string
  targetPath: string
  baseCommit: string
  headCommit: string
  portingRunId: string
  testCommand: string[]
  checkKind: BehaviourCheckKind
  criteriaCount: number
  criteriaRevision: number
}

export interface ProvingResult {
  proveRunId: string
  itemId: string
  holderAgentId: string
  portingRunId: string
  worktreePath: string
  baseCommit: string
  headCommit: string
  testCommand: string[]
  checkKind: BehaviourCheckKind
  /** Distinct run outcome: passed (exit 0) or failed (exit != 0, proof returned with failed checks). */
  outcome: 'passed' | 'failed'
  /** Parsed skipped count, or null when no generic summary named one (recorded as skipped:unknown). */
  skipped: number | null
  /** False when no parseable test count shows any test actually ran (a vacuous exit 0 stays visible). */
  testsExecuted: boolean
  testsExecutedCount: number | null
  exitCode: number
  evidenceDigest: string
  evidence: string
  logPath: string
  logRelativePath: string
  checksCount: number
  passedChecks: number
  leanness: { singleUseHelpers: string[]; productionLoc: number; testLoc: number }
  /** The item as saved by the board return, for the derived column lookup. */
  item: PortItem
  card: ReturnType<typeof deriveBoardState>
  error?: { code: string; message: string }
}

const RUN_ID_PATTERN = /^[A-Za-z0-9._-]+$/
/** Single-use helper walk bounds: over either cap the analysis returns [] (see computeLeanness). */
const HELPER_WALK_MAX_FILES = 500
const HELPER_WALK_MAX_BYTES = 8 * 1024 * 1024
const SKIP_DIRS = new Set(['.git', 'node_modules'])

interface GitResult {
  ok: boolean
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
        why: 'inspecting the porting worktree needs git',
        fix: 'Install git, then retry',
        preserved: 'nothing was changed',
      })
    }
    throw new AtlasError({
      code: ATLAS_CODES.gitFailed,
      message: `git ${args[0] ?? ''} could not run in ${cwd}`,
      why: result.error.message,
      fix: 'Check the porting worktree, then retry',
      preserved: 'nothing was changed',
    })
  }
  const stdout = result.stdout ?? ''
  return {
    ok: result.status === 0,
    stdout: trim ? stdout.trim() : stdout,
    stderr: (result.stderr ?? '').trim(),
  }
}

function gitLines(cwd: string, args: readonly string[]): string[] {
  const result = git(cwd, args)
  if (!result.ok) return []
  return result.stdout === '' ? [] : result.stdout.split('\n')
}

function registryDirOf(input: ProvePortedItemInput): string {
  const dir = input.workspace?.registryDir ?? input.registryDir
  if (dir === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.usage,
      message: 'A proving run needs the workspace registry folder',
      why: 'neither a workspace nor a registryDir was given',
      fix: 'Pass the workspace (or its registryDir) naming the item',
      preserved: 'nothing was changed',
    })
  }
  return resolve(dir)
}

function cacheDirOf(input: ProvePortedItemInput, registryDir: string): string {
  const dir = input.workspace?.cacheDir ?? input.cacheDir
  if (dir !== undefined) return resolve(dir)
  return join(dirname(registryDir), '.atlas')
}

function assertRunIdValid(runId: string | undefined): void {
  if (runId === undefined) return
  if (!RUN_ID_PATTERN.test(runId) || runId.includes('..')) {
    throw new AtlasError({
      code: ATLAS_CODES.usage,
      message: `Invalid prove run id "${runId}"`,
      why: 'a run id is used inside cache paths, so it may contain only letters, digits, dot, underscore and hyphen, and no parent traversal',
      fix: 'Retry with a run id matching [A-Za-z0-9._-]+ without ".."',
      preserved: 'nothing was changed',
    })
  }
}

function assertTestCommand(testCommand: readonly string[]): string[] {
  const command = [...testCommand]
  if (command.length === 0 || command.some((part) => part.trim() === '')) {
    throw new AtlasError({
      code: ATLAS_CODES.provingNoTestCommand,
      message: 'No test command was given for proving this item',
      why: 'machine-generated proof runs the declared test command argv directly, and an empty argv runs nothing',
      fix: 'Set porting.testCommand in the workspace config, or pass the test command argv, then retry',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }
  return command
}

interface PortingOutcomeRecord {
  runId: string
  itemId: string
  outcome: string
  worktreePath: string
  baseCommit: string
  headCommit?: string
  agentCommitted?: boolean
}

/** The newest successful porting outcome for this item, scanned from cache/runs. */
function latestPortingOutcome(cacheDir: string, itemId: string): PortingOutcomeRecord | null {
  const runsDir = join(cacheDir, 'runs')
  if (!existsSync(runsDir)) return null
  const candidates: PortingOutcomeRecord[] = []
  for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const outcomePath = join(runsDir, entry.name, 'outcome.json')
    if (!existsSync(outcomePath)) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(outcomePath, 'utf8'))
    } catch {
      continue
    }
    if (parsed === null || typeof parsed !== 'object') continue
    const record = parsed as PortingOutcomeRecord
    if (record.itemId === itemId && record.outcome === 'succeeded') candidates.push(record)
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => b.runId.localeCompare(a.runId))
  return candidates[0] ?? null
}

function gitCommonDir(cwd: string): string | null {
  const result = git(cwd, ['rev-parse', '--git-common-dir'])
  if (!result.ok || result.stdout === '') return null
  const reported = result.stdout
  return resolve(cwd, reported)
}

interface Resolved {
  plan: ProvingPlan
  registryDir: string
  cacheDir: string
  item: PortItem
  outcome: PortingOutcomeRecord
}

/**
 * Resolve a proving plan: holder check, latest successful porting outcome,
 * worktree exists and belongs to the assignment target, HEAD recomputed.
 * Reads only: no run folder, no event, no queue or item write.
 */
export function planProving(input: ProvePortedItemInput): ProvingPlan {
  return resolveProving(input).plan
}

function resolveProving(input: ProvePortedItemInput): Resolved {
  assertRunIdValid(input.runId)
  const testCommand = assertTestCommand(input.testCommand)
  const registryDir = registryDirOf(input)
  const cacheDir = cacheDirOf(input, registryDir)
  const item = requirePortItem(registryDir, input.itemId)

  const entry = loadQueueRecord(registryDir).entries.find(
    (candidate) => candidate.itemId === input.itemId,
  )
  if (entry === undefined || entry.state !== 'assigned' || entry.assignment === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.queueNotAssigned,
      message: `Item ${input.itemId} is not assigned to any agent`,
      why: 'only the agent holding the job sheet can return machine-generated proof for it',
      fix: 'Assign the item first, then retry as its holder',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }
  const holder = entry.assignment.agentId
  const agentId = input.agentId?.trim() === '' ? undefined : input.agentId
  if (agentId !== undefined && agentId !== holder) {
    throw new AtlasError({
      code: ATLAS_CODES.portingNotHolder,
      message: `Agent ${agentId} does not hold item ${input.itemId}`,
      why: `the job sheet is assigned to ${holder}, and only the holder may return its proof`,
      fix: `Retry as ${holder}, or release and reassign the item first`,
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }

  const outcome = latestPortingOutcome(cacheDir, input.itemId)
  if (outcome === null) {
    throw new AtlasError({
      code: ATLAS_CODES.provingNoPortingOutcome,
      message: `Item ${input.itemId} has no successful porting outcome to prove`,
      why: `no outcome.json under ${join(cacheDir, 'runs')} records a succeeded run for ${input.itemId}`,
      fix: 'Port the item first (atlas run port), then retry',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }

  const worktreePath = resolve(outcome.worktreePath)
  if (!existsSync(worktreePath)) {
    throw new AtlasError({
      code: ATLAS_CODES.provingWorktreeMismatch,
      message: `The porting worktree for item ${input.itemId} is missing: ${worktreePath}`,
      why: `porting run ${outcome.runId} recorded this worktree, but it no longer exists`,
      fix: 'Re-run the porting execution for this item, then retry',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }
  const targetPath = resolve(entry.assignment.targetPath)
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
    throw new AtlasError({
      code: ATLAS_CODES.provingWorktreeMismatch,
      message: `The recorded worktree ${worktreePath} is not a git worktree of the assigned target ${targetPath}`,
      why: `worktree common dir ${worktreeCommon ?? '(none)'} does not match the target common dir ${targetCommon ?? '(none)'}, or the worktree root check failed`,
      fix: 'Re-run the porting execution for this item, then retry',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }

  const head = git(worktreePath, ['rev-parse', 'HEAD'])
  if (!head.ok || head.stdout === '') {
    throw new AtlasError({
      code: ATLAS_CODES.provingWorktreeMismatch,
      message: `The porting worktree ${worktreePath} has no HEAD commit`,
      why: head.stderr === '' ? 'git rev-parse HEAD returned nothing' : head.stderr,
      fix: 'Re-run the porting execution for this item, then retry',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }
  const headCommit = head.stdout
  // A HEAD mismatch against a committed outcome means the proven tree moved
  // after porting recorded it. An uncommitted outcome (agentCommitted
  // false, no recorded head) is the normal edit-only adapter shape: the
  // working tree as-is is what gets proved, at the current HEAD (the base).
  if (
    outcome.agentCommitted === true &&
    outcome.headCommit !== undefined &&
    outcome.headCommit !== headCommit
  ) {
    throw new AtlasError({
      code: ATLAS_CODES.provingWorktreeMismatch,
      message: `The worktree HEAD ${headCommit} no longer matches the committed porting outcome head ${outcome.headCommit}`,
      why: `porting run ${outcome.runId} committed its result, so a moved HEAD is a different tree than the one that outcome recorded`,
      fix: 'Re-run the porting execution for this item, then retry',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }

  const now = input.now ?? (() => new Date())
  const plan: ProvingPlan = {
    proveRunId: input.runId ?? newPortingRunId(now()),
    itemId: input.itemId,
    holderAgentId: holder,
    worktreePath,
    targetPath,
    baseCommit: outcome.baseCommit,
    headCommit,
    portingRunId: outcome.runId,
    testCommand,
    checkKind: input.checkKind ?? 'unit',
    criteriaCount: item.criteria?.entries.length ?? 0,
    criteriaRevision: item.criteria?.revision ?? 0,
  }
  return { plan, registryDir, cacheDir, item, outcome }
}

/**
 * Test-path heuristic for leanness classification: a path is a test path
 * when any path segment is `test`, `tests` or `__tests__`, or when the
 * file name carries a `.test.` or `.spec.` infix. Documented as a
 * heuristic: a production file under a `test` folder counts as test LOC,
 * and a test helper outside those shapes counts as production LOC.
 */
export function isTestPath(repoRelativePath: string): boolean {
  const parts = repoRelativePath.split('/').filter((part) => part !== '' && part !== '.')
  if (parts.some((part) => part === 'test' || part === 'tests' || part === '__tests__')) {
    return true
  }
  const base = parts[parts.length - 1] ?? ''
  return base.includes('.test.') || base.includes('.spec.')
}

const FUNCTION_DECLARATION = /^\+\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/
const FUNCTION_DECLARATION_BARE =
  /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/

function countLines(text: string): number {
  if (text === '') return 0
  const lines = text.split('\n')
  // A trailing newline terminates the last line; it is not an extra line.
  return text.endsWith('\n') ? lines.length - 1 : lines.length
}

/**
 * Leanness from the target diff: `git diff <base>` against the working
 * tree covers committed and uncommitted tracked changes in one pass;
 * untracked files (the edit-only adapters leave new files untracked)
 * count every line as added. productionLoc/testLoc are added+deleted by
 * the isTestPath heuristic. singleUseHelpers are names declared by an
 * added `function name(` declaration in a production file whose name
 * occurs exactly once (the declaration itself) across production sources
 * in the worktree. The occurrence walk excludes .git and node_modules
 * and is bounded (HELPER_WALK_MAX_FILES files, HELPER_WALK_MAX_BYTES
 * bytes); when a bound is hit the result is [] rather than a partial
 * count presented as complete.
 */
export function computeLeanness(
  worktreePath: string,
  baseCommit: string,
): {
  singleUseHelpers: string[]
  productionLoc: number
  testLoc: number
} {
  let productionLoc = 0
  let testLoc = 0
  const addedFunctionNames = new Set<string>()
  const classify = (path: string, added: number, deleted: number): void => {
    if (isTestPath(path)) testLoc += added + deleted
    else productionLoc += added + deleted
  }

  const numstat = git(worktreePath, ['diff', '--numstat', baseCommit], false)
  if (numstat.ok) {
    for (const line of numstat.stdout.split('\n')) {
      if (line.trim() === '') continue
      const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line)
      if (match === null) continue
      const added = match[1] === '-' ? 0 : Number(match[1])
      const deleted = match[2] === '-' ? 0 : Number(match[2])
      classify(match[3] as string, added, deleted)
    }
  }

  const patch = git(worktreePath, ['diff', baseCommit], false)
  if (patch.ok) {
    let currentPath: string | null = null
    for (const line of patch.stdout.split('\n')) {
      if (line.startsWith('+++ b/')) {
        currentPath = line.slice('+++ b/'.length)
        continue
      }
      if (line.startsWith('+++ ')) {
        currentPath = null
        continue
      }
      if (currentPath === null || isTestPath(currentPath)) continue
      const declaration = FUNCTION_DECLARATION.exec(line)
      if (declaration !== null && declaration[1] !== undefined) {
        addedFunctionNames.add(declaration[1])
      }
    }
  }

  for (const path of gitLines(worktreePath, ['ls-files', '--others', '--exclude-standard'])) {
    const absolute = join(worktreePath, path)
    let content: string
    try {
      if (!statSync(absolute).isFile()) continue
      content = readFileSync(absolute, 'utf8')
    } catch {
      continue
    }
    if (content.includes('\0')) continue
    classify(path, countLines(content), 0)
    if (isTestPath(path)) continue
    for (const line of content.split('\n')) {
      const declaration = FUNCTION_DECLARATION_BARE.exec(line)
      if (declaration !== null && declaration[1] !== undefined) {
        addedFunctionNames.add(declaration[1])
      }
    }
  }

  let singleUseHelpers: string[] = []
  if (addedFunctionNames.size > 0) {
    const productionFiles = collectProductionFiles(worktreePath)
    if (productionFiles !== null) {
      const counts = new Map<string, number>()
      for (const name of addedFunctionNames) counts.set(name, 0)
      for (const file of productionFiles) {
        for (const name of addedFunctionNames) {
          const occurrences = file.content.match(new RegExp(`\\b${escapeRegExp(name)}\\b`, 'g'))
          if (occurrences !== null) counts.set(name, (counts.get(name) ?? 0) + occurrences.length)
        }
      }
      singleUseHelpers = [...addedFunctionNames].filter((name) => counts.get(name) === 1).sort()
    }
  }
  return { singleUseHelpers, productionLoc, testLoc }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Production source contents under the walk bounds, or null when a bound is hit. */
function collectProductionFiles(
  worktreePath: string,
): Array<{ path: string; content: string }> | null {
  const files: Array<{ path: string; content: string }> = []
  let bytes = 0
  const walk = (dir: string): boolean => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return true
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        if (!walk(join(dir, entry.name))) return false
        continue
      }
      if (!entry.isFile()) continue
      const absolute = join(dir, entry.name)
      const relativePath = absolute
        .slice(worktreePath.length)
        .split(sep)
        .join('/')
        .replace(/^\//, '')
      if (isTestPath(relativePath)) continue
      let content: string
      try {
        content = readFileSync(absolute, 'utf8')
      } catch {
        continue
      }
      if (content.includes('\0')) continue
      bytes += Buffer.byteLength(content, 'utf8')
      if (files.length >= HELPER_WALK_MAX_FILES || bytes > HELPER_WALK_MAX_BYTES) return false
      files.push({ path: relativePath, content })
    }
    return true
  }
  return walk(worktreePath) ? files : null
}

/** Outcome states for a run that executed: the unavailable and not-configured states are coded refusals, never a result. */
export type ProvingOutcome = 'passed' | 'failed'

/**
 * Skipped count parsed only from obvious generic summaries: node:test
 * `# skipped N`, a bare TAP `# skip` marker, a pytest/Jest style
 * `N skipped` summary. Returns null when nothing parseable is present,
 * recorded as skipped:unknown; 0 is never claimed from absence.
 */
export function parseSkippedCount(output: string): number | null {
  const nodeTest = /#\s*skipped\s+(\d+)/i.exec(output)
  if (nodeTest !== null) return Number(nodeTest[1])
  const summary = /(\d+)\s+skipped\b/i.exec(output)
  if (summary !== null) return Number(summary[1])
  const tapWithCount = /#\s*skip\s+(\d+)\b/i.exec(output)
  if (tapWithCount !== null) return Number(tapWithCount[1])
  return null
}

/**
 * Executed test count parsed from generic summaries: node:test
 * `# pass N` / `# fail N` lines, a TAP `1..N` plan, or a pytest/Jest
 * `N passed` / `N failed` summary. Null when no count is parseable, so a
 * vacuous exit 0 over empty output records tests:unknown, never a pass
 * the output did not show.
 */
export function parseExecutedCount(output: string): number | null {
  const passFail = [...output.matchAll(/#\s*(?:pass|fail)\s+(\d+)/gi)]
  if (passFail.length > 0) {
    return passFail.reduce((sum, match) => sum + Number(match[1]), 0)
  }
  const tapPlan = /^1\.\.(\d+)\s*$/m.exec(output)
  if (tapPlan !== null) return Number(tapPlan[1])
  const summary = [...output.matchAll(/(\d+)\s+(?:passed|failed)\b/g)]
  if (summary.length > 0) {
    return summary.reduce((sum, match) => sum + Number(match[1]), 0)
  }
  const jestTotal = /Tests:\s+.*?(\d+)\s+total\b/.exec(output)
  if (jestTotal !== null) return Number(jestTotal[1])
  return null
}

function shortExpected(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length > 60 ? `${collapsed.slice(0, 57)}...` : collapsed
}

async function runWithSignal(
  promise: Promise<{ code: number; stdout: string; stderr: string }>,
  signal: AbortSignal | undefined,
): Promise<{ code: number; stdout: string; stderr: string }> {
  if (signal === undefined) return promise
  if (signal.aborted) throw new Error('aborted')
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }),
  ]).finally(() => {})
}

function stoppedRefusal(
  plan: ProvingPlan,
  logRelativePath: string,
  code: string,
  message: string,
): AtlasError {
  return new AtlasError({
    code,
    message,
    why: `the test command did not finish cleanly, so no exit-code evidence exists for item ${plan.itemId}`,
    fix: 'Retry with a longer --timeout, or fix the hanging test command, then retry',
    preserved: `no proof was recorded; the stopped run note is at ${logRelativePath}`,
  })
}

/**
 * Run the declared test command in the porting worktree and return the
 * resulting proof through the board return. See the module docstring for
 * the evidence, mapping, and failure semantics.
 */
export async function provePortedItem(input: ProvePortedItemInput): Promise<ProvingResult> {
  const resolved = resolveProving(input)
  const { plan, registryDir, cacheDir, item } = resolved

  if (input.signal?.aborted === true) {
    throw new AtlasError({
      code: ATLAS_CODES.runCancelled,
      message: `Proving item ${plan.itemId} was cancelled before the test command ran`,
      why: 'the abort signal was already set',
      fix: 'Retry without cancelling',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }

  const env = input.env ?? process.env
  const executable = resolveExecutable(plan.testCommand[0] as string, { path: env.PATH })
  if (executable === null) {
    throw new AtlasError({
      code: ATLAS_CODES.provingTestBinaryMissing,
      message: `The test command binary ${plan.testCommand[0] as string} was not found on PATH`,
      why: 'machine-generated proof runs the declared argv directly, and a missing binary produces no exit code or output to digest',
      fix: 'Install the named tool, or correct the test command argv, then retry',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }

  const eventLog: EventLog = input.eventLog ?? new EventLogCtor(join(registryDir, 'events.jsonl'))
  const startedAt = (input.now ?? (() => new Date()))().toISOString()
  const runFolder = join(cacheDir, 'runs', plan.proveRunId)
  mkdirSync(runFolder, { recursive: true })
  const logAbsolutePath = join(runFolder, 'test-output.log')
  const logRelativePath = join('runs', plan.proveRunId, 'test-output.log').split(sep).join('/')

  let exitCode: number
  let stdout = ''
  let stderr = ''
  let stopped: { code: string; message: string } | null = null
  try {
    const ran = await runWithSignal(
      runCommand(plan.testCommand[0] as string, plan.testCommand.slice(1), {
        cwd: plan.worktreePath,
        env,
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      }),
      input.signal,
    )
    exitCode = ran.code
    stdout = ran.stdout
    stderr = ran.stderr
  } catch (error) {
    if (error instanceof ExecutableNotFoundError) {
      throw new AtlasError({
        code: ATLAS_CODES.provingTestBinaryMissing,
        message: `The test command binary ${plan.testCommand[0]} was not found on PATH`,
        why: error.message,
        fix: 'Install the named tool, or correct the test command argv, then retry',
        preserved: 'nothing was changed: no proof was recorded and no test ran',
      })
    }
    stopped =
      error instanceof Error && error.message === 'aborted'
        ? { code: ATLAS_CODES.runCancelled, message: 'The proving run was cancelled' }
        : {
            code: error instanceof AtlasError ? error.code : ATLAS_CODES.provingTestStopped,
            message: error instanceof Error ? error.message : String(error),
          }
    exitCode = -1
  }

  if (stopped !== null) {
    const note = [
      `$ ${plan.testCommand.join(' ')}`,
      `stopped   ${stopped.code}: ${stopped.message}`,
      `worktree  ${plan.worktreePath}`,
      `head      ${plan.headCommit}`,
      '',
    ].join('\n')
    writeFileSync(logAbsolutePath, note, 'utf8')
    const jobs = new JobStore(join(cacheDir, DB_FILE))
    try {
      const job = jobs.create({
        name: `Proving run ${plan.itemId}`,
        type: 'prove',
        startedBy: plan.holderAgentId,
        runner: null,
        model: null,
      })
      jobs.update(job.id, {
        state: stopped.code === ATLAS_CODES.runCancelled ? 'cancelled' : 'failed',
        phase: 'Proving stopped',
        done: 0,
        total: 1,
        startedAt,
        endedAt: (input.now ?? (() => new Date()))().toISOString(),
        error: {
          code: stopped.code,
          message: stopped.message,
          preserved: `stopped run note kept at ${logRelativePath}`,
        },
        preserved: `stopped run note kept at ${logRelativePath}`,
      })
    } catch {
      // The coded refusal below is the record that matters.
    } finally {
      jobs.close()
    }
    try {
      eventLog.append({
        kind: 'porting.proofGenerated',
        subjectId: plan.itemId,
        actor: plan.holderAgentId,
        time: (input.now ?? (() => new Date()))().toISOString(),
        after: {
          proveRunId: plan.proveRunId,
          portingRunId: plan.portingRunId,
          testCommand: plan.testCommand,
          exitCode: null,
          outcome: 'stopped',
          logPath: logRelativePath,
          error: stopped.code,
          failureMessage: stopped.message,
        },
      })
    } catch {
      // The coded refusal below is the record that matters.
    }
    throw stoppedRefusal(plan, logRelativePath, stopped.code, stopped.message)
  }

  const combinedOutput = `${stdout}${stderr}`
  const skipped = parseSkippedCount(combinedOutput)
  const executedCount = parseExecutedCount(combinedOutput)
  const testsExecuted = executedCount !== null && executedCount > 0
  const skippedSegment = skipped === null ? 'skipped:unknown' : `skipped:${skipped}`
  const testsSegment = testsExecuted ? `tests:executed(${executedCount})` : 'tests:unknown'
  const outcome: ProvingOutcome = exitCode === 0 ? 'passed' : 'failed'
  const logText = [
    `$ ${plan.testCommand.join(' ')}`,
    `exit      ${exitCode}`,
    `${skippedSegment}`,
    `${testsSegment}`,
    `worktree  ${plan.worktreePath}`,
    `head      ${plan.headCommit}`,
    '--- stdout ---',
    stdout === '' || stdout.endsWith('\n') ? stdout : `${stdout}\n`,
    '--- stderr ---',
    stderr === '' || stderr.endsWith('\n') ? stderr : `${stderr}\n`,
  ].join('\n')
  const logBytes = Buffer.from(logText, 'utf8')
  writeFileSync(logAbsolutePath, logBytes)

  const digest = createHash('sha256')
  digest.update(`${plan.testCommand.join(' ')}\nexit ${exitCode}\nhead ${plan.headCommit}\n`)
  digest.update(logBytes)
  const evidenceDigest = digest.digest('hex')
  const evidence =
    `porting test run ${plan.proveRunId}: ${plan.testCommand.join(' ')} exit ${exitCode} ` +
    `${skippedSegment} ${testsSegment} sha256:${evidenceDigest} log:${logRelativePath}`

  const result: BehaviourCheckKind = plan.checkKind
  const passed = exitCode === 0
  const behaviourChecks: ProofRecord['behaviourChecks'] = (item.criteria?.entries ?? []).map(
    (entry) => ({
      kind: result,
      name: `${entry.id} ${shortExpected(entry.expectedBehaviour)}`.trim(),
      result: passed ? ('passed' as const) : ('failed' as const),
      evidence,
    }),
  )

  const leanness = computeLeanness(plan.worktreePath, plan.baseCommit)
  const proof: ProofRecord = {
    behaviourChecks,
    tiers: item.proof?.tiers ?? [],
    exceptions: (item.proof?.exceptions ?? []).map((exception) => ({
      tier: exception.tier,
      sourceBehaviour: exception.sourceBehaviour,
      targetDifference: exception.targetDifference,
      reason: exception.reason,
    })),
    leanness: {
      singleUseHelpers: leanness.singleUseHelpers,
      productionLoc: leanness.productionLoc,
      testLoc: leanness.testLoc,
    },
  }

  const saved = recordAgentReturn({
    registryDir,
    itemId: plan.itemId,
    by: plan.holderAgentId,
    proof,
    expectedCriteriaRevision: plan.criteriaRevision,
    eventLog,
    ...(input.now === undefined ? {} : { now: input.now }),
  })

  const endedAt = (input.now ?? (() => new Date()))().toISOString()
  try {
    eventLog.append({
      kind: 'porting.proofGenerated',
      subjectId: plan.itemId,
      actor: plan.holderAgentId,
      time: endedAt,
      after: {
        proveRunId: plan.proveRunId,
        portingRunId: plan.portingRunId,
        testCommand: plan.testCommand,
        checkKind: plan.checkKind,
        exitCode,
        outcome,
        skipped,
        testsExecuted,
        testsExecutedCount: executedCount,
        evidenceDigest,
        logPath: logRelativePath,
        checks: behaviourChecks.length,
        passedChecks: behaviourChecks.filter((check) => check.result === 'passed').length,
        worktreePath: plan.worktreePath,
        baseCommit: plan.baseCommit,
        headCommit: plan.headCommit,
        leanness,
      },
    })
  } catch {
    // The returned proof and its board.returned event stand without this one.
  }

  const jobs = new JobStore(join(cacheDir, DB_FILE))
  try {
    const job = jobs.create({
      name: `Proving run ${plan.itemId}`,
      type: 'prove',
      startedBy: plan.holderAgentId,
      runner: null,
      model: null,
    })
    jobs.update(job.id, {
      state: passed ? 'succeeded' : 'failed',
      phase: `Proving ${passed ? 'passed' : 'failed'}`,
      done: behaviourChecks.filter((check) => check.result === 'passed').length,
      total: behaviourChecks.length,
      startedAt,
      endedAt,
      error: passed
        ? null
        : {
            code: ATLAS_CODES.provingTestStopped,
            message: `The test command exited ${exitCode}`,
            preserved: `test output kept at ${logRelativePath}`,
          },
      preserved: passed ? null : `test output kept at ${logRelativePath}`,
    })
  } catch {
    // The returned proof above is the record; a job write failure must not undo it.
  } finally {
    jobs.close()
  }

  const card = deriveBoardState(saved, undefined)
  return {
    proveRunId: plan.proveRunId,
    itemId: plan.itemId,
    holderAgentId: plan.holderAgentId,
    portingRunId: plan.portingRunId,
    worktreePath: plan.worktreePath,
    baseCommit: plan.baseCommit,
    headCommit: plan.headCommit,
    testCommand: plan.testCommand,
    checkKind: plan.checkKind,
    exitCode,
    outcome,
    skipped,
    testsExecuted,
    testsExecutedCount: executedCount,
    evidenceDigest,
    evidence,
    logPath: logAbsolutePath,
    logRelativePath,
    checksCount: behaviourChecks.length,
    passedChecks: behaviourChecks.filter((check) => check.result === 'passed').length,
    leanness,
    item: saved,
    card,
  }
}
