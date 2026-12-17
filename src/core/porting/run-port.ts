import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { appendBoundedRunnerWarning, BUNDLE_STDIN_LIMIT_BYTES } from '../../swarm/cli-runner.ts'
import type { Runner, RunnerBundle, RunnerEvent } from '../../swarm/runner.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import {
  addTokenUsage,
  type EventLog,
  EventLog as EventLogCtor,
  type TokenUsage,
} from '../events/log.ts'
import { GraphStore } from '../graph/store.ts'
import {
  assertNotVerifierIdentity,
  authorizeAction,
  loadIdentityStore,
  type ResolvedIdentity,
} from '../identity/store.ts'
import { JobStore } from '../jobs/store.ts'
import { assertExecutionTargetAllowed, isPathInsideOrEqual } from '../queue/job-sheet.ts'
import {
  assertLaunchWithinConcurrencyLimit,
  loadQueueRecord,
  loadQueueRecordForActor,
  releaseQueuedItem,
} from '../queue/store.ts'
import { DB_FILE, repositoryByRole, repositoryPath, type Workspace } from '../workspace/config.ts'
import { parseNulPaths, parsePorcelainZ, statusLinesFromPorcelainZ } from './git-status.ts'
import { computeTreeHash } from './prove.ts'

/**
 * Native porting execution (ticket #149, hardened by its review): consume
 * one queued, assigned job sheet, create an isolated git worktree of the
 * target repository inside the workspace cache, invoke one runner adapter
 * there in worktree mode with the job sheet and pinned source contents as
 * its bundle, and record the outcome truthfully.
 *
 * Boundaries held here:
 * - The holder check is the gate: the item must be assigned, and the caller
 *   must be the assignment holder, or the run is refused writing nothing.
 *   A configured holder is authorized for implementation work (verifier
 *   refused, validation refused outside a validation workspace) and the CLI
 *   requires its credential before planning. A per-item launch lock (created
 *   before the worktree, removed only by its owner) refuses a second
 *   concurrent launch, and the holder is re-verified after acquiring it.
 * - The queue concurrency limit (ticket #206) is re-checked at launch
 *   before the lock or any worktree/run artifact: active assignments must
 *   not exceed the limit recorded on them when admitted (legacy assignments
 *   count as the default 1), or the run is refused coded naming the limit
 *   and every holder, preserving all state.
 * - Disjoint roots: neither the target inside the source nor the source
 *   inside the target is accepted, the worktree/cache path must not sit
 *   inside the source, and the target must be a git worktree root (its
 *   --show-toplevel realpath equals the target realpath), never a subdir.
 * - Source material is pinned and complete: files resolve from the job
 *   sheet pointers through the current build to the pinned export at the
 *   pinned source commit, are realpath-contained inside that export, and
 *   travel in the bundle as contents (bounded, coded refusal over the cap
 *   or on any unresolved pointer). The bundle never contains a live source
 *   checkout path. The live source HEAD and status are captured before and
 *   after the runner; any delta fails the run coded and is never repaired
 *   by this service.
 * - Supported porting adapters are claude, codex and opencode, all
 *   edit-only in practice (see PORTING_AGENT_CAPABILITIES): claude
 *   (acceptEdits approves edits, not general bash) and codex
 *   (workspace-write keeps .git read-only) leave an uncommitted diff;
 *   opencode runs with `--standalone` against a private server whose env
 *   carries the validated v2 deny rules (`external_directory`, `shell`
 *   and `edit ../**`, tickets #166): the shell tool is fully off, so the
 *   agent writes through the edit tools inside the worktree only. The
 *   `edit ../**` deny matters because `external_directory` is scoped to
 *   the git project, not the cwd, and absolute outside paths
 *   canonicalize to `../...` for edit matching. No porting adapter is
 *   told to run shell, git, tests, or commit: Atlas captures the diff,
 *   the service runs tests (prove) and commits (promote). Hermes and pi
 *   are refused before spawn: they cannot confine their tools at all.
 *   Claude and codex are stub-verified only; their live confinement
 *   smoke is a recorded pre-second-migration gate.
 * - No escaping tracked symlink (ticket #175): before anything is
 *   created, tracked symlinks at the base commit are resolved against
 *   the planned worktree and any that resolve outside it refuse the run
 *   coded, naming each path and resolved target. Tracked links only;
 *   untracked pre-existing links are not covered.
 * - Success leaves the assignment assigned (returning proof is the
 *   holder's next step, ticket #150 territory); failure, cancel and
 *   timeout release the assignment only while the original holder still
 *   holds it, keep the worktree, and always land the job record and the
 *   finished event. Nothing here marks proof or done.
 */

/** Total pinned source content a bundle may carry; over this the run is refused naming the files. */
export const PORTING_SOURCE_CONTENT_CAP_BYTES = 256 * 1024

export type PortingOutcome = 'succeeded' | 'failed' | 'cancelled' | 'timeout'

/** What a porting agent can do, by runner. All supported adapters are edit-only here. */
export interface PortingAgentCapabilities {
  runner: string
  canEditFiles: boolean
  canRunShell: boolean
  canCommit: boolean
}

export const PORTING_AGENT_CAPABILITIES: Record<string, PortingAgentCapabilities> = {
  claude: { runner: 'claude', canEditFiles: true, canRunShell: false, canCommit: false },
  codex: { runner: 'codex', canEditFiles: true, canRunShell: false, canCommit: false },
  opencode: { runner: 'opencode', canEditFiles: true, canRunShell: false, canCommit: false },
}

export function portingCapabilities(runnerName: string): PortingAgentCapabilities {
  return (
    PORTING_AGENT_CAPABILITIES[runnerName] ?? {
      runner: runnerName,
      canEditFiles: false,
      canRunShell: false,
      canCommit: false,
    }
  )
}

/**
 * Holder authorization for a port launch (decision D38, ticket #206): a
 * configured holder must be allowed to act as the implementation agent.
 * Verifier identities are refused with the specific verifier code; a
 * validation identity is refused outside a validation-classified workspace
 * (and reads only the base queue, never a validation overlay). Legacy
 * unconfigured agent ids keep their pre-identity behaviour.
 */
function assertPortHolderAllowed(input: {
  registryDir: string
  holder: string
  itemId: string
}): void {
  const store = loadIdentityStore(input.registryDir)
  const identity = store.identities.find((candidate) => candidate.id === input.holder)
  if (identity === undefined) return
  authorizeAction({
    registryDir: input.registryDir,
    identity: input.holder,
    action: 'board.return',
    by: input.holder,
    store,
  })
}

/** The unique bundle transport file name for one run (review C3). */
export function portingBundleFileName(runId: string): string {
  return `port-bundle-${runId}.json`
}

/**
 * The effective token total a runner reported, or undefined when it
 * reported nothing usable: the total counter wins, otherwise the parts
 * sum (the charts replay reads the same way). Cost observability only.
 */
function effectiveTokenTotal(tokens: TokenUsage | undefined): number | undefined {
  if (tokens === undefined) return undefined
  const total =
    tokens.total > 0
      ? tokens.total
      : tokens.input + tokens.output + tokens.reasoning + tokens.cacheRead + tokens.cacheWrite
  return total > 0 ? total : undefined
}

/** The usage worth recording (ticket #163): present only with a positive effective total. */
function recordedTokenUsage(tokens: TokenUsage | undefined): TokenUsage | undefined {
  return effectiveTokenTotal(tokens) === undefined ? undefined : tokens
}

export interface PortingPlan {
  runId: string
  itemId: string
  agentId: string
  runnerName: string
  model: string | null
  jobSheetRevision: number
  targetPath: string
  sourcePath: string
  /** The pinned source commit the bundle contents come from, when the job sheet cites files. */
  sourceCommit: string | null
  worktreePath: string
  branch: string
  baseCommit: string
  /** True when the target checkout had uncommitted changes (the worktree still bases on HEAD). */
  targetDirty: boolean
  targetStatus: string[]
  /** Repo-relative source files resolved from the pinned export (bounded to the job sheet pointers). */
  sourceFiles: string[]
  sourcePointers: string[]
  runFolder: string
  bundleFileName: string
  validationOnly?: boolean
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
  sourceCommit: string | null
  headCommit?: string
  /** Worktree tree hash at capture time (ticket #158, see computeTreeHash in prove.ts); proving recomputes and compares it. */
  treeHash?: string
  /** True when HEAD moved past the base commit (some adapters cannot commit; then false). */
  agentCommitted: boolean
  changedFiles: string[]
  diffStat: string
  targetDirty: boolean
  targetStatus: string[]
  sourceFiles: string[]
  transcriptPath: string
  runFolder: string
  /** True when a failed run skipped its release because the item had been reassigned. */
  skippedRelease?: boolean
  /** The live source delta (HEAD/status lines) when the source changed during the run. */
  sourceDelta?: string[]
  /** True when the agent staged the bundle transport artifact into the committed tree. */
  bundleCommitted?: boolean
  /**
   * Token usage the runner reported for this run, when it reported any
   * (ticket #163). Cost observability only, never proof of leanness or
   * completion; absent when the runner reported nothing usable.
   */
  tokens?: TokenUsage
  /**
   * Named runner warnings (`name: message`, ticket #178): malformed
   * output lines the runner tolerated and recorded instead of failing
   * the run. Absent when none occurred; never a proof or outcome input.
   */
  warnings?: string[]
  validationOnly?: boolean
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
  /** Optional acting identity resolved from a presented credential. */
  identity?: string | ResolvedIdentity | undefined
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
  /** An injected graph store for source resolution; the caller keeps ownership. */
  graphStore?: GraphStore | undefined
  /** Settings name of the source repository, when no workspace gives it. */
  sourceName?: string | undefined
  /** The pinned source export (directory and commit) when the caller resolved it; wins over the build. */
  pinnedSource?: { exportDir: string; commit: string } | undefined
}

const DIFF_STAT_LIMIT = 8000
const STATUS_LIMIT = 50
const RUN_ID_PATTERN = /^[A-Za-z0-9._-]+$/

/** A run id that sorts by time, the swarm pattern: run-<UTC stamp>-<random>. */
export function newPortingRunId(now: Date = new Date()): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  return `run-${stamp}-${randomBytes(3).toString('hex')}`
}

/** Reject a caller runId that could escape its folders, before anything is created. */
export function assertRunIdValid(runId: string | undefined): void {
  if (runId === undefined) return
  if (!RUN_ID_PATTERN.test(runId) || runId.includes('..')) {
    throw new AtlasError({
      code: ATLAS_CODES.usage,
      message: `Invalid porting run id "${runId}"`,
      why: 'a run id is used inside cache paths, so it may contain only letters, digits, dot, underscore and hyphen, and no parent traversal',
      fix: 'Retry without --run-id style input, or with a run id matching [A-Za-z0-9._-]+ without ".."',
      preserved: 'nothing was changed',
    })
  }
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '-') || 'item'
}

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
  const stdout = result.stdout ?? ''
  return {
    ok: result.status === 0,
    stdout: trim ? stdout.trim() : stdout,
    stderr: (result.stderr ?? '').trim(),
  }
}

/**
 * Lines of git output with leading characters preserved (ticket #178).
 * Porcelain status lines are `XY <path>`: when the first line is an
 * unstaged modification (` M README.md`), trimming the whole output
 * strips that leading space, and a 3-char prefix slice then eats the
 * path's first character (`EADME.md` phantom). Line splitting therefore
 * never trims the raw output. Path-bearing commands use `-z` with the
 * exact parsers in git-status.ts (issue #186), so non-ASCII paths never
 * arrive C-quoted.
 */
function gitLines(cwd: string, args: readonly string[]): string[] {
  const result = git(cwd, args, false)
  if (!result.ok) return []
  return result.stdout
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line !== '')
}

/** Line-shaped status from `git status --porcelain -z --untracked-files=all`. */
function statusLines(cwd: string): string[] {
  const result = git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all'], false)
  if (!result.ok) return []
  return statusLinesFromPorcelainZ(result.stdout)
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

/** Runners that cannot confine worktree writes, refused before anything is written. */
const WORKTREE_REFUSAL_REASONS: Record<string, string> = {
  hermes:
    'Hermes cannot run a porting execution: it has no documented tool gating, so its writes cannot be confined to the target worktree',
  pi: 'pi cannot run a porting execution: its tool selection does not confine write, edit or bash tools to the target worktree',
}

function assertWorktreeRunnerAllowed(runnerName: string): void {
  const reason = WORKTREE_REFUSAL_REASONS[runnerName]
  if (reason === undefined) return
  throw new AtlasError({
    code: ATLAS_CODES.runnerModeUnsupported,
    message: reason,
    why: 'faking confinement would risk edits outside the isolated worktree',
    fix: 'Retry with --runner claude, codex or opencode',
    preserved: 'nothing was changed: no worktree was created and the assignment is unchanged',
  })
}

interface TrackedSymlink {
  /** Repo-relative path, posix separators as git reports it. */
  path: string
  /** Link target text exactly as committed (the blob contents). */
  targetText: string
}

/**
 * Tracked symlinks at the base commit (ticket #175): `ls-tree` entries of
 * mode 120000, with the target text read from the blob, so the scan needs
 * no filesystem symlink support (on Windows a checkout may materialise a
 * tracked link as a plain text file, and creating real links needs
 * privilege the fixture and the scan must not require). A tree that
 * cannot be read refuses coded (fail closed) rather than scanning
 * nothing and allowing the run.
 */
function trackedSymlinks(targetPath: string, baseCommit: string): TrackedSymlink[] {
  const tree = git(targetPath, ['ls-tree', '-r', '-z', baseCommit])
  if (!tree.ok) {
    throw new AtlasError({
      code: ATLAS_CODES.gitFailed,
      message: `Could not list the target tree at ${baseCommit} to scan for tracked symlinks`,
      why: tree.stderr === '' ? 'git ls-tree failed' : tree.stderr,
      fix: 'Check the target repository state, then retry',
      preserved: 'nothing was changed: no worktree was created and nothing was spawned',
    })
  }
  const links: TrackedSymlink[] = []
  for (const entry of tree.stdout.split('\0')) {
    if (entry === '') continue
    const tab = entry.indexOf('\t')
    if (tab === -1) continue
    const [mode, , sha] = entry.slice(0, tab).split(' ')
    const path = entry.slice(tab + 1)
    if (mode !== '120000' || sha === undefined || path === '') continue
    const blob = git(targetPath, ['cat-file', '-p', sha])
    if (!blob.ok) {
      throw new AtlasError({
        code: ATLAS_CODES.gitFailed,
        message: `Could not read tracked symlink ${path} at ${baseCommit} to scan it`,
        why: blob.stderr === '' ? 'git cat-file failed' : blob.stderr,
        fix: 'Check the target repository state, then retry',
        preserved: 'nothing was changed: no worktree was created and nothing was spawned',
      })
    }
    links.push({ path, targetText: blob.stdout })
  }
  return links
}

/**
 * Resolve one tracked link inside the planned worktree, following chains
 * between tracked links lexically (bounded; a cycle that never leaves
 * the worktree stops there and resolves inside). Containment itself is
 * decided by `isPathInsideOrEqual`, which realpaths the nearest existing
 * ancestors, so an existing junction on the path is honoured too.
 */
function resolveTrackedSymlink(
  worktreePath: string,
  link: TrackedSymlink,
  byPath: ReadonlyMap<string, string>,
): string {
  const lookup = (repoRelative: string): string | undefined => {
    const exact = byPath.get(repoRelative)
    if (exact !== undefined || process.platform !== 'win32') return exact
    const wanted = repoRelative.toLowerCase()
    for (const [path, target] of byPath) {
      if (path.toLowerCase() === wanted) return target
    }
    return undefined
  }
  let resolved = isAbsolute(link.targetText)
    ? resolve(link.targetText)
    : resolve(worktreePath, dirname(link.path.split('/').join(sep)), link.targetText)
  const visited = new Set<string>()
  for (let hop = 0; hop <= byPath.size; hop += 1) {
    const rel = relative(worktreePath, resolved).split(sep).join('/')
    if (rel.startsWith('../') || rel === '..' || isAbsolute(rel)) break
    const key = process.platform === 'win32' ? rel.toLowerCase() : rel
    if (visited.has(key)) break
    visited.add(key)
    const next = lookup(rel)
    if (next === undefined) break
    resolved = isAbsolute(next) ? resolve(next) : resolve(dirname(resolved), next)
  }
  return resolved
}

/**
 * Refuse a base tree whose tracked symlinks resolve outside the porting
 * worktree (ticket #175): writes through such a link resolve inside by
 * path, so the edit deny rules cannot backstop them, and the agent would
 * write outside the worktree. Coverage, stated honestly: tracked links
 * at the base commit only (mode 120000), including dangling links (the
 * target need not exist) and chains between tracked links. Untracked
 * pre-existing links and untracked Windows junctions are not scanned;
 * mid-run link creation stays impossible with the shell off.
 */
export function assertNoEscapingTrackedSymlinks(
  targetPath: string,
  baseCommit: string,
  worktreePath: string,
): void {
  const links = trackedSymlinks(targetPath, baseCommit)
  if (links.length === 0) return
  const byPath = new Map(links.map((link) => [link.path, link.targetText]))
  const offenders: string[] = []
  for (const link of links) {
    const resolved = resolveTrackedSymlink(worktreePath, link, byPath)
    if (!isPathInsideOrEqual(resolved, worktreePath)) {
      offenders.push(`${link.path} -> ${resolved}`)
    }
  }
  if (offenders.length > 0) {
    throw new AtlasError({
      code: ATLAS_CODES.portingSymlinkEscape,
      message: `Refusing to port: tracked symlink(s) in the target tree resolve outside the porting worktree: ${offenders.join('; ')}`,
      why: 'writes through such a link resolve inside by path, so the edit deny rules cannot backstop them and the agent would write outside the worktree',
      fix: 'Remove or replace each named link in the target tree (or port from a tree without it), then retry',
      preserved: 'nothing was changed: no worktree was created and nothing was spawned',
    })
  }
}

interface SourceFileContent {
  path: string
  content: string
}

interface SourceResolution {
  commit: string | null
  files: string[]
  contents: SourceFileContent[]
}

/**
 * Resolve pinned source contents: job sheet pointers through the current
 * build's graph to files in the pinned export (repos/<source>/<commit>
 * under the cache, the run-plan pattern), realpath-contained inside the
 * export. Coded refusals name every unresolved pointer (no node, no file,
 * missing in the export, escaping the export) and refuse over the content
 * cap naming the files. Opens the store read-only so planning writes
 * nothing.
 */
function resolvePinnedSource(
  input: RunPortingInput,
  cacheDir: string,
  sourceName: string | undefined,
  pointers: readonly string[],
): SourceResolution {
  if (pointers.length === 0) return { commit: null, files: [], contents: [] }

  let store: GraphStore | undefined
  let owned = false
  const openStore = (): GraphStore | null => {
    if (input.graphStore !== undefined) return input.graphStore
    const dbPath = join(cacheDir, DB_FILE)
    if (!existsSync(dbPath)) return null
    try {
      store = new GraphStore(dbPath, { readonly: true })
      owned = true
      return store
    } catch {
      return null
    }
  }

  try {
    const graph = openStore()
    if (graph === null) {
      throw new AtlasError({
        code: ATLAS_CODES.portingSourceUnresolved,
        message: 'Cannot resolve the job sheet source files: no graph build is available',
        why: `pointers ${pointers.join(', ')} cannot be resolved without the current build`,
        fix: 'Run atlas build first, then retry',
        preserved: 'nothing was changed: no worktree was created',
      })
    }
    let buildCommit: string | null = null
    try {
      const build = graph.currentBuild()
      if (build !== null && sourceName !== undefined) {
        const repos = build.metadata.repos as Record<string, { commit: string } | undefined>
        buildCommit = repos[sourceName]?.commit ?? null
      }
    } catch {
      buildCommit = null
    }
    const commit = input.pinnedSource?.commit ?? buildCommit
    const exportDir =
      input.pinnedSource?.exportDir ??
      (commit !== null && sourceName !== undefined
        ? join(cacheDir, 'repos', sourceName, commit)
        : null)
    if (commit === null || exportDir === null || !existsSync(exportDir)) {
      throw new AtlasError({
        code: ATLAS_CODES.portingPinnedExportMissing,
        message: 'The pinned source export is missing, so the job sheet source cannot be read',
        why:
          commit === null
            ? 'the current build records no pin for the source repository'
            : `${exportDir} does not exist`,
        fix: 'Run atlas build again, then retry',
        preserved: 'nothing was changed: no worktree was created',
      })
    }

    const nodes = new Map(graph.getNodes(pointers).map((node) => [node.id, node]))
    const unresolved: string[] = []
    const byPath = new Map<string, string>()
    for (const pointer of pointers) {
      const node = nodes.get(pointer)
      const raw = node?.file ?? (typeof node?.props.file === 'string' ? node.props.file : undefined)
      if (raw === undefined || raw === '') {
        unresolved.push(pointer)
        continue
      }
      let rel: string
      let abs: string
      if (isAbsolute(raw)) {
        if (!isPathInsideOrEqual(raw, exportDir)) {
          unresolved.push(`${pointer} (${raw} escapes the pinned export)`)
          continue
        }
        rel = relative(resolve(exportDir), resolve(raw)).split(sep).join('/')
        abs = raw
      } else {
        rel = raw.split(sep).join('/')
        abs = join(exportDir, rel)
      }
      if (rel.startsWith('../') || rel === '..' || !existsSync(abs)) {
        unresolved.push(`${pointer} (${rel} is not in the pinned export)`)
        continue
      }
      if (!isPathInsideOrEqual(abs, exportDir)) {
        unresolved.push(`${pointer} (${rel} escapes the pinned export)`)
        continue
      }
      byPath.set(rel, abs)
    }
    if (unresolved.length > 0) {
      throw new AtlasError({
        code: ATLAS_CODES.portingSourceUnresolved,
        message: `Cannot resolve ${unresolved.length} job sheet source pointer(s) in the pinned export`,
        why: `unresolved: ${unresolved.join('; ')}`,
        fix: 'Rebuild the graph (atlas build), or fix the item source pointers, then retry',
        preserved: 'nothing was changed: no worktree was created',
      })
    }

    const contents: SourceFileContent[] = []
    let total = 0
    for (const path of [...byPath.keys()].sort()) {
      const content = readFileSync(byPath.get(path) as string, 'utf8')
      total += Buffer.byteLength(content, 'utf8')
      contents.push({ path, content })
    }
    if (total > PORTING_SOURCE_CONTENT_CAP_BYTES) {
      throw new AtlasError({
        code: ATLAS_CODES.portingSourceTooLarge,
        message: `The pinned source for this item is ${total} bytes, over the ${PORTING_SOURCE_CONTENT_CAP_BYTES} byte bundle cap`,
        why: `files: ${contents.map((file) => file.path).join(', ')}`,
        fix: 'Split the item into smaller pieces, then retry',
        preserved: 'nothing was changed: no worktree was created',
      })
    }
    return { commit, files: contents.map((file) => file.path), contents }
  } finally {
    if (owned) store?.close()
  }
}

interface Resolved {
  plan: PortingPlan
  registryDir: string
  cacheDir: string
  sourceContents: SourceFileContent[]
}

/**
 * Resolve a porting plan: holder check, disjoint-roots and worktree-cache
 * containment, target toplevel equality, pinned source contents, worktree
 * path and branch. Reads only: no worktree, no run folder, no lock, no
 * event, no queue write.
 */
export function planPorting(input: RunPortingInput): PortingPlan {
  return resolvePorting(input).plan
}

/**
 * Validation simulation base (ticket #214): validation promotions commit
 * each proven item's diff on its own port branch without fast-forwarding
 * the target repository, so later porting items base on the latest
 * validation promotion commit in the same workspace instead of the target
 * HEAD (which validation simulation never touches). Production workspaces
 * never read this ignored cache pointer.
 */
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

function resolvePorting(input: RunPortingInput): Resolved {
  assertRunIdValid(input.runId)
  const registryDir = registryDirOf(input)
  const cacheDir = cacheDirOf(input, registryDir)
  const runnerName = runnerNameOf(input)
  if (runnerName === undefined || runnerName.trim() === '') {
    throw new AtlasError({
      code: ATLAS_CODES.usage,
      message: 'A porting run needs a runner',
      why: 'no runner instance, factory or runnerName was given',
      fix: 'Choose a runner (opencode, claude or codex) and retry',
      preserved: 'nothing was changed',
    })
  }
  assertWorktreeRunnerAllowed(runnerName)

  const identityStore = loadIdentityStore(registryDir)
  const actingIdentityId = typeof input.identity === 'string' ? input.identity : input.identity?.id
  if (actingIdentityId !== undefined) {
    const actingEntry = identityStore.identities.find(
      (identity) => identity.id === actingIdentityId,
    )
    if (actingEntry?.kind === 'verifier') {
      throw new AtlasError({
        code: ATLAS_CODES.verifierCannotImplement,
        message: `Verifier identity ${actingEntry.id} cannot launch porting for item ${input.itemId}`,
        why: 'porting execution is implementation work, separate from the verifier acceptance role',
        fix: 'Act with the assignment holder implementation identity for porting',
        preserved: 'nothing was changed: no worktree was created',
      })
    }
  }
  const validationOnly = identityStore.workspaceClassification === 'validation'
  const record = validationOnly
    ? loadQueueRecordForActor(registryDir, { validationOnly: true })
    : loadQueueRecord(registryDir)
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
  assertNotVerifierIdentity({
    registryDir,
    identityId: holder,
    subject: `port item ${input.itemId}`,
  })
  assertPortHolderAllowed({ registryDir, holder, itemId: input.itemId })
  assertLaunchWithinConcurrencyLimit(record, input.itemId)

  const targetPath = resolve(entry.assignment.targetPath)
  const sourcePath =
    input.workspace === undefined
      ? resolve(entry.assignment.sourcePath)
      : repositoryPath(input.workspace, repositoryByRole(input.workspace.config, 'source'))
  // Disjoint roots (review C6): refused in both directions, before any write.
  assertExecutionTargetAllowed(targetPath, sourcePath)
  if (isPathInsideOrEqual(sourcePath, targetPath)) {
    throw new AtlasError({
      code: ATLAS_CODES.portingTargetOverlapsSource,
      message: `Refusing to port from a source inside the target: ${sourcePath} is inside ${targetPath}`,
      why: 'source and target must be disjoint roots for execution, or writes cannot be told apart from source edits',
      fix: 'Point the assignment at the target repository root, disjoint from the source root',
      preserved: 'nothing was changed: no worktree was created',
    })
  }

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
  // Target toplevel equality (review C7): a subdirectory target is refused.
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
          : `the worktree root is ${toplevel.stdout}, so porting here would silently scope to a subdirectory`,
      fix: 'Point the assignment at the target repository root',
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
  const targetStatus = statusLines(targetPath).slice(0, STATUS_LIMIT)
  const baseCommit =
    (validationOnly ? validationBaseCommit(targetPath, cacheDir) : null) ?? head.stdout
  const now = input.now ?? (() => new Date())
  const runId = input.runId ?? newPortingRunId(now())
  const suffix = `${sanitize(input.itemId)}-${runId}`
  const worktreePath = join(cacheDir, 'port-worktrees', suffix)
  if (isPathInsideOrEqual(worktreePath, sourcePath) || isPathInsideOrEqual(cacheDir, sourcePath)) {
    throw new AtlasError({
      code: ATLAS_CODES.portingTargetOverlapsSource,
      message: `Refusing to create the porting worktree inside the source checkout: ${worktreePath}`,
      why: 'the cache and worktree parent must stay outside the pinned source, or agent writes could land in the source',
      fix: 'Move the workspace cache outside the source repository, then retry',
      preserved: 'nothing was changed: no worktree was created',
    })
  }
  // Tracked-symlink preflight (ticket #175), before anything is created:
  // a base-tree link resolving outside the planned worktree would let
  // edit-tool writes escape the deny rules by path.
  assertNoEscapingTrackedSymlinks(targetPath, baseCommit, worktreePath)

  const sourceName =
    input.sourceName ??
    (input.workspace === undefined
      ? entry.jobSheet.sourcePointers[0]?.split(':')[0]
      : repositoryByRole(input.workspace.config, 'source').name)
  const source = resolvePinnedSource(input, cacheDir, sourceName, entry.jobSheet.sourcePointers)

  const plan: PortingPlan = {
    runId,
    itemId: input.itemId,
    agentId: holder,
    runnerName,
    model: input.model ?? null,
    jobSheetRevision: entry.jobSheet.revision,
    targetPath,
    sourcePath,
    sourceCommit: source.commit,
    worktreePath,
    branch: `port/${suffix}`,
    baseCommit,
    targetDirty: targetStatus.length > 0,
    targetStatus,
    sourceFiles: source.files,
    sourcePointers: [...entry.jobSheet.sourcePointers],
    runFolder: join(cacheDir, 'runs', runId),
    bundleFileName: portingBundleFileName(runId),
    ...(validationOnly ? { validationOnly: true } : {}),
  }
  return { plan, registryDir, cacheDir, sourceContents: source.contents }
}

/**
 * The bundle an agent receives: job sheet, pinned source contents, and
 * instructions normalized by adapter capability. No supported porting
 * adapter can run shell or commit here, so every bundle says edits only,
 * leave the diff uncommitted, and never stage the transport artifact.
 */
export function buildPortingBundle(
  plan: PortingPlan,
  jobSheet: unknown,
  sourceContents: readonly SourceFileContent[] = [],
): string {
  const capabilities = portingCapabilities(plan.runnerName)
  const lines = [
    'You are porting one item into the target, one-to-one, from the pinned source contents below.',
    `Implement in THIS worktree only: ${plan.worktreePath} (branch ${plan.branch}, base ${plan.baseCommit}).`,
    `Pinned source commit: ${plan.sourceCommit ?? '(none cited)'}. The source contents below are complete for this job sheet; there is no live source checkout to read and none may be edited.`,
    'Follow the behaviours in the job sheet. Internal code shape follows target conventions; observable behaviour stays faithful to the source.',
    capabilities.canEditFiles
      ? 'Make your changes by editing files in this worktree only.'
      : 'This runner cannot edit files; report that instead of attempting writes.',
    capabilities.canRunShell
      ? 'You may run shell commands inside this worktree only.'
      : 'Do NOT attempt shell commands, git, or tests: this runner cannot run them in a porting run.',
    capabilities.canCommit
      ? 'Commit your work with a conventional message (type(scope): imperative subject).'
      : 'Leave your changes UNCOMMITTED: Atlas captures the diff stat and does NOT commit for you.',
    `The file ${plan.bundleFileName} may appear in the worktree as bundle transport only. Never stage or commit it; Atlas owns it and removes it after the run.`,
    'Do not mark anything done and do not record proof: returning proof is a separate later step by the assignment holder.',
    '',
    'Pinned source files (repo-relative path, then contents):',
  ]
  if (sourceContents.length === 0) {
    lines.push('(none cited by the job sheet)')
  } else {
    for (const file of sourceContents) {
      lines.push(
        '',
        `--- ${file.path}`,
        file.content.endsWith('\n') ? file.content : `${file.content}\n`,
      )
    }
  }
  lines.push('', 'Job sheet (JSON):', JSON.stringify(jobSheet, null, 2))
  return `${lines.join('\n')}\n`
}

interface SourceState {
  head: string | null
  status: string[]
}

/** Live source HEAD and status for integrity capture; nulls when the source is not a git worktree. */
function captureSourceState(sourcePath: string): SourceState {
  const inside = git(sourcePath, ['rev-parse', '--is-inside-work-tree'])
  if (!inside.ok || inside.stdout !== 'true') return { head: null, status: [] }
  const head = git(sourcePath, ['rev-parse', 'HEAD'])
  return {
    head: head.ok && head.stdout !== '' ? head.stdout : null,
    status: statusLines(sourcePath),
  }
}

function sourceDelta(before: SourceState, after: SourceState): string[] {
  if (before.head === null && after.head === null && before.status.length === 0) return []
  const lines: string[] = []
  if (before.head !== after.head)
    lines.push(`HEAD ${before.head ?? '(none)'} -> ${after.head ?? '(none)'}`)
  const beforeSet = new Set(before.status)
  const afterSet = new Set(after.status)
  for (const line of after.status) if (!beforeSet.has(line)) lines.push(`+ ${line}`)
  for (const line of before.status) if (!afterSet.has(line)) lines.push(`- ${line}`)
  return lines.slice(0, STATUS_LIMIT)
}

interface LaunchLock {
  path: string
  runId: string
}

/** Acquire the per-item launch lock (wx create) before any worktree work. */
function acquireLaunchLock(
  cacheDir: string,
  itemId: string,
  runId: string,
  agentId: string,
): LaunchLock {
  const locksDir = join(cacheDir, 'port-worktrees', '.locks')
  mkdirSync(locksDir, { recursive: true })
  const path = join(locksDir, `${sanitize(itemId)}.lock`)
  const contents = `${runId}\n${agentId}\n`
  let fd: number
  try {
    fd = openSync(path, 'wx')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      let heldBy = 'another run'
      try {
        heldBy = readFileSync(path, 'utf8').trim().split('\n')[0] || heldBy
      } catch {
        // The holder detail is best-effort only.
      }
      throw new AtlasError({
        code: ATLAS_CODES.portingAlreadyRunning,
        message: `Item ${itemId} already has a porting run launching or running (${heldBy})`,
        why: 'the per-item launch lock is held, so a second agent process must not port the same job sheet at once',
        fix: 'Wait for the running port to finish, then retry',
        preserved: 'nothing was changed: no worktree was created and the assignment is unchanged',
      })
    }
    throw error
  }
  try {
    writeSync(fd, contents)
  } finally {
    closeSync(fd)
  }
  return { path, runId }
}

/** Remove the launch lock only when it is still ours. */
function releaseLaunchLock(lock: LaunchLock): void {
  try {
    const held = readFileSync(lock.path, 'utf8').trim().split('\n')[0]
    if (held === lock.runId) rmSync(lock.path, { force: true })
  } catch {
    // Already gone; releasing a lock must never fail the run landing.
  }
}

/** Best-effort rmdir of folders this run created; never recursive, never non-empty. */
function removeEmptyDir(path: string): void {
  try {
    rmdirSync(path)
  } catch {
    // Non-empty or already gone: leave it for inspection.
  }
}

/**
 * Execute one porting run in an isolated target worktree. Refusals before
 * the run starts throw a coded AtlasError writing nothing (or, after the
 * launch lock, only the lock which is then released). A runner failure,
 * cancel, timeout, committed bundle artifact, or live-source modification
 * returns a failed (or cancelled/timeout) result, releases the assignment
 * holder-scoped, keeps the worktree, and always finalizes the job record
 * and finished event.
 */
export async function runPorting(input: RunPortingInput): Promise<PortingResult> {
  assertRunIdValid(input.runId)
  const first = resolvePorting(input)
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
  const lock = acquireLaunchLock(
    first.cacheDir,
    first.plan.itemId,
    first.plan.runId,
    first.plan.agentId,
  )
  try {
    // Re-resolve under the lock: re-verifies the holder and refreshes base/source.
    const { plan, registryDir, cacheDir, sourceContents } = resolvePorting({
      ...input,
      runId: first.plan.runId,
    })
    const eventLog = eventLogOf(input, registryDir)
    const effectiveQueue =
      plan.validationOnly === true
        ? loadQueueRecordForActor(registryDir, { validationOnly: true })
        : loadQueueRecord(registryDir)
    const entry = effectiveQueue.entries.find((candidate) => candidate.itemId === plan.itemId)
    if (entry === undefined) throw new Error(`queue entry vanished for ${plan.itemId}`)

    mkdirSync(join(cacheDir, 'port-worktrees'), { recursive: true })
    const added = git(plan.targetPath, [
      'worktree',
      'add',
      '-b',
      plan.branch,
      plan.worktreePath,
      plan.baseCommit,
    ])
    if (!added.ok) {
      removeEmptyDir(plan.worktreePath)
      removeEmptyDir(join(cacheDir, 'port-worktrees'))
      throw new AtlasError({
        code: ATLAS_CODES.gitFailed,
        message: `Could not create the porting worktree at ${plan.worktreePath}`,
        why: added.stderr === '' ? 'git worktree add failed' : added.stderr,
        fix: 'Check the target repository state, then retry',
        preserved: 'the assignment is unchanged and no agent ran',
      })
    }
    mkdirSync(plan.runFolder, { recursive: true })

    const bundleContent = buildPortingBundle(plan, entry.jobSheet, sourceContents)
    const bundle: RunnerBundle = { content: bundleContent, fileName: plan.bundleFileName }
    writeFileSync(join(plan.runFolder, bundle.fileName), bundleContent, 'utf8')
    const transcriptPath = join(plan.runFolder, 'transcript.jsonl')
    writeFileSync(transcriptPath, '', 'utf8')

    const startedAt = (input.now ?? (() => new Date()))().toISOString()
    eventLog.append({
      kind: 'porting.started',
      subjectId: plan.itemId,
      actor: plan.agentId,
      ...(plan.validationOnly === true
        ? { validationOnly: true, workspaceClassification: 'validation' as const }
        : {}),
      time: startedAt,
      after: {
        runId: plan.runId,
        runner: plan.runnerName,
        ...(plan.model === null ? {} : { model: plan.model }),
        worktreePath: plan.worktreePath,
        branch: plan.branch,
        baseCommit: plan.baseCommit,
        ...(plan.sourceCommit === null ? {} : { sourceCommit: plan.sourceCommit }),
        jobSheetRevision: plan.jobSheetRevision,
      },
    })

    const jobs = new JobStore(join(cacheDir, DB_FILE))
    try {
      const job = jobs.create({
        name: `Porting run ${plan.itemId}`,
        type: 'porting',
        startedBy: 'cli',
        runner: plan.runnerName,
        model: plan.model,
        ...(plan.validationOnly === true ? { validationOnly: true } : {}),
      })
      jobs.update(job.id, {
        state: 'running',
        startedAt,
        phase: 'Porting in worktree',
        total: 1,
      })

      let outcome: PortingOutcome = 'failed'
      let failure: { code: string; message: string } | undefined
      let result: PortingResult | undefined
      // Token usage accumulated from runner events as they stream, so a
      // failed or cancelled run still records what it spent (ticket #163).
      let runnerTokens: TokenUsage | undefined
      // Named runner warnings recorded mid-stream (ticket #178): they ride
      // the outcome and the finished event, never the outcome verdict.
      const runnerWarnings: string[] = []
      let finalized = false
      const finalize = (): void => {
        if (finalized) return
        finalized = true
        const endedAt = (input.now ?? (() => new Date()))().toISOString()
        // The recorded spend (ticket #163): the full usage rides the event
        // tokens field as on run.finished, and its total rides the payload
        // beside runner and model. Cost observability only.
        const finishedTokens = recordedTokenUsage(result?.tokens ?? runnerTokens)
        const finishedTokenTotal = effectiveTokenTotal(finishedTokens)
        try {
          eventLog.append({
            kind: 'porting.finished',
            subjectId: plan.itemId,
            actor: plan.agentId,
            ...(plan.validationOnly === true
              ? { validationOnly: true, workspaceClassification: 'validation' as const }
              : {}),
            time: endedAt,
            ...(finishedTokens === undefined ? {} : { tokens: finishedTokens }),
            after: {
              runId: plan.runId,
              runner: plan.runnerName,
              ...(plan.model === null ? {} : { model: plan.model }),
              worktreePath: plan.worktreePath,
              branch: plan.branch,
              baseCommit: plan.baseCommit,
              ...(plan.sourceCommit === null ? {} : { sourceCommit: plan.sourceCommit }),
              ...(result?.agentCommitted === true && result.headCommit !== undefined
                ? { headCommit: result.headCommit, commit: result.headCommit }
                : {}),
              outcome,
              agentCommitted: result?.agentCommitted ?? false,
              changedFiles: result?.changedFiles ?? [],
              ...(runnerWarnings.length === 0 ? {} : { warnings: [...runnerWarnings] }),
              ...(finishedTokenTotal === undefined ? {} : { tokens: finishedTokenTotal }),
              transcriptPath,
              ...(result?.skippedRelease === true ? { skippedRelease: true } : {}),
              ...(failure === undefined
                ? {}
                : {
                    error: failure.code,
                    failureCode: failure.code,
                    failureMessage: failure.message,
                  }),
            },
          })
        } catch {
          // The job landing below must still happen.
        }
        const preserved = `worktree kept at ${plan.worktreePath} for inspection`
        try {
          jobs.update(job.id, {
            state:
              outcome === 'succeeded'
                ? 'succeeded'
                : outcome === 'cancelled'
                  ? 'cancelled'
                  : 'failed',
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
                          : 'the porting run ended in failure',
                    preserved,
                  },
            preserved: outcome === 'succeeded' ? null : preserved,
          })
        } catch {
          // Nothing else can land the record; the finished event above stands.
        }
      }

      try {
        const sourceBefore = captureSourceState(plan.sourcePath)
        const artifactPath = join(plan.worktreePath, bundle.fileName)
        const existedBefore = existsSync(artifactPath)
        const transportWrote =
          !existedBefore && Buffer.byteLength(bundleContent, 'utf8') > BUNDLE_STDIN_LIMIT_BYTES
        const events: RunnerEvent[] = []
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
            // Token accounting follows the swarm run (swarm/run.ts): usage
            // events accumulate per step, a result carrying tokens replaces
            // the accumulation with that run total (ticket #163).
            if (event.type === 'usage') {
              runnerTokens =
                runnerTokens === undefined
                  ? event.tokens
                  : addTokenUsage(runnerTokens, event.tokens)
            } else if (event.type === 'result') {
              sawResult = true
              if (event.tokens !== undefined) runnerTokens = event.tokens
            }
            if (event.type === 'error') {
              failure ??= { code: event.code ?? ATLAS_CODES.runnerFailed, message: event.message }
            } else if (event.type === 'warning') {
              appendBoundedRunnerWarning(runnerWarnings, event)
            }
          }
        } catch (error) {
          failure ??= {
            code: error instanceof AtlasError ? error.code : ATLAS_CODES.runFailed,
            message: error instanceof Error ? error.message : String(error),
          }
        }
        writeFileSync(
          transcriptPath,
          `${events.map((event) => JSON.stringify(event)).join('\n')}${events.length === 0 ? '' : '\n'}`,
          'utf8',
        )

        // Bundle artifact (review C3): committed into HEAD by the agent is a
        // coded failure; a merely transported file is Atlas-owned cleanup.
        const headTree = gitLines(plan.worktreePath, [
          'ls-tree',
          '--name-only',
          'HEAD',
          '--',
          bundle.fileName,
        ])
        const bundleCommitted = !existedBefore && headTree.includes(bundle.fileName)
        if (transportWrote && !bundleCommitted) rmSync(artifactPath, { force: true })

        const cancelled = input.signal?.aborted === true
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
        if (bundleCommitted && outcome === 'succeeded') {
          outcome = 'failed'
          failure = {
            code: ATLAS_CODES.portingBundleCommitted,
            message: `The agent committed the bundle transport artifact ${bundle.fileName} into the worktree HEAD`,
          }
        }

        // Live source integrity (review C5): detected, recorded, never repaired here.
        const sourceAfter = captureSourceState(plan.sourcePath)
        const delta = sourceDelta(sourceBefore, sourceAfter)
        const sourceModified = delta.length > 0
        if (sourceModified && outcome === 'succeeded') {
          outcome = 'failed'
          failure = {
            code: ATLAS_CODES.portingSourceModified,
            message: `The live source checkout changed during the porting run: ${delta.join('; ')}`,
          }
        }

        const headAfter = git(plan.worktreePath, ['rev-parse', 'HEAD'])
        const headCommit = headAfter.ok ? headAfter.stdout : plan.baseCommit
        const agentCommitted = headCommit !== plan.baseCommit
        const statusResult = git(
          plan.worktreePath,
          ['status', '--porcelain', '-z', '--untracked-files=all'],
          false,
        )
        const statusEntries = statusResult.ok ? parsePorcelainZ(statusResult.stdout) : []
        const diffResult = git(
          plan.worktreePath,
          ['diff', '--name-only', '-z', plan.baseCommit],
          false,
        )
        const diffNames = diffResult.ok ? parseNulPaths(diffResult.stdout) : []
        const changedFiles = [
          ...new Set([...statusEntries.map((entry) => entry.path), ...diffNames]),
        ].sort()
        const trackedStat = git(plan.worktreePath, [
          '-c',
          'core.quotePath=false',
          'diff',
          '--stat',
          plan.baseCommit,
        ]).stdout
        const untracked = statusEntries
          .filter((entry) => entry.code === '??')
          .map((entry) => entry.path)
        const diffStat = [
          trackedStat,
          ...untracked.map((path) => `${path} (untracked, not committed)`),
        ]
          .filter((line) => line !== '')
          .join('\n')
          .slice(0, DIFF_STAT_LIMIT)
        // Tree binding (ticket #158): hash the captured tree now so proving
        // can refuse if the worktree changed between port and prove. A
        // hash failure omits the field (legacy-shape outcome) instead of
        // failing an otherwise truthful capture.
        let treeHash: string | undefined
        try {
          treeHash = computeTreeHash(plan.worktreePath, plan.baseCommit)
        } catch {
          treeHash = undefined
        }

        // Holder-scoped release (review C8): only the original holder's
        // assignment is released; a reassignment mid-run is left alone.
        let skippedRelease = false
        if (outcome !== 'succeeded') {
          try {
            const currentQueue =
              plan.validationOnly === true
                ? loadQueueRecordForActor(registryDir, { validationOnly: true })
                : loadQueueRecord(registryDir)
            const current = currentQueue.entries.find(
              (candidate) => candidate.itemId === plan.itemId,
            )
            if (current?.assignment?.agentId === plan.agentId) {
              releaseQueuedItem({
                registryDir,
                itemId: plan.itemId,
                by: plan.agentId,
                ...(plan.validationOnly === true ? { identity: plan.agentId } : {}),
                eventLog,
                ...(input.now === undefined ? {} : { now: input.now }),
              })
            } else {
              skippedRelease = true
            }
          } catch {
            skippedRelease = true
          }
        }

        const recordedTokens = recordedTokenUsage(runnerTokens)
        result = {
          runId: plan.runId,
          itemId: plan.itemId,
          agentId: plan.agentId,
          runnerName: plan.runnerName,
          model: plan.model,
          outcome,
          worktreePath: plan.worktreePath,
          branch: plan.branch,
          baseCommit: plan.baseCommit,
          sourceCommit: plan.sourceCommit,
          ...(agentCommitted ? { headCommit } : {}),
          ...(treeHash === undefined ? {} : { treeHash }),
          agentCommitted,
          changedFiles,
          diffStat,
          targetDirty: plan.targetDirty,
          targetStatus: plan.targetStatus,
          sourceFiles: plan.sourceFiles,
          transcriptPath,
          runFolder: plan.runFolder,
          ...(skippedRelease ? { skippedRelease: true } : {}),
          ...(sourceModified ? { sourceDelta: delta } : {}),
          ...(bundleCommitted ? { bundleCommitted: true } : {}),
          ...(recordedTokens === undefined ? {} : { tokens: recordedTokens }),
          ...(runnerWarnings.length === 0 ? {} : { warnings: [...runnerWarnings] }),
          ...(plan.validationOnly === true ? { validationOnly: true } : {}),
          ...(outcome === 'succeeded' || failure === undefined ? {} : { error: failure }),
        }
      } catch (error) {
        outcome = input.signal?.aborted === true ? 'cancelled' : 'failed'
        failure ??= {
          code: error instanceof AtlasError ? error.code : ATLAS_CODES.runFailed,
          message: error instanceof Error ? error.message : String(error),
        }
        const recordedTokensOnFailure = recordedTokenUsage(runnerTokens)
        result ??= {
          runId: plan.runId,
          itemId: plan.itemId,
          agentId: plan.agentId,
          runnerName: plan.runnerName,
          model: plan.model,
          outcome,
          worktreePath: plan.worktreePath,
          branch: plan.branch,
          baseCommit: plan.baseCommit,
          sourceCommit: plan.sourceCommit,
          agentCommitted: false,
          changedFiles: [],
          diffStat: '',
          targetDirty: plan.targetDirty,
          targetStatus: plan.targetStatus,
          sourceFiles: plan.sourceFiles,
          transcriptPath,
          runFolder: plan.runFolder,
          // Spend already streamed before the failure still counts (ticket #163).
          ...(recordedTokensOnFailure === undefined ? {} : { tokens: recordedTokensOnFailure }),
          ...(runnerWarnings.length === 0 ? {} : { warnings: [...runnerWarnings] }),
          ...(plan.validationOnly === true ? { validationOnly: true } : {}),
          ...(failure === undefined ? {} : { error: failure }),
        }
      } finally {
        finalize()
      }
      if (result === undefined) throw new Error('porting run produced no result')
      writeFileSync(
        join(plan.runFolder, 'outcome.json'),
        `${JSON.stringify(result, null, 2)}\n`,
        'utf8',
      )
      return result
    } finally {
      jobs.close()
    }
  } finally {
    releaseLaunchLock(lock)
  }
}
