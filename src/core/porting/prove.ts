import { spawnSync } from 'node:child_process'
import { createHash, hash as hashBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import type {
  AuthoritativeValidation,
  EffectiveValidationConfig,
  FileHash,
  GeneratedArtifactRecord,
  Leanness,
  NormalizedLeanness,
  PortItem,
  ProofRecord,
  ValidationCommandResult,
} from '../../shared/contracts.ts'
import { asJson } from '../../shared/json.ts'
import type { BehaviourCheckKind } from '../../shared/vocab.ts'
import { deriveBoardState } from '../board/derive.ts'
import {
  absorptionOptionsForRegistry,
  registryProofAssessment,
} from '../board/registry-blockers.ts'
import { recordAgentReturn } from '../board/store.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { type EventLog, EventLog as EventLogCtor, tokenUsageSchema } from '../events/log.ts'
import { ExecutableNotFoundError, resolveExecutable, runCommand } from '../exec/exec.ts'
import {
  type Authorization,
  assertNotVerifierIdentity,
  authorizeAction,
  eventIdentityFields,
  loadIdentityStore,
  type ResolvedIdentity,
} from '../identity/store.ts'
import { JobStore } from '../jobs/store.ts'
import { isPathInsideOrEqual } from '../queue/job-sheet.ts'
import { loadQueueRecord, loadQueueRecordForActor } from '../queue/store.ts'
import { loadPortItems, requirePortItem } from '../registry/items.ts'
import {
  type AuthoritativeImplementationConfig,
  DB_FILE,
  loadWorkspace,
  samePath,
  type Workspace,
} from '../workspace/config.ts'
import { parseNulPaths } from './git-status.ts'
import {
  analyzeAuthoredLeanness,
  classifyLeannessPath,
  countLeannessLines,
  detectDuplicateImplementations,
  emptyDiffMeasure,
  emptyFileMeasure,
  type LeannessCategory,
} from './leanness.ts'
import { newPortingRunId } from './run-port.ts'
import {
  assertTimeoutBound,
  assertWorktreeContained,
  authoritativeSourceManifestFromHashes,
  buildEffectiveValidationConfig,
  DEFAULT_COMMAND_TIMEOUT_MS,
  findUndeclaredRuntimeDuplicates,
  generatedArtifactRecordsAtState,
  isTestPath,
  listWorktreeFiles,
  MAX_FILE_BYTES,
  validationConfigDigest,
  verifyGeneratedArtifacts,
  worktreeFileHashesAsync,
} from './validation-contract.ts'

export { isTestPath }

/**
 * Machine-generated proof return (ticket #150, hardened by review): after
 * a successful porting run, run the target project's declared test
 * command (an argv array, no shell) inside the isolated porting worktree,
 * capture its output under cache/runs/<proveRunId>/, and build the proof
 * from that capture alone through the board return. No orchestrator-typed
 * evidence, and no missing evidence ever reads as a pass.
 *
 * Outcome trust boundary: a porting outcome.json is untrusted input until
 * validated. It must zod-parse against the writer shape in run-port.ts,
 * its runId must equal its folder name, selection is by folder name (newest
 * folder first), its worktreePath must resolve exactly to
 * cacheDir/port-worktrees/<itemId>-<runId> (never the assignment target,
 * never inside the assignment source), its baseCommit must verify and be
 * an ancestor-or-equal of HEAD, a committed outcome must record headCommit
 * equal to current HEAD, an uncommitted outcome must sit at HEAD ==
 * baseCommit, and a recorded branch must match the worktree branch. Any
 * malformed or mismatched outcome refuses coded writing nothing.
 *
 * Passed semantics, exact: a check passes only when exitCode === 0 AND a
 * positive executed-test count parsed from the output AND the skipped
 * count is known to be exactly 0 AND the port diff is not empty.
 * tests:unknown, skipped:unknown, skipped > 0, a pytest deselected or
 * xfailed count, or a zero diff records FAILED checks naming the reason,
 * outcome failed (a truthful failed proof, never a refusal). Parsers are
 * anchored to runner summary lines only (see parseTestOutput): node:test
 * `# pass`/`# fail`/`# skipped`/`# todo` lines (todo counts as skipped),
 * the node:test spec reporter summary lines (the complete `ℹ tests` /
 * `ℹ pass` / `ℹ fail` / `ℹ skipped` set, cross-checked against the tests
 * total; a partial set parses as unknown, never manufactured; in the
 * node:test branches a duplicated summary name or any count that is not a
 * safe integer also parses as unknown, ticket #173),
 * the Vitest `Tests` line and the Jest `Tests:` line (executed = passed
 * + failed, never the total; skipped and todo segments count skipped),
 * TAP ok/not ok lines with `# SKIP` directives accounted (absence of a
 * skip directive means zero skipped: every TAP test line is accounted),
 * the pytest `===` summary line (deselected and xfailed block a clean
 * pass), and go test package lines plus `--- PASS`/`--- FAIL`/`--- SKIP`
 * test lines. Known go limitation: non-verbose go test does not print
 * skipped tests, so a package `ok` line with no `--- SKIP` line parses
 * skipped as 0 by the reviewer rule for clean go runs, which cannot
 * prove no test was skipped. TAP plans and Jest totals are never executed.
 *
 * Tree binding (ticket #158): run-port records treeHash, a sha256 over
 * the binary tracked diff against the base plus untracked file contents
 * in sorted path order (see computeTreeHash), at capture time. Proving
 * recomputes it at the start and a mismatch against a recorded hash
 * refuses coded ATLAS_PROVING_TREE_CHANGED writing nothing, so proof
 * cannot bind to a tree other than the one porting captured. Legacy
 * outcomes without treeHash proceed, and the computed hash is recorded
 * in the evidence with a legacy note: the binding is then unverified,
 * a stated limitation until those outcomes are re-ported.
 *
 * Suite-level mapping, disclosed rather than fabricated: one test-suite
 * run covers every criterion in the item's current criteria entries (the
 * job sheet behaviours). The declared test command is a suite, not a
 * per-criterion probe, so each criterion check carries the same suite
 * evidence and passes only under the passed semantics above. This service
 * never invents per-test names or mappings the target did not report.
 *
 * Tiers and exceptions are preserved from the item's existing proof (the
 * accepted mapping wrote them); they are never invented here. When no
 * proof exists yet, tiers=[] and exceptions=[], so board derivation blocks
 * honestly until mapping acceptance fills them. No breachApprover is ever
 * set: breach judgement stays with the owner gate.
 *
 * Leanness is computed BEFORE the test run (the tree snapshot at the
 * proven HEAD) and the tree is verified unchanged after the run (same
 * HEAD and same porcelain status); a test run that mutates the tree
 * refuses coded (ATLAS_PROVING_TREE_CHANGED) with no proof. Any leanness
 * git failure or bound hit refuses coded ATLAS_PROVING_LEANNESS_UNAVAILABLE
 * naming the bound: an empty helper list means analysed-and-none, never
 * not-analysed, and 0/0 records FAILED checks (zero diff), never a clean
 * pass. Helper reference counting runs `git grep` over tracked files, so
 * repository size alone never refuses proving; the only bounds are byte
 * caps on untracked content read and on grep output, each refusing coded
 * naming the bound. A test run stopped
 * by timeout, output cap, or abort (the signal kills the process tree in
 * the exec helper) writes a stopped-note log, a job record, and a
 * proofGenerated event, then refuses coded without a proof. A spawn
 * failure other than a missing binary refuses as unavailable
 * (ATLAS_PROVING_TEST_UNAVAILABLE), distinct from a stopped run.
 */

export interface ProvePortedItemInput {
  workspace?: Workspace | undefined
  registryDir?: string | undefined
  cacheDir?: string | undefined
  itemId: string
  /** The caller identity; must equal the assignment holder. Defaults to the holder. */
  agentId?: string | undefined
  /** Optional acting identity hint used to select a validation overlay assignment. */
  identity?: string | ResolvedIdentity | undefined
  /**
   * Optional test command override. When omitted, the authoritative
   * contract's tests.command is used, then legacy porting.testCommand.
   */
  testCommand?: readonly string[] | undefined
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
  branch: string
  baseCommit: string
  headCommit: string
  portingRunId: string
  testCommand: string[]
  checkKind: BehaviourCheckKind
  criteriaCount: number
  criteriaRevision: number
  validationConfigDigest: string
  validationConfig: EffectiveValidationConfig
  /** True when validation-classified workspace simulation runs this proof. */
  validationOnly?: boolean
}

/** Legacy leanness fields plus the D41 normalized measurement when computed. */
export type ComputedLeanness = Omit<Leanness, 'breachApprover'>

export interface ProvingResult {
  proveRunId: string
  itemId: string
  holderAgentId: string
  portingRunId: string
  worktreePath: string
  branch: string
  baseCommit: string
  headCommit: string
  testCommand: string[]
  checkKind: BehaviourCheckKind
  /** Distinct run outcome: passed only on exit 0 + executed > 0 + skipped known 0; otherwise failed. */
  outcome: 'passed' | 'failed'
  /** Why the checks failed (empty when passed): exit code, no executed tests, skipped unknown or positive. */
  failReasons: string[]
  /** Parsed skipped count, or null when no anchored summary named one (recorded as skipped:unknown). */
  skipped: number | null
  /** False when no anchored summary parsed a positive executed count. */
  testsExecuted: boolean
  testsExecutedCount: number | null
  exitCode: number
  evidenceDigest: string
  evidence: string
  logPath: string
  /** Log path relative to the workspace root (e.g. .atlas/runs/<id>/test-output.log). */
  logRelativePath: string
  checksCount: number
  passedChecks: number
  /** Worktree tree hash recomputed at proving start (see computeTreeHash); recorded in evidence. */
  treeHash: string
  validationConfigDigest: string
  validationResults: ValidationCommandResult[]
  generatedArtifacts: GeneratedArtifactRecord[]
  /** True when validation-classified workspace simulation runs this proof. */
  validationOnly?: boolean
  /** The authoritative implementation validation binding stored on the proof record. */
  authoritativeValidation: AuthoritativeValidation
  leanness: ComputedLeanness
  /** The item as saved by the board return, for the derived column lookup. */
  item: PortItem
  card: ReturnType<typeof deriveBoardState>
}

const RUN_ID_PATTERN = /^[A-Za-z0-9._-]+$/
/**
 * Helper-analysis byte bounds (ticket #158): untracked production content
 * read directly, and `git grep` output bytes for one helper name. Over
 * either cap proving refuses coded naming the bound. There is no file
 * count bound: tracked reference counting is `git grep` over tracked
 * files, so larger repositories prove without enumerating files here.
 */
const HELPER_MAX_BYTES = 8 * 1024 * 1024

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

/**
 * Run git and return raw stdout bytes. A spawn failure is a coded
 * ATLAS_PROVING_TREE_CHANGED refusal (the tree cannot be bound), and a
 * non-zero exit is the same refusal naming the git stderr.
 */
function gitBuffer(cwd: string, args: readonly string[]): Buffer {
  const result = spawnSync('git', args, { cwd })
  if (result.error !== undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.provingTreeChanged,
      message: `The worktree tree hash could not be computed in ${cwd}`,
      why: result.error.message,
      fix: 'Check the porting worktree git state, then retry',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }
  if (result.status !== 0) {
    const stderr = (result.stderr ?? Buffer.alloc(0)).toString('utf8').trim()
    throw new AtlasError({
      code: ATLAS_CODES.provingTreeChanged,
      message: `The worktree tree hash could not be computed in ${cwd}`,
      why: `git ${args[0] ?? ''} exited ${result.status}${stderr === '' ? '' : `: ${stderr}`}`,
      fix: 'Check the porting worktree git state, then retry',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }
  return result.stdout ?? Buffer.alloc(0)
}

/**
 * Deterministic worktree tree hash (ticket #158), sha256 over exactly:
 * (1) the raw bytes of `git diff --no-ext-diff --no-textconv --binary
 * <baseCommit>` in the worktree, which covers committed and uncommitted
 * tracked changes against the base with binary patches verbatim, then
 * (2) for each untracked file listed by `git ls-files --others
 * --exclude-standard -z` in the sorted order git returns: the path bytes,
 * one NUL byte, the file content bytes, one NUL byte. Ignored files are
 * excluded by --exclude-standard. The same unchanged tree hashes equally
 * across the port-time capture in run-port and the proving recomputation;
 * any content, mode, or untracked-file change changes the hash.
 */
export function computeTreeHash(
  worktreePath: string,
  baseCommit: string,
  untrackedHashes?: Map<string, string>,
): string {
  const hash = createHash('sha256')
  hash.update(
    gitBuffer(worktreePath, ['diff', '--no-ext-diff', '--no-textconv', '--binary', baseCommit]),
  )
  const untrackedRaw = gitBuffer(worktreePath, [
    'ls-files',
    '--others',
    '--exclude-standard',
    '-z',
  ]).toString('utf8')
  const untracked = untrackedRaw
    .split('\0')
    .filter((path) => path !== '')
    .sort()
  for (const path of untracked) {
    const real = assertWorktreeContained(worktreePath, path)
    const info = statSync(real)
    if (info.size > MAX_FILE_BYTES) {
      throw new AtlasError({
        code: ATLAS_CODES.provingValidationUnavailable,
        message: `Untracked file ${path} exceeds the ${MAX_FILE_BYTES} byte hashing bound`,
        why: `the file is ${info.size} bytes; proving hashes untracked worktree content within a bounded memory budget`,
        fix: 'Move large untracked assets out of the worktree, then retry',
        preserved: 'nothing was changed: no proof was recorded and no test ran',
      })
    }
    let content: Buffer
    try {
      content = readFileSync(real)
    } catch (error) {
      throw new AtlasError({
        code: ATLAS_CODES.provingTreeChanged,
        message: `The worktree tree hash could not be computed in ${worktreePath}`,
        why: `untracked file ${path} could not be read: ${error instanceof Error ? error.message : String(error)}`,
        fix: 'Check the porting worktree, then retry',
        preserved: 'nothing was changed: no proof was recorded and no test ran',
      })
    }
    hash.update(path, 'utf8')
    hash.update(Buffer.from([0]))
    hash.update(content)
    hash.update(Buffer.from([0]))
    untrackedHashes?.set(path, hashBytes('sha256', content, 'hex'))
  }
  return hash.digest('hex')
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
      fix: 'Set porting.authoritativeImplementation.tests.command (or legacy porting.testCommand) in atlas.config.json, or pass the test command argv, then retry',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }
  return command
}

const MISSING_CONTRACT_PRESERVED = 'nothing was changed: no proof was recorded and no test ran'

function authoritativeContractOf(workspace: Workspace): AuthoritativeImplementationConfig {
  const contract = workspace.config.porting?.authoritativeImplementation
  if (contract === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.provingValidationConfigMissing,
      message: 'Proving needs an explicit authoritative implementation validation contract',
      why: 'porting.authoritativeImplementation is absent from atlas.config.json, so the engine cannot know the authoritative sources, validation commands, generated artifacts or test execution settings',
      fix: 'Add porting.authoritativeImplementation to atlas.config.json with sources.include, validationCommands, generatedArtifacts and tests.command (see docs/reference.md), then retry',
      preserved: MISSING_CONTRACT_PRESERVED,
    })
  }
  return contract
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '-') || 'item'
}

/**
 * The porting outcome shape exactly as runPorting writes it
 * (src/core/porting/run-port.ts PortingResult). An outcome.json that does
 * not parse against this shape is forged or corrupt, never evidence.
 */
export const portingOutcomeSchema = z.object({
  runId: z.string().min(1),
  itemId: z.string().min(1),
  agentId: z.string().min(1),
  runnerName: z.string().min(1),
  model: z.string().nullable(),
  outcome: z.enum(['succeeded', 'failed', 'cancelled', 'timeout']),
  worktreePath: z.string().min(1),
  branch: z.string().min(1),
  baseCommit: z.string().min(1),
  sourceCommit: z.string().nullable(),
  headCommit: z.string().min(1).optional(),
  treeHash: z.string().min(1).optional(),
  agentCommitted: z.boolean(),
  changedFiles: z.array(z.string()),
  diffStat: z.string(),
  targetDirty: z.boolean(),
  targetStatus: z.array(z.string()),
  sourceFiles: z.array(z.string()),
  transcriptPath: z.string().min(1),
  runFolder: z.string().min(1),
  skippedRelease: z.boolean().optional(),
  sourceDelta: z.array(z.string()).optional(),
  bundleCommitted: z.boolean().optional(),
  // Runner-reported spend (ticket #163), cost observability only; older
  // outcome files without it stay valid.
  tokens: tokenUsageSchema.optional(),
  // Named runner warnings tolerated mid-run (ticket #178); older outcomes
  // without them stay valid, and they never steer prove/promote decisions.
  warnings: z.array(z.string()).optional(),
  // Validation-only simulation marker written by validation port/rework runs.
  validationOnly: z.boolean().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
})
export type PortingOutcomeRecord = z.infer<typeof portingOutcomeSchema>

function outcomeInvalid(path: string, why: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.provingOutcomeInvalid,
    message: `The porting outcome at ${path} is invalid and cannot be trusted as proof input`,
    why,
    fix: 'Re-run the porting execution for this item so a fresh outcome is recorded, then retry',
    preserved: 'nothing was changed: no proof was recorded and no test ran',
  })
}

export interface OutcomeCandidate {
  folder: string
  record: PortingOutcomeRecord
}

/**
 * Scan cache/runs for outcome.json files, newest folder first. Selection
 * is by folder run id, never by a field inside the JSON. A malformed
 * outcome anywhere refuses coded: run history that cannot be read cannot
 * be trusted to steer a test run into a worktree.
 */
export function scanPortingOutcomes(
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

function worktreeMismatch(message: string, why: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.provingWorktreeMismatch,
    message,
    why,
    fix: 'Re-run the porting execution for this item, then retry',
    preserved: 'nothing was changed: no proof was recorded and no test ran',
  })
}

interface Resolved {
  plan: ProvingPlan
  authorization: Authorization
  registryDir: string
  cacheDir: string
  workspaceRoot: string
  workspace: Workspace
  contract: AuthoritativeImplementationConfig
  validationConfig: EffectiveValidationConfig
  configDigest: string
  item: PortItem
  outcome: PortingOutcomeRecord
}

/**
 * Resolve a proving plan: holder check, validated latest successful
 * porting outcome (by folder), worktree path and HEAD/branch drift rules.
 * Reads only: no run folder, no event, no job, no queue or item write.
 */
export function planProving(input: ProvePortedItemInput): ProvingPlan {
  return resolveProving(input).plan
}

function proveHolderAuthorization(registryDir: string, holder: string, now?: Date): Authorization {
  const store = loadIdentityStore(registryDir)
  const entry = store.identities.find((identity) => identity.id === holder)
  if (entry === undefined) {
    return {
      identityId: holder,
      identityKind: 'agent',
      delegatedAuthority: null,
      evidenceRevision: null,
      validationOnly: store.workspaceClassification === 'validation',
      workspaceClassification: store.workspaceClassification,
      ...(store.classificationUpdatedAt === undefined
        ? {}
        : { classificationAt: store.classificationUpdatedAt }),
      ...(store.classificationEvidence === undefined
        ? {}
        : { classificationEvidence: store.classificationEvidence }),
    }
  }
  return authorizeAction({
    registryDir,
    identity: holder,
    action: 'board.return',
    by: holder,
    store,
    ...(now === undefined ? {} : { now }),
  })
}

function resolveProving(input: ProvePortedItemInput): Resolved {
  assertRunIdValid(input.runId)
  assertTimeoutBound(input.timeoutMs, '--timeout')
  const registryDir = registryDirOf(input)
  const workspaceRoot = input.workspace?.root ?? dirname(registryDir)
  const workspace = input.workspace ?? loadWorkspace(workspaceRoot)
  const contract = authoritativeContractOf(workspace)
  const checkKind: BehaviourCheckKind =
    input.checkKind ?? workspace.config.porting?.checkKind ?? 'unit'
  const requestedTestCommand =
    input.testCommand !== undefined
      ? input.testCommand
      : (contract.tests?.command ?? workspace.config.porting?.testCommand ?? [])
  const testCommand = assertTestCommand(requestedTestCommand)
  const testTimeoutMs = input.timeoutMs ?? contract.tests?.timeoutMs
  const validationConfig = buildEffectiveValidationConfig(contract, {
    testCommand,
    checkKind,
    ...(testTimeoutMs === undefined ? {} : { timeoutMs: testTimeoutMs }),
  })
  const configDigest = validationConfigDigest(validationConfig)
  const cacheDir = cacheDirOf(input, registryDir)
  const item = requirePortItem(registryDir, input.itemId)

  const store = loadIdentityStore(registryDir)
  const actingIdentityId = typeof input.identity === 'string' ? input.identity : input.identity?.id
  const actingIdentity =
    actingIdentityId === undefined
      ? undefined
      : store.identities.find((identity) => identity.id === actingIdentityId)
  if (actingIdentity?.kind === 'verifier') {
    throw new AtlasError({
      code: ATLAS_CODES.verifierCannotImplement,
      message: `Verifier identity ${actingIdentity.id} cannot run implementation proving`,
      why: 'proving produces implementation-authored evidence and belongs to the porting agent, separate from the verifier role',
      fix: 'Act with the assignment holder agent identity for machine proof, and reserve verifier identities for acceptance suites and verification',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }
  const agentId = input.agentId?.trim() === '' ? undefined : input.agentId
  const agentIdentity =
    agentId === undefined ? undefined : store.identities.find((identity) => identity.id === agentId)
  const validationActor =
    actingIdentity?.kind === 'validation' ||
    (actingIdentity === undefined && agentIdentity?.kind === 'validation')
  const validationWorkspace = store.workspaceClassification === 'validation'
  const validationAgentHolder =
    validationWorkspace && (actingIdentity?.kind === 'agent' || agentIdentity?.kind === 'agent')
  const baseEntry = loadQueueRecord(registryDir).entries.find(
    (candidate) => candidate.itemId === input.itemId,
  )
  let entry =
    validationActor || validationAgentHolder
      ? loadQueueRecordForActor(registryDir, { validationOnly: true }).entries.find(
          (candidate) => candidate.itemId === input.itemId,
        )
      : baseEntry
  if (
    (entry === undefined || entry.state !== 'assigned' || entry.assignment === undefined) &&
    actingIdentityId === undefined &&
    agentId === undefined &&
    store.workspaceClassification === 'validation'
  ) {
    const overlayEntry = loadQueueRecordForActor(registryDir, {
      validationOnly: true,
    }).entries.find((candidate) => candidate.itemId === input.itemId)
    if (
      overlayEntry?.state === 'assigned' &&
      overlayEntry.assignment !== undefined &&
      overlayEntry.validationOnly === true
    ) {
      const overlayHolder = overlayEntry.assignment.agentId
      const overlayIdentity = store.identities.find((identity) => identity.id === overlayHolder)
      if (overlayIdentity?.kind !== 'validation') {
        throw new AtlasError({
          code: ATLAS_CODES.provingValidationHolderRequired,
          message: `Validation overlay assignment for item ${input.itemId} is held by ${overlayHolder}, which is not a configured validation identity`,
          why: 'an uncredentialed prove in a validation workspace may select only an overlay assignment held by a configured validation identity; proving for an unconfigured or non-validation holder would return non-validation authorization and fail after the test run',
          fix: 'Assign the item to a configured validation identity in the validation workspace, then prove as that identity with its credential',
          preserved: 'nothing was changed: no proof was recorded and no test ran',
        })
      }
      entry = overlayEntry
    }
  }
  if (entry === undefined || entry.state !== 'assigned' || entry.assignment === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.queueNotAssigned,
      message: `Item ${input.itemId} is not assigned to any agent`,
      why: 'only the agent holding the job sheet can return machine-generated proof for it',
      fix: 'Assign the item first, then retry as its holder',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }
  const assignment = entry.assignment
  const holder = assignment.agentId
  assertNotVerifierIdentity({
    registryDir,
    identityId: holder,
    subject: `prove item ${input.itemId}`,
  })
  if (agentId !== undefined && agentId !== holder) {
    throw new AtlasError({
      code: ATLAS_CODES.portingNotHolder,
      message: `Agent ${agentId} does not hold item ${input.itemId}`,
      why: `the job sheet is assigned to ${holder}, and only the holder may return its proof`,
      fix: `Retry as ${holder}, or release and reassign the item first`,
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }
  if (actingIdentity?.kind === 'validation' && holder !== actingIdentity.id) {
    throw new AtlasError({
      code: ATLAS_CODES.portingNotHolder,
      message: `Validation identity ${actingIdentity.id} does not hold item ${input.itemId}`,
      why: `the job sheet is assigned to ${holder}, and a validation simulation may prove only its own validation assignment`,
      fix: `Assign the item to ${actingIdentity.id} in the validation workspace, or act with the production holder`,
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }

  const authorization = proveHolderAuthorization(
    registryDir,
    holder,
    input.now === undefined ? undefined : input.now(),
  )
  const candidate = scanPortingOutcomes(cacheDir, input.itemId, {
    validationOnly: validationWorkspace,
  })
  if (candidate === null) {
    throw new AtlasError({
      code: ATLAS_CODES.provingNoPortingOutcome,
      message: `Item ${input.itemId} has no successful porting outcome to prove`,
      why: `no outcome.json under ${join(cacheDir, 'runs')} records a succeeded ${validationWorkspace ? 'validation-only' : 'production'} run for ${input.itemId}`,
      fix: 'Port the item first (atlas run port), then retry',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }
  const outcome = candidate.record
  const outcomePath = join(cacheDir, 'runs', candidate.folder, 'outcome.json')

  const targetPath = resolve(assignment.targetPath)
  const sourcePath = resolve(assignment.sourcePath)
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
  if (samePath(worktreePath, targetPath)) {
    throw outcomeInvalid(
      outcomePath,
      'recorded worktreePath is the assigned target main checkout itself, not an isolated porting worktree',
    )
  }
  if (isPathInsideOrEqual(worktreePath, sourcePath)) {
    throw outcomeInvalid(
      outcomePath,
      `recorded worktreePath ${worktreePath} sits inside the assignment source ${sourcePath}`,
    )
  }
  if (!existsSync(worktreePath)) {
    throw worktreeMismatch(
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
    throw worktreeMismatch(
      `The recorded worktree ${worktreePath} is not a git worktree of the assigned target ${targetPath}`,
      `worktree common dir ${worktreeCommon ?? '(none)'} does not match the target common dir ${targetCommon ?? '(none)'}, or the worktree root check failed`,
    )
  }

  const baseVerify = git(worktreePath, ['rev-parse', '--verify', `${outcome.baseCommit}^{commit}`])
  if (!baseVerify.ok) {
    throw outcomeInvalid(
      outcomePath,
      `recorded baseCommit ${outcome.baseCommit} does not verify as a commit in the worktree`,
    )
  }
  const head = git(worktreePath, ['rev-parse', 'HEAD'])
  if (!head.ok || head.stdout === '') {
    throw worktreeMismatch(
      `The porting worktree ${worktreePath} has no HEAD commit`,
      head.stderr === '' ? 'git rev-parse HEAD returned nothing' : head.stderr,
    )
  }
  const headCommit = head.stdout
  const ancestor = git(worktreePath, ['merge-base', '--is-ancestor', outcome.baseCommit, 'HEAD'])
  if (!ancestor.ok) {
    throw outcomeInvalid(
      outcomePath,
      `recorded baseCommit ${outcome.baseCommit} is not an ancestor-or-equal of HEAD ${headCommit}`,
    )
  }
  if (outcome.agentCommitted) {
    if (outcome.headCommit === undefined) {
      throw outcomeInvalid(
        outcomePath,
        'the outcome records a committed porting result but carries no headCommit to drift-check against',
      )
    }
    if (outcome.headCommit !== headCommit) {
      throw worktreeMismatch(
        `The worktree HEAD ${headCommit} no longer matches the committed porting outcome head ${outcome.headCommit}`,
        `porting run ${outcome.runId} committed its result, so a moved HEAD is a different tree than the one that outcome recorded`,
      )
    }
  } else if (headCommit !== outcome.baseCommit) {
    throw worktreeMismatch(
      `The worktree HEAD ${headCommit} moved past the base ${outcome.baseCommit} of an uncommitted porting outcome`,
      `porting run ${outcome.runId} recorded uncommitted work at the base commit, so a moved HEAD is not the tree that outcome recorded`,
    )
  }
  const branchNow = git(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (!branchNow.ok || branchNow.stdout !== outcome.branch) {
    throw worktreeMismatch(
      `The worktree branch ${branchNow.ok ? branchNow.stdout : '(unreadable)'} does not match the recorded porting branch ${outcome.branch}`,
      `porting run ${outcome.runId} recorded branch ${outcome.branch}, and proving must test that exact branch tip`,
    )
  }

  const now = input.now ?? (() => new Date())
  const plan: ProvingPlan = {
    proveRunId: input.runId ?? newPortingRunId(now()),
    itemId: input.itemId,
    holderAgentId: holder,
    worktreePath,
    targetPath,
    branch: outcome.branch,
    baseCommit: outcome.baseCommit,
    headCommit,
    portingRunId: outcome.runId,
    testCommand,
    checkKind,
    criteriaCount: item.criteria?.entries.length ?? 0,
    criteriaRevision: item.criteria?.revision ?? 0,
    validationConfigDigest: configDigest,
    validationConfig,
    ...(authorization.validationOnly ? { validationOnly: true } : {}),
  }
  return {
    plan,
    authorization,
    registryDir,
    cacheDir,
    workspaceRoot,
    workspace,
    contract,
    validationConfig,
    configDigest,
    item,
    outcome,
  }
}

/**
 * Test-path heuristic for leanness classification (see validation-contract.ts):
 * exported here for callers that used it before the contract module landed.
 */

/**
 * Added-declaration shapes recognised for single-use helper detection, in
 * diff-added lines (leading `+` already stripped by the caller for patch
 * lines; bare lines for untracked files): JS/TS `function name(` and
 * const/let/var arrow assignments and `class Name`, Python `def name(`,
 * Go `func name(` / `func (recv) Name(`. First capture group is the name.
 * Heuristic limits: multi-line signatures, function expressions assigned
 * without arrow form, and methods are not declared here; a helper
 * declared in a shape not listed is missed (its absence from the list is
 * not proof it is used well, only ease of detection is bounded).
 */
const DECLARATION_PATTERNS: RegExp[] = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*[(<]/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|<[^>]*>|[\w$]+)\s*(?::[^=]+)?=>/,
  /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)\b/,
  /^\s*def\s+([A-Za-z_][\w]*)\s*\(/,
  /^\s*func\s+(?:\([^)]*\)\s+)?([A-Za-z_][\w]*)\s*[(]/,
]

function declarationName(line: string): string | null {
  for (const pattern of DECLARATION_PATTERNS) {
    const match = pattern.exec(line)
    if (match?.[1] !== undefined) return match[1]
  }
  return null
}

function countLines(text: string): number {
  if (text === '') return 0
  const lines = text.split('\n')
  return text.endsWith('\n') ? lines.length - 1 : lines.length
}

function leannessUnavailable(why: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.provingLeannessUnavailable,
    message: 'Leanness for this item cannot be computed honestly',
    why,
    fix: 'Fix the worktree git state (or shrink it under the documented bounds), then retry',
    preserved: 'nothing was changed: no test ran and no proof was recorded',
  })
}

export interface ComputeLeannessOptions {
  /** The E1 authoritative implementation contract; required for normalized measures. */
  contract?: AuthoritativeImplementationConfig | undefined
  /** Full worktree file listing when the caller already enumerated it. */
  worktreeFiles?: readonly string[] | undefined
  /** HEAD commit at the snapshot when the caller already read it. */
  headCommit?: string | undefined
  /** Worktree tree hash at the snapshot when the caller already computed it. */
  treeHash?: string | undefined
  /** Content hashes already computed by the caller for the same worktree. */
  fileHashes?: ReadonlyMap<string, string> | undefined
}

/**
 * Leanness from the target diff: `git diff <base>` against the working
 * tree covers committed and uncommitted tracked changes in one pass;
 * untracked files count every line as added. productionLoc/testLoc are
 * added+deleted by the isTestPath heuristic. singleUseHelpers are names
 * declared by an added declaration (see DECLARATION_PATTERNS) in a
 * production file whose total occurrences across production sources are
 * at most two (the declaration plus at most one call site: unused or
 * single-use, matching the engine breach rule that any non-empty list
 * is a breach): tracked files are counted with `git grep -w -I -o -F`
 * through the exec helper over all tracked files (test-path hits
 * filtered out), untracked production files are read directly and
 * counted by word match. The only bounds are HELPER_MAX_BYTES of
 * untracked content read and of grep output per helper name; over a
 * bound, or on any grep failure, the whole proving refuses coded rather
 * than reporting a partial count as clean.
 *
 * When the E1 contract is supplied, the result also carries the D41
 * normalized measurement: config-driven categories (authored, generated
 * artifacts, tests, documentation, configuration, duplicate overhead,
 * other), final-tree file/line measures and cumulative diff churn kept
 * apart, duplicate implementations counted as production overhead,
 * final-tree helper/declaration/export analysis, and compatibility-surface
 * measures classified against the declared required public API. Every
 * measure binds one snapshot (base commit, head commit, tree hash) so a
 * later commit cannot silently stale it; no universal size threshold exists
 * and no breach or approval is manufactured here.
 */
export async function computeLeanness(
  worktreePath: string,
  baseCommit: string,
  env: NodeJS.ProcessEnv = process.env,
  options: ComputeLeannessOptions = {},
): Promise<ComputedLeanness> {
  let productionLoc = 0
  let testLoc = 0
  const addedNames = new Set<string>()
  const classifyLegacy = (path: string, added: number, deleted: number): void => {
    if (isTestPath(path)) testLoc += added + deleted
    else productionLoc += added + deleted
  }
  // Rename-aware zero-delimited numstat: a normal record is
  // `added\tdeleted\tpath\0`; a rename record is
  // `added\tdeleted\t\0old\0new\0`, so paths with spaces, quotes or
  // non-ASCII bytes are never munged into combined brace notation.
  const diffEntries: Array<{
    oldPath?: string
    path: string
    added: number
    deleted: number
  }> = []

  const numstat = git(
    worktreePath,
    ['-c', 'core.quotePath=false', 'diff', '--numstat', '-z', '-M', baseCommit],
    false,
  )
  if (!numstat.ok) {
    throw leannessUnavailable(
      `git diff --numstat ${baseCommit} failed${numstat.stderr === '' ? '' : `: ${numstat.stderr}`}`,
    )
  }
  const numstatTokens = numstat.stdout.split('\0')
  for (let index = 0; index < numstatTokens.length; index += 1) {
    const token = numstatTokens[index] as string
    if (token === '') continue
    const firstTab = token.indexOf('\t')
    const secondTab = firstTab < 0 ? -1 : token.indexOf('\t', firstTab + 1)
    if (firstTab < 0 || secondTab < 0) continue
    const addedText = token.slice(0, firstTab)
    const deletedText = token.slice(firstTab + 1, secondTab)
    const added = /^\d+$/.test(addedText) ? Number(addedText) : 0
    const deleted = /^\d+$/.test(deletedText) ? Number(deletedText) : 0
    const remainder = token.slice(secondTab + 1)
    if (remainder === '') {
      const oldPath = numstatTokens[index + 1]
      const newPath = numstatTokens[index + 2]
      if (oldPath === undefined || newPath === undefined) continue
      index += 2
      diffEntries.push({ oldPath, path: newPath, added, deleted })
      // Added lines belong to the target path category; deleted lines belong
      // to the source path category, so a cross-category rename is counted
      // once in each side without double counting.
      classifyLegacy(oldPath, 0, deleted)
      classifyLegacy(newPath, added, 0)
    } else {
      diffEntries.push({ path: remainder, added, deleted })
      classifyLegacy(remainder, added, deleted)
    }
  }
  const changedPaths = new Set<string>()
  for (const entry of diffEntries) {
    changedPaths.add(entry.path)
    if (entry.oldPath !== undefined) changedPaths.add(entry.oldPath)
  }

  const patch = git(worktreePath, ['-c', 'core.quotePath=false', 'diff', '-M', baseCommit], false)
  if (!patch.ok) {
    throw leannessUnavailable(
      `git diff ${baseCommit} failed${patch.stderr === '' ? '' : `: ${patch.stderr}`}`,
    )
  }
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
    if (!line.startsWith('+') || line.startsWith('+++')) continue
    if (currentPath === null || isTestPath(currentPath)) continue
    const name = declarationName(line.slice(1))
    if (name !== null) addedNames.add(name)
  }

  const untrackedResult = git(
    worktreePath,
    ['ls-files', '--others', '--exclude-standard', '-z'],
    false,
  )
  if (!untrackedResult.ok) {
    throw leannessUnavailable(
      `git ls-files --others failed${untrackedResult.stderr === '' ? '' : `: ${untrackedResult.stderr}`}`,
    )
  }
  const untrackedPaths: string[] = []
  const untrackedProd: Array<{ path: string; content: string }> = []
  let untrackedBytes = 0
  if (untrackedResult.stdout !== '') {
    for (const path of parseNulPaths(untrackedResult.stdout)) {
      const absolute = join(worktreePath, path)
      let content: string
      try {
        const info = statSync(absolute)
        if (!info.isFile()) continue
        if (info.size > MAX_FILE_BYTES) {
          throw leannessUnavailable(
            `untracked file ${path} exceeds the ${MAX_FILE_BYTES} byte leanness read bound`,
          )
        }
        content = readFileSync(absolute, 'utf8')
      } catch (error) {
        if (error instanceof AtlasError) throw error
        throw leannessUnavailable(
          `untracked file ${path} listed by git could not be read: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      untrackedPaths.push(path)
      if (content.includes('\0')) continue
      classifyLegacy(path, countLines(content), 0)
      if (isTestPath(path)) continue
      untrackedBytes += Buffer.byteLength(content, 'utf8')
      if (untrackedBytes > HELPER_MAX_BYTES) {
        throw leannessUnavailable(
          `untracked production content exceeds the ${HELPER_MAX_BYTES} byte helper-analysis bound`,
        )
      }
      untrackedProd.push({ path, content })
      for (const line of content.split('\n')) {
        const name = declarationName(line)
        if (name !== null) addedNames.add(name)
      }
    }
  }

  let singleUseHelpers: string[] = []
  if (addedNames.size > 0) {
    const singles: string[] = []
    for (const name of addedNames) {
      let occurrences = 0
      // Tracked reference counting (ticket #158): git grep over all
      // tracked files through the exec helper, output capped at
      // HELPER_MAX_BYTES. Each output line is `<path>:<name>`; hits on
      // test paths are filtered out so only production references count.
      // Untracked files are not searched by git grep and are counted by
      // direct read below, so new files are never missed.
      let grepStdout: string
      try {
        const grep = await runCommand(
          'git',
          ['-c', 'core.quotePath=false', 'grep', '-w', '-I', '-o', '-F', '-e', name],
          {
            cwd: worktreePath,
            env,
            maxOutputBytes: HELPER_MAX_BYTES,
          },
        )
        if (grep.code !== 0 && grep.code !== 1) {
          throw leannessUnavailable(
            `git grep for helper ${name} exited ${grep.code}${grep.stderr === '' ? '' : `: ${grep.stderr.trim()}`}`,
          )
        }
        grepStdout = grep.stdout
      } catch (error) {
        if (error instanceof AtlasError && error.code === ATLAS_CODES.provingLeannessUnavailable) {
          throw error
        }
        throw leannessUnavailable(
          error instanceof AtlasError && error.code === ATLAS_CODES.outputLimit
            ? `git grep output for helper ${name} exceeds the ${HELPER_MAX_BYTES} byte helper-analysis bound`
            : `git grep for helper ${name} could not run: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      for (const line of grepStdout.split('\n')) {
        if (line.trim() === '') continue
        const suffix = `:${name}`
        const path = line.endsWith(suffix) ? line.slice(0, line.length - suffix.length) : line
        if (!isTestPath(path)) occurrences += 1
      }
      const word = new RegExp(`\\b${escapeRegExp(name)}\\b`, 'g')
      for (const file of untrackedProd) {
        const matches = file.content.match(word)
        if (matches !== null) occurrences += matches.length
      }
      if (occurrences <= 2) singles.push(name)
    }
    singleUseHelpers = singles.sort()
  }

  const contract = options.contract
  if (contract === undefined) {
    return { singleUseHelpers, productionLoc, testLoc }
  }

  const files =
    options.worktreeFiles === undefined
      ? listWorktreeFiles(worktreePath)
      : [...options.worktreeFiles].sort()
  const fileSet = new Set(files)
  const symlinkCache = new Map<string, boolean>()
  const isSymlink = (path: string): boolean => {
    const cached = symlinkCache.get(path)
    if (cached !== undefined) return cached
    let link = false
    try {
      link = lstatSync(join(worktreePath, path)).isSymbolicLink()
    } catch {
      link = false
    }
    symlinkCache.set(path, link)
    return link
  }
  const textCache = new Map<string, string | null>()
  const readText = (path: string): string | null => {
    if (textCache.has(path)) return textCache.get(path) ?? null
    const absolute = join(worktreePath, path)
    let info: ReturnType<typeof statSync>
    try {
      info = statSync(absolute)
    } catch (error) {
      throw leannessUnavailable(
        `file ${path} could not be read for normalized leanness: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (info.size > MAX_FILE_BYTES) {
      throw leannessUnavailable(
        `file ${path} exceeds the ${MAX_FILE_BYTES} byte normalized leanness read bound`,
      )
    }
    let bytes: Buffer
    try {
      bytes = readFileSync(absolute)
    } catch (error) {
      throw leannessUnavailable(
        `file ${path} could not be read for normalized leanness: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const text = bytes.includes(0) ? null : bytes.toString('utf8')
    textCache.set(path, text)
    return text
  }
  const digestOf = (path: string): string | undefined => {
    const known = options.fileHashes?.get(path)
    if (known !== undefined) return known
    const absolute = join(worktreePath, path)
    try {
      const info = statSync(absolute)
      if (info.size > MAX_FILE_BYTES) {
        throw leannessUnavailable(
          `file ${path} exceeds the ${MAX_FILE_BYTES} byte normalized leanness read bound`,
        )
      }
      return createHash('sha256').update(readFileSync(absolute)).digest('hex')
    } catch (error) {
      if (error instanceof AtlasError) throw error
      throw leannessUnavailable(
        `file ${path} could not be hashed for normalized leanness: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  const duplicateImplementations = detectDuplicateImplementations({
    files,
    contract,
    contentFor: readText,
    digestFor: digestOf,
    isSymlink,
  })
  const duplicatePaths = new Set(duplicateImplementations.map((entry) => entry.path))
  const classify = (path: string): LeannessCategory =>
    classifyLeannessPath(path, contract, duplicatePaths)

  const finalTree = Object.fromEntries(
    (
      [
        'authoredImplementation',
        'generatedArtifacts',
        'tests',
        'documentation',
        'configuration',
        'duplicateImplementations',
        'other',
      ] as const
    ).map((category) => [category, emptyFileMeasure()]),
  ) as Record<LeannessCategory, { files: number; lines: number }>
  const snapshotPaths = new Set<string>()
  for (const entry of diffEntries) {
    if (fileSet.has(entry.path)) snapshotPaths.add(entry.path)
  }
  for (const path of untrackedPaths) {
    if (fileSet.has(path)) snapshotPaths.add(path)
  }
  for (const path of files) {
    if (classify(path) === 'generatedArtifacts') snapshotPaths.add(path)
  }
  for (const path of duplicatePaths) {
    if (fileSet.has(path)) snapshotPaths.add(path)
  }
  for (const path of [...snapshotPaths].sort()) {
    const category = classify(path)
    const text = readText(path)
    finalTree[category].files += 1
    finalTree[category].lines += text === null ? 0 : countLeannessLines(text)
  }

  const diffChurn = Object.fromEntries(
    (
      [
        'authoredImplementation',
        'generatedArtifacts',
        'tests',
        'documentation',
        'configuration',
        'duplicateImplementations',
        'other',
      ] as const
    ).map((category) => [category, emptyDiffMeasure()]),
  ) as Record<LeannessCategory, { added: number; deleted: number }>
  const totalDiff = emptyDiffMeasure()
  const addDiff = (category: LeannessCategory, added: number, deleted: number): void => {
    diffChurn[category].added += added
    diffChurn[category].deleted += deleted
    totalDiff.added += added
    totalDiff.deleted += deleted
  }
  for (const entry of diffEntries) {
    const addedCategory = classify(entry.path)
    if (entry.oldPath !== undefined) {
      addDiff(addedCategory, entry.added, 0)
      addDiff(classify(entry.oldPath), 0, entry.deleted)
    } else {
      addDiff(addedCategory, entry.added, entry.deleted)
    }
  }
  const untrackedSet = new Set(untrackedPaths)
  for (const path of untrackedPaths) {
    if (!fileSet.has(path)) continue
    const text = readText(path)
    addDiff(classify(path), text === null ? 0 : countLeannessLines(text), 0)
  }
  for (const path of files) {
    if (classify(path) !== 'generatedArtifacts') continue
    if (changedPaths.has(path) || untrackedSet.has(path)) continue
    const text = readText(path)
    if (text === null) continue
    const inBase = git(worktreePath, ['cat-file', '-e', `${baseCommit}:${path}`]).ok
    if (!inBase) addDiff('generatedArtifacts', countLeannessLines(text), 0)
  }

  const authoredFiles = files.filter(
    (path) => !isSymlink(path) && classify(path) === 'authoredImplementation',
  )
  const testFiles = files.filter((path) => !isSymlink(path) && classify(path) === 'tests')
  const analysis = analyzeAuthoredLeanness({
    authoredFiles,
    testFiles,
    contentFor: readText,
    contract,
    singleUseHelpers,
  })
  let headCommit = options.headCommit
  if (headCommit === undefined) {
    const head = git(worktreePath, ['rev-parse', 'HEAD'])
    if (!head.ok || head.stdout === '') {
      throw leannessUnavailable(
        `worktree HEAD could not be read for the normalized leanness snapshot${head.stderr === '' ? '' : `: ${head.stderr}`}`,
      )
    }
    headCommit = head.stdout
  }
  const treeHash = options.treeHash ?? computeTreeHash(worktreePath, baseCommit)
  const normalized: NormalizedLeanness = {
    version: 1,
    snapshot: { baseCommit, headCommit, treeHash },
    finalTree: {
      authoredImplementation: finalTree.authoredImplementation,
      generatedArtifacts: finalTree.generatedArtifacts,
      tests: finalTree.tests,
      documentation: finalTree.documentation,
      configuration: finalTree.configuration,
      duplicateImplementations: finalTree.duplicateImplementations,
      other: finalTree.other,
    },
    diffChurn: {
      authoredImplementation: diffChurn.authoredImplementation,
      generatedArtifacts: diffChurn.generatedArtifacts,
      tests: diffChurn.tests,
      documentation: diffChurn.documentation,
      configuration: diffChurn.configuration,
      duplicateImplementations: diffChurn.duplicateImplementations,
      other: diffChurn.other,
      total: totalDiff,
    },
    productionOverhead: {
      duplicateImplementations,
      duplicateImplementationLines: duplicateImplementations.reduce(
        (sum, entry) => sum + entry.lines,
        0,
      ),
    },
    helpers: analysis.helpers,
    compatibilitySurface: analysis.compatibilitySurface,
  }
  return { singleUseHelpers, productionLoc, testLoc, normalized }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Outcome states for a run that executed: unavailable/not-configured are coded refusals, never a result. */
export type ProvingOutcome = 'passed' | 'failed'

export interface TestOutputCounts {
  executed: number | null
  skipped: number | null
  /** Pytest deselected count from the anchored `===` summary line; null outside pytest output. */
  deselected?: number | null
  /** Pytest xfailed count from the anchored `===` summary line; null outside pytest output. */
  xfailed?: number | null
}

/**
 * Segment counts from a summary line, or null when any parsed count (or a
 * running sum of them) is not a safe integer (ticket #173): a 400-digit
 * count would otherwise parse to Infinity and could satisfy later equality
 * checks. Callers treat null as unknown, never as 0.
 */
function segmentCounts(line: string): Map<string, number> | null {
  const counts = new Map<string, number>()
  for (const match of line.matchAll(
    /(\d+)\s+(passed|failed|skipped|todo|error|deselected|xfailed|xpassed)\b/g,
  )) {
    const value = Number(match[1])
    if (!Number.isSafeInteger(value)) return null
    const next = (counts.get(match[2] ?? '') ?? 0) + value
    if (!Number.isSafeInteger(next)) return null
    counts.set(match[2] as string, next)
  }
  return counts
}

/**
 * Executed/skipped counts parsed only from anchored runner summary lines:
 * node:test `# pass`/`# fail`/`# cancelled`/`# skipped`/`# todo` lines
 * (todo counts as skipped; neither line means skipped unknown); the
 * node:test spec reporter summary (`ℹ tests`/`ℹ pass`/`ℹ fail`/
 * `ℹ skipped` lines, todo counting skipped and cancelled executed;
 * the full set must be present and pass + fail + cancelled + skipped +
 * todo must equal the tests total, else both counts stay unknown); the
 * Vitest `Tests` line (no colon; executed = passed + failed, skipped
 * and todo segments count skipped, absent segments are structural 0,
 * the parenthesised total never used); the Jest `Tests:` line (same
 * segment rule, total never used); TAP ok/not ok lines (`# SKIP`
 * directives count skipped, other lines executed; no skip directive
 * means skipped 0, sound for TAP because every test line is accounted
 * and a skip is signalled only by that directive); the pytest summary
 * line anchored to a full `=== ... in <time>s ... ===` line (segments
 * named there; deselected and xfailed are returned for the pass gate,
 * xfailed tests count as executed but block a clean pass); go test
 * `ok`/`FAIL` package lines plus `--- PASS:`/`--- FAIL:` test lines
 * (verbose) count executed and `--- SKIP:` lines count skipped, with
 * skipped defaulting to 0 when a package or test line is present.
 * Known go limitation: non-verbose go test hides skipped tests, so
 * that default cannot prove zero skips for a quiet run. First matching
 * runner wins, in that order. Null means the summary did not state the
 * count, never 0.
 *
 * Numeric hardening (ticket #173): every parsed count must be a safe
 * integer (`Number.isSafeInteger`), sums included, or the branch stays
 * unknown. In the node:test `#` TAP-summary and spec-reporter branches a
 * duplicated summary name (two blocks in one output, or one name printed
 * twice) also fails closed to unknown for both counts: first-match-wins
 * would silently pick one claim over another, and unknown can never
 * satisfy the passed semantics. The ok/not ok TAP branch parses no
 * counts (it counts lines), so no safe-integer question arises there.
 */
export function parseTestOutput(output: string): TestOutputCounts {
  const nodeCounts = (name: string): number[] =>
    [...output.matchAll(new RegExp(`^\\s*#\\s*${name}\\s+(\\d+)\\s*$`, 'gm'))].map((match) =>
      Number(match[1]),
    )
  const nodePass = nodeCounts('pass')
  const nodeFail = nodeCounts('fail')
  const nodeCancelled = nodeCounts('cancelled')
  const nodeSkipped = nodeCounts('skipped')
  const nodeTodo = nodeCounts('todo')
  const nodeAll = [...nodePass, ...nodeFail, ...nodeCancelled, ...nodeSkipped, ...nodeTodo]
  const nodeDuplicated = [nodePass, nodeFail, nodeCancelled, nodeSkipped, nodeTodo].some(
    (values) => values.length > 1,
  )
  const nodeUnsafe = nodeAll.some((value) => !Number.isSafeInteger(value))
  if (nodePass.length > 0 || nodeFail.length > 0) {
    if (nodeDuplicated || nodeUnsafe) return { executed: null, skipped: null }
    const executed = (nodePass[0] ?? 0) + (nodeFail[0] ?? 0) + (nodeCancelled[0] ?? 0)
    const skipped =
      nodeSkipped.length === 0 && nodeTodo.length === 0
        ? null
        : (nodeSkipped[0] ?? 0) + (nodeTodo[0] ?? 0)
    if (!Number.isSafeInteger(executed)) return { executed: null, skipped: null }
    if (skipped !== null && !Number.isSafeInteger(skipped)) {
      return { executed: null, skipped: null }
    }
    return { executed, skipped }
  }

  // Node spec reporter summary (the default `node --test` output, ticket
  // #169): anchored `\u2139 <name> <n>` lines. Only the complete set counts,
  // and it must cross-check against the tests total; a truncated or
  // inconsistent summary stays unknown rather than manufacturing counts.
  type SpecLine = { kind: 'absent' } | { kind: 'invalid' } | { kind: 'value'; value: number }
  const specLine = (name: string): SpecLine => {
    const matches = [...output.matchAll(new RegExp(`^\\s*\\u2139\\s*${name}\\s+(\\d+)\\s*$`, 'gm'))]
    if (matches.length === 0) return { kind: 'absent' }
    if (matches.length > 1) return { kind: 'invalid' }
    const value = Number(matches[0]?.[1])
    return Number.isSafeInteger(value) ? { kind: 'value', value } : { kind: 'invalid' }
  }
  const specTests = specLine('tests')
  if (specTests.kind !== 'absent') {
    if (specTests.kind === 'invalid') return { executed: null, skipped: null }
    const specPass = specLine('pass')
    const specFail = specLine('fail')
    const specSkipped = specLine('skipped')
    if (specPass.kind !== 'value' || specFail.kind !== 'value' || specSkipped.kind !== 'value') {
      return { executed: null, skipped: null }
    }
    const cancelledLine = specLine('cancelled')
    const todoLine = specLine('todo')
    if (cancelledLine.kind === 'invalid' || todoLine.kind === 'invalid') {
      return { executed: null, skipped: null }
    }
    const cancelled = cancelledLine.kind === 'value' ? cancelledLine.value : 0
    const todo = todoLine.kind === 'value' ? todoLine.value : 0
    const executed = specPass.value + specFail.value + cancelled
    const skipped = specSkipped.value + todo
    if (!Number.isSafeInteger(executed) || !Number.isSafeInteger(skipped)) {
      return { executed: null, skipped: null }
    }
    if (executed + skipped !== specTests.value) return { executed: null, skipped: null }
    return { executed, skipped }
  }

  const vitestLine = /^Tests[ \t]+(.+)$/m.exec(output)
  if (vitestLine !== null) {
    const counts = segmentCounts(vitestLine[1] as string)
    if (counts === null) return { executed: null, skipped: null }
    if (counts.size > 0) {
      const executed = (counts.get('passed') ?? 0) + (counts.get('failed') ?? 0)
      const skipped = (counts.get('skipped') ?? 0) + (counts.get('todo') ?? 0)
      if (!Number.isSafeInteger(executed) || !Number.isSafeInteger(skipped)) {
        return { executed: null, skipped: null }
      }
      return { executed, skipped }
    }
  }

  const jestLine = /^\s*Tests:\s+(.+)$/m.exec(output)
  if (jestLine !== null) {
    const counts = segmentCounts(jestLine[1] as string)
    if (counts === null) return { executed: null, skipped: null }
    const executed = (counts.get('passed') ?? 0) + (counts.get('failed') ?? 0)
    const skipped = (counts.get('skipped') ?? 0) + (counts.get('todo') ?? 0)
    if (!Number.isSafeInteger(executed) || !Number.isSafeInteger(skipped)) {
      return { executed: null, skipped: null }
    }
    return { executed, skipped }
  }

  const tapLines = [...output.matchAll(/^(ok|not ok)\s+\d+\b(.*)$/gm)]
  if (tapLines.length > 0) {
    let executed = 0
    let skipped = 0
    for (const line of tapLines) {
      if (/#\s*SKIP\b/i.test(line[2] ?? '')) {
        skipped += 1
      } else {
        executed += 1
      }
    }
    return { executed, skipped }
  }

  for (const lineMatch of output.matchAll(/^=+.+\bin\s+\d+(?:\.\d+)?s\b.*=+$/gm)) {
    const counts = segmentCounts(lineMatch[0])
    if (counts === null || counts.size === 0) continue
    const executed =
      (counts.get('passed') ?? 0) +
      (counts.get('failed') ?? 0) +
      (counts.get('error') ?? 0) +
      (counts.get('xfailed') ?? 0) +
      (counts.get('xpassed') ?? 0)
    if (!Number.isSafeInteger(executed)) continue
    if (
      executed === 0 &&
      !counts.has('skipped') &&
      !counts.has('deselected') &&
      !counts.has('xfailed')
    ) {
      continue
    }
    return {
      executed,
      skipped: counts.get('skipped') ?? 0,
      deselected: counts.get('deselected') ?? 0,
      xfailed: counts.get('xfailed') ?? 0,
    }
  }

  const goPackages = [...output.matchAll(/^(?:ok|FAIL)[ \t]+\S+/gm)]
  const goTestLines = [...output.matchAll(/^\s*--- (?:PASS|FAIL):/gm)]
  const goSkips = [...output.matchAll(/^\s*--- SKIP:/gm)]
  if (goPackages.length > 0 || goTestLines.length > 0 || goSkips.length > 0) {
    const goExecuted = goPackages.length + goTestLines.length
    return {
      executed: goExecuted > 0 ? goExecuted : null,
      skipped: goSkips.length,
    }
  }

  const loneSkipped = nodeSkipped.length === 1 ? (nodeSkipped[0] ?? null) : null
  return {
    executed: null,
    skipped: loneSkipped !== null && Number.isSafeInteger(loneSkipped) ? loneSkipped : null,
  }
}

/** Skipped count from the anchored summary parse, or null when unknown (never inferred 0 from absence outside structural lines). */
export function parseSkippedCount(output: string): number | null {
  return parseTestOutput(output).skipped
}

/** Executed count from the anchored summary parse, or null when no summary stated one. TAP plans and Jest totals are never used. */
export function parseExecutedCount(output: string): number | null {
  return parseTestOutput(output).executed
}

function shortExpected(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length > 60 ? `${collapsed.slice(0, 57)}...` : collapsed
}

interface LandedRun {
  eventLog: EventLog
  cacheDir: string
  plan: ProvingPlan
  startedAt: string
  logRelativePath: string
}

function landStoppedRun(
  landed: LandedRun,
  now: () => Date,
  stopped: { code: string; message: string },
  note: string,
  logBytes: Buffer,
): AtlasError {
  writeFileSync(join(landed.cacheDir, 'runs', landed.plan.proveRunId, 'test-output.log'), logBytes)
  const jobs = new JobStore(join(landed.cacheDir, DB_FILE))
  try {
    const job = jobs.create({
      name: `Proving run ${landed.plan.itemId}`,
      type: 'prove',
      startedBy: landed.plan.holderAgentId,
      runner: null,
      model: null,
      ...(landed.plan.validationOnly === true ? { validationOnly: true } : {}),
    })
    jobs.update(job.id, {
      state: stopped.code === ATLAS_CODES.runCancelled ? 'cancelled' : 'failed',
      phase: 'Proving stopped',
      done: 0,
      total: 1,
      startedAt: landed.startedAt,
      endedAt: now().toISOString(),
      error: {
        code: stopped.code,
        message: stopped.message,
        preserved: `stopped run note kept at ${landed.logRelativePath}: ${note}`,
      },
      preserved: `stopped run note kept at ${landed.logRelativePath}`,
    })
  } catch {
    // The coded refusal below is the record that matters.
  } finally {
    jobs.close()
  }
  try {
    landed.eventLog.append({
      kind: 'porting.proofGenerated',
      subjectId: landed.plan.itemId,
      actor: landed.plan.holderAgentId,
      ...(landed.plan.validationOnly === true
        ? { validationOnly: true, workspaceClassification: 'validation' as const }
        : {}),
      time: now().toISOString(),
      after: {
        proveRunId: landed.plan.proveRunId,
        portingRunId: landed.plan.portingRunId,
        testCommand: landed.plan.testCommand,
        exitCode: null,
        outcome: 'stopped',
        logPath: landed.logRelativePath,
        error: stopped.code,
        failureMessage: stopped.message,
      },
    })
  } catch {
    // The coded refusal below is the record that matters.
  }
  return new AtlasError({
    code: stopped.code,
    message: stopped.message,
    why: `the proving run for item ${landed.plan.itemId} did not finish cleanly, so no trustworthy test evidence exists`,
    fix: 'Fix the cause (timeout, abort, or tree mutation by the test run), then retry',
    preserved: `no proof was recorded; the stopped run note is at ${landed.logRelativePath}`,
  })
}

function workspaceRelativePath(workspaceRoot: string, absolutePath: string): string {
  const relativePath = relative(workspaceRoot, absolutePath)
  return relativePath.startsWith('..') ? absolutePath : relativePath.split(sep).join('/')
}

function sameFileHashLists(left: readonly FileHash[], right: readonly FileHash[]): boolean {
  if (left.length !== right.length) return false
  return left.every(
    (entry, index) => entry.path === right[index]?.path && entry.sha256 === right[index]?.sha256,
  )
}

function changedFilePaths(left: readonly FileHash[], right: readonly FileHash[]): string[] {
  const before = new Map(left.map((entry) => [entry.path, entry.sha256]))
  const after = new Map(right.map((entry) => [entry.path, entry.sha256]))
  return [...new Set([...before.keys(), ...after.keys()])]
    .sort()
    .filter((path) => before.get(path) !== after.get(path))
}

function validationLogFileName(index: number, id: string): string {
  const digest = createHash('sha256').update(id).digest('hex').slice(0, 8)
  return `validation-${index + 1}-${sanitize(id)}-${digest}.log`
}

/**
 * Land a job record and event for a proving run that stopped in the
 * authoritative validation phase. The validation log is already written at
 * the caller; no proof is ever recorded.
 */
function landFailedValidationRun(
  landed: LandedRun,
  now: () => Date,
  failure: {
    code: string
    message: string
    outcome: 'failed' | 'stopped'
    exitCode: number | null
    validationCommandId: string
    logPath: string
  },
): void {
  const preserved = `validation output kept at ${failure.logPath}`
  const jobs = new JobStore(join(landed.cacheDir, DB_FILE))
  try {
    const job = jobs.create({
      name: `Proving run ${landed.plan.itemId}`,
      type: 'prove',
      startedBy: landed.plan.holderAgentId,
      runner: null,
      model: null,
      ...(landed.plan.validationOnly === true ? { validationOnly: true } : {}),
    })
    jobs.update(job.id, {
      state: failure.code === ATLAS_CODES.runCancelled ? 'cancelled' : 'failed',
      phase: 'Validation failed',
      done: 0,
      total: 1,
      startedAt: landed.startedAt,
      endedAt: now().toISOString(),
      error: { code: failure.code, message: failure.message, preserved },
      preserved,
    })
  } catch {
    // The coded refusal is the record that matters.
  } finally {
    jobs.close()
  }
  try {
    landed.eventLog.append({
      kind: 'porting.proofGenerated',
      subjectId: landed.plan.itemId,
      actor: landed.plan.holderAgentId,
      ...(landed.plan.validationOnly === true
        ? { validationOnly: true, workspaceClassification: 'validation' as const }
        : {}),
      time: now().toISOString(),
      after: {
        proveRunId: landed.plan.proveRunId,
        portingRunId: landed.plan.portingRunId,
        testCommand: landed.plan.testCommand,
        checkKind: landed.plan.checkKind,
        exitCode: failure.exitCode,
        outcome: failure.outcome,
        validationCommandId: failure.validationCommandId,
        validationConfigDigest: landed.plan.validationConfigDigest,
        logPath: failure.logPath,
        error: failure.code,
        failureMessage: failure.message,
      },
    })
  } catch {
    // The coded refusal is the record that matters.
  }
}

/**
 * Run the declared test command in the porting worktree and return the
 * resulting proof through the board return. See the module docstring for
 * the validation, passed semantics, and failure handling.
 */
export async function provePortedItem(input: ProvePortedItemInput): Promise<ProvingResult> {
  const resolved = resolveProving(input)
  const {
    plan,
    authorization,
    registryDir,
    cacheDir,
    workspaceRoot,
    contract,
    validationConfig,
    configDigest,
    item,
    outcome: portingOutcome,
  } = resolved
  const now = input.now ?? (() => new Date())

  // Validate worktree containment before any tree-hash read: skipping or
  // following an escaping symlink/junction must refuse SYMLINK_ESCAPE, never
  // surface as a generic tree-read failure.
  const worktreeFiles = listWorktreeFiles(plan.worktreePath)

  // Tree binding (ticket #158): recompute at the start, before any run
  // folder, test run, or proof write. A recorded treeHash that no longer
  // matches refuses coded writing nothing. A legacy outcome without one
  // proceeds and the computed hash is recorded in the evidence instead.
  const untrackedHashes = new Map<string, string>()
  const treeHash = computeTreeHash(plan.worktreePath, plan.baseCommit, untrackedHashes)
  if (portingOutcome.treeHash !== undefined && portingOutcome.treeHash !== treeHash) {
    throw new AtlasError({
      code: ATLAS_CODES.provingTreeChanged,
      message: `The porting worktree tree no longer matches the tree recorded by porting run ${plan.portingRunId}`,
      why: `recorded treeHash ${portingOutcome.treeHash} differs from the recomputed ${treeHash} for worktree ${plan.worktreePath} against base ${plan.baseCommit}`,
      fix: 'Re-run the porting execution for this item so a fresh outcome binds the current tree, then retry',
      preserved: 'nothing was changed: no proof was recorded and no test ran',
    })
  }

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

  // Preflight every declared binary before any run folder or write: a
  // missing validation command, reproduce command or test binary refuses
  // coded with no proof and no run artifacts.
  for (const command of validationConfig.validationCommands) {
    if (resolveExecutable(command.argv[0] as string, { path: env.PATH }) === null) {
      throw new AtlasError({
        code: ATLAS_CODES.provingValidationBinaryMissing,
        message: `The validation command ${command.id} binary ${command.argv[0] as string} was not found on PATH`,
        why: 'the authoritative implementation contract runs validation argv directly, and a missing binary produces no exit code or output to digest',
        fix: 'Install the named tool, or correct porting.authoritativeImplementation.validationCommands, then retry',
        preserved: MISSING_CONTRACT_PRESERVED,
      })
    }
  }
  for (const declaration of validationConfig.generatedArtifacts) {
    if (resolveExecutable(declaration.reproduce[0] as string, { path: env.PATH }) === null) {
      throw new AtlasError({
        code: ATLAS_CODES.provingGeneratedArtifactInvalid,
        message: `The reproduce command for generated artifact declaration ${declaration.id} binary ${declaration.reproduce[0] as string} was not found on PATH`,
        why: 'generated artifact declarations are verified by reproducing them, and a missing binary produces no reproducible state',
        fix: 'Install the named tool, or correct porting.authoritativeImplementation.generatedArtifacts, then retry',
        preserved: MISSING_CONTRACT_PRESERVED,
      })
    }
  }
  const executable = resolveExecutable(plan.testCommand[0] as string, { path: env.PATH })
  if (executable === null) {
    throw new AtlasError({
      code: ATLAS_CODES.provingTestBinaryMissing,
      message: `The test command binary ${plan.testCommand[0] as string} was not found on PATH`,
      why: 'machine-generated proof runs the declared argv directly, and a missing binary produces no exit code or output to digest',
      fix: 'Install the named tool, or correct the test command argv, then retry',
      preserved: MISSING_CONTRACT_PRESERVED,
    })
  }

  // Authoritative implementation authenticity, before any run folder or
  // write: declared sources must exist, no undeclared same-stem runtime
  // twin may sit beside them, and every declared generated artifact must
  // reproduce with matching hashes.
  const duplicates = findUndeclaredRuntimeDuplicates(worktreeFiles, contract)
  if (duplicates.length > 0) {
    const named = duplicates
      .map((entry) => `${entry.duplicate} duplicates authoritative source ${entry.source}`)
      .join('; ')
    throw new AtlasError({
      code: ATLAS_CODES.provingUndeclaredRuntimeDuplicate,
      message: 'Tests would execute an undeclared runtime duplicate of an authoritative source',
      why: `${named}; the file is neither in the authoritative source selection nor declared as a reproducibly generated artifact`,
      fix: 'Declare the generated artifact mapping in porting.authoritativeImplementation.generatedArtifacts with its reproduce command, or include the file in the authoritative sources, then retry',
      preserved: MISSING_CONTRACT_PRESERVED,
    })
  }
  const relevantBefore = await worktreeFileHashesAsync(
    plan.worktreePath,
    worktreeFiles,
    untrackedHashes,
  )
  authoritativeSourceManifestFromHashes(relevantBefore, contract)
  const reproduceFallbackTimeout =
    input.timeoutMs ?? plan.validationConfig.tests.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
  await verifyGeneratedArtifacts({
    worktreePath: plan.worktreePath,
    files: worktreeFiles,
    contract,
    env,
    timeoutMs: reproduceFallbackTimeout,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })

  // Leanness comes before any validation or test execution: the proven
  // tree is the tree as porting left it, and a leanness refusal writes
  // nothing (no run folder, no run).
  const leanness = await computeLeanness(plan.worktreePath, plan.baseCommit, env, {
    contract,
    worktreeFiles,
    headCommit: plan.headCommit,
    treeHash,
    fileHashes: new Map(relevantBefore.map((entry) => [entry.path, entry.sha256])),
  })

  const eventLog: EventLog = input.eventLog ?? new EventLogCtor(join(registryDir, 'events.jsonl'))
  const startedAt = now().toISOString()
  const runFolder = join(cacheDir, 'runs', plan.proveRunId)
  mkdirSync(runFolder, { recursive: true })
  const logAbsolutePath = join(runFolder, 'test-output.log')
  const logRelativePath = workspaceRelativePath(workspaceRoot, logAbsolutePath)
  const landed: LandedRun = {
    eventLog,
    cacheDir,
    plan,
    startedAt,
    logRelativePath,
  }

  // Run configured validation commands sequentially in the porting worktree
  // under the same confinement and environment as the test run. Every log
  // and result is bound into the proof; any failure refuses coded with no
  // proof recorded.
  const validationResults: ValidationCommandResult[] = []
  for (const [commandIndex, command] of validationConfig.validationCommands.entries()) {
    const commandLogAbsolute = join(runFolder, validationLogFileName(commandIndex, command.id))
    const commandLogRelative = workspaceRelativePath(workspaceRoot, commandLogAbsolute)
    const commandStartedAt = now().toISOString()
    const commandStartMs = Date.now()
    const timeoutMs = command.timeoutMs ?? input.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
    let code: number
    let stdout = ''
    let stderr = ''
    let validationStop: { code: string; message: string } | null = null
    try {
      const ran = await runCommand(command.argv[0] as string, command.argv.slice(1), {
        cwd: plan.worktreePath,
        env,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      code = ran.code
      stdout = ran.stdout
      stderr = ran.stderr
    } catch (error) {
      if (error instanceof ExecutableNotFoundError) {
        throw new AtlasError({
          code: ATLAS_CODES.provingValidationBinaryMissing,
          message: `The validation command ${command.id} binary ${command.argv[0] as string} was not found on PATH`,
          why: error.message,
          fix: 'Install the named tool, or correct the validation command argv, then retry',
          preserved: MISSING_CONTRACT_PRESERVED,
        })
      }
      if (error instanceof AtlasError && error.code === ATLAS_CODES.runCancelled) {
        validationStop = { code: error.code, message: 'The validation command was cancelled' }
      } else if (error instanceof AtlasError && error.code === ATLAS_CODES.toolTimeout) {
        validationStop = {
          code: ATLAS_CODES.provingValidationTimeout,
          message: error.message,
        }
      } else if (
        error instanceof AtlasError &&
        (error.code === ATLAS_CODES.outputLimit || error.code === ATLAS_CODES.toolArgument)
      ) {
        validationStop = {
          code: ATLAS_CODES.provingValidationStopped,
          message: error.message,
        }
      } else {
        throw new AtlasError({
          code: ATLAS_CODES.provingValidationUnavailable,
          message: `The validation command ${command.id} could not be spawned`,
          why: error instanceof Error ? error.message : String(error),
          fix: 'Check the named binary is executable on PATH, then retry',
          preserved: MISSING_CONTRACT_PRESERVED,
        })
      }
      code = -1
    }
    const commandEndedAt = now().toISOString()
    const durationMs = Math.max(0, Date.now() - commandStartMs)
    if (validationStop !== null) {
      const note = [
        `$ ${command.argv.join(' ')}`,
        `stopped   ${validationStop.code}: ${validationStop.message}`,
        `worktree  ${plan.worktreePath}`,
        `head      ${plan.headCommit}`,
      ].join('\n')
      writeFileSync(commandLogAbsolute, Buffer.from(`${note}\n`, 'utf8'))
      landFailedValidationRun(landed, now, {
        code: validationStop.code,
        message: validationStop.message,
        outcome: 'stopped',
        exitCode: null,
        validationCommandId: command.id,
        logPath: commandLogRelative,
      })
      throw new AtlasError({
        code: validationStop.code,
        message: validationStop.message,
        why: `validation command ${command.id} did not finish cleanly, so no trustworthy authoritative validation exists`,
        fix: 'Fix the cause (timeout, abort, or output limit), then retry',
        preserved: `no proof was recorded; the validation log is at ${commandLogRelative}`,
      })
    }
    const logText = [
      `$ ${command.argv.join(' ')}`,
      `exit      ${code}`,
      `started   ${commandStartedAt}`,
      `ended     ${commandEndedAt}`,
      `worktree  ${plan.worktreePath}`,
      `head      ${plan.headCommit}`,
      '--- stdout ---',
      stdout === '' || stdout.endsWith('\n') ? stdout : `${stdout}\n`,
      '--- stderr ---',
      stderr === '' || stderr.endsWith('\n') ? stderr : `${stderr}\n`,
    ].join('\n')
    const logBytes = Buffer.from(logText, 'utf8')
    writeFileSync(commandLogAbsolute, logBytes)
    const logDigest = createHash('sha256').update(logBytes).digest('hex')
    if (code !== 0) {
      const message = `Validation command ${command.id} exited ${code}`
      landFailedValidationRun(landed, now, {
        code: ATLAS_CODES.provingValidationFailed,
        message,
        outcome: 'failed',
        exitCode: code,
        validationCommandId: command.id,
        logPath: commandLogRelative,
      })
      throw new AtlasError({
        code: ATLAS_CODES.provingValidationFailed,
        message,
        why: `the authoritative implementation validation ${command.id} (${command.argv.join(' ')}) exited ${code}, so the implementation is not clean and proof was not recorded`,
        fix: 'Fix the validation failure in the porting worktree, then re-prove',
        preserved: `no proof was recorded; the validation log is at ${commandLogRelative}`,
      })
    }
    validationResults.push({
      id: command.id,
      argv: [...command.argv],
      exitCode: code,
      outcome: 'passed',
      startedAt: commandStartedAt,
      endedAt: commandEndedAt,
      durationMs,
      logPath: commandLogRelative,
      logDigest,
    })
  }

  const afterValidationHead = git(plan.worktreePath, ['rev-parse', 'HEAD'])
  const validationHead = afterValidationHead.ok ? afterValidationHead.stdout : '(unreadable)'
  const postValidationFiles = listWorktreeFiles(plan.worktreePath)
  const relevantAfterValidation = await worktreeFileHashesAsync(
    plan.worktreePath,
    postValidationFiles,
  )
  const validationContentChanged = !sameFileHashLists(relevantBefore, relevantAfterValidation)
  if (validationContentChanged || validationHead !== plan.headCommit) {
    const changedFiles = changedFilePaths(relevantBefore, relevantAfterValidation)
    const note = [
      'validation-changed  a validation command mutated the proven worktree content (HEAD or file hashes differ from the pre-validation snapshot)',
      `worktree  ${plan.worktreePath}`,
      `head      ${plan.headCommit} -> ${validationHead}`,
      ...(changedFiles.length === 0 ? [] : [`files     ${changedFiles.join(', ')}`]),
    ].join('\n')
    throw landStoppedRun(
      landed,
      now,
      {
        code: ATLAS_CODES.provingTreeChanged,
        message: 'An authoritative validation command changed the proven worktree content',
      },
      'validation mutated the tree',
      Buffer.from(`${note}\n`, 'utf8'),
    )
  }
  const sourceManifest = authoritativeSourceManifestFromHashes(relevantAfterValidation, contract)
  const generatedArtifacts = generatedArtifactRecordsAtState(
    plan.worktreePath,
    postValidationFiles,
    contract,
    reproduceFallbackTimeout,
    relevantAfterValidation,
  )

  let exitCode: number
  let stdout = ''
  let stderr = ''
  let stopped: { code: string; message: string } | null = null
  const testTimeoutMs = input.timeoutMs ?? plan.validationConfig.tests.timeoutMs
  try {
    const ran = await runCommand(plan.testCommand[0] as string, plan.testCommand.slice(1), {
      cwd: plan.worktreePath,
      env,
      ...(testTimeoutMs === undefined ? {} : { timeoutMs: testTimeoutMs }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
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
    if (error instanceof AtlasError && error.code === ATLAS_CODES.runCancelled) {
      stopped = { code: error.code, message: 'The proving run was cancelled' }
    } else if (
      error instanceof AtlasError &&
      (error.code === ATLAS_CODES.toolTimeout || error.code === ATLAS_CODES.outputLimit)
    ) {
      stopped = { code: error.code, message: error.message }
    } else if (error instanceof AtlasError && error.code === ATLAS_CODES.toolArgument) {
      throw new AtlasError({
        code: ATLAS_CODES.provingTestUnavailable,
        message: `The test command ${plan.testCommand.join(' ')} could not be run safely`,
        why: error.message,
        fix: 'Correct the test command argv, then retry',
        preserved: 'nothing was changed: no proof was recorded and no test ran',
      })
    } else {
      throw new AtlasError({
        code: ATLAS_CODES.provingTestUnavailable,
        message: `The test command ${plan.testCommand[0]} could not be spawned`,
        why: error instanceof Error ? error.message : String(error),
        fix: 'Check the named binary is executable on PATH, then retry',
        preserved: 'nothing was changed: no proof was recorded and no test ran',
      })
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
    throw landStoppedRun(landed, now, stopped, 'stopped before completing', Buffer.from(note))
  }

  const afterHead = git(plan.worktreePath, ['rev-parse', 'HEAD'])
  const testHead = afterHead.ok ? afterHead.stdout : '(unreadable)'
  const postTestFiles = listWorktreeFiles(plan.worktreePath)
  const relevantAfterTest = await worktreeFileHashesAsync(plan.worktreePath, postTestFiles)
  const testContentChanged = !sameFileHashLists(relevantAfterValidation, relevantAfterTest)
  if (testContentChanged || testHead !== plan.headCommit) {
    const changedFiles = changedFilePaths(relevantAfterValidation, relevantAfterTest)
    const note = [
      `$ ${plan.testCommand.join(' ')}`,
      `exit      ${exitCode}`,
      'tree-changed  the test run mutated the proven worktree content (HEAD or file hashes differ from the pre-test snapshot)',
      `worktree  ${plan.worktreePath}`,
      `head      ${validationHead} -> ${testHead}`,
      ...(changedFiles.length === 0 ? [] : [`files     ${changedFiles.join(', ')}`]),
      '--- stdout ---',
      stdout === '' || stdout.endsWith('\n') ? stdout : `${stdout}\n`,
      '--- stderr ---',
      stderr === '' || stderr.endsWith('\n') ? stderr : `${stderr}\n`,
    ].join('\n')
    throw landStoppedRun(
      landed,
      now,
      {
        code: ATLAS_CODES.provingTreeChanged,
        message: 'The test run changed the proven worktree content',
      },
      'test run mutated the tree',
      Buffer.from(note),
    )
  }

  const combinedOutput = `${stdout}${stderr}`
  const counts = parseTestOutput(combinedOutput)
  const executedCount = counts.executed
  const skipped = counts.skipped
  const testsExecuted = executedCount !== null && executedCount > 0
  const skippedSegment = skipped === null ? 'skipped:unknown' : `skipped:${skipped}`
  const testsSegment = testsExecuted ? `tests:executed(${executedCount})` : 'tests:unknown'

  const failReasons: string[] = []
  if (leanness.productionLoc + leanness.testLoc === 0) {
    failReasons.push('no changes ported (zero diff)')
  }
  if (exitCode !== 0) failReasons.push(`test exit ${exitCode}`)
  if (!testsExecuted) failReasons.push('no executed tests parsed from the test output')
  if (skipped === null) failReasons.push('skipped count unknown from the test output')
  else if (skipped > 0) failReasons.push(`${skipped} test(s) skipped`)
  if ((counts.deselected ?? 0) > 0) failReasons.push(`${counts.deselected} test(s) deselected`)
  if ((counts.xfailed ?? 0) > 0) failReasons.push(`${counts.xfailed} test(s) xfailed`)
  const passed = failReasons.length === 0
  const outcome: ProvingOutcome = passed ? 'passed' : 'failed'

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
  digest.update(`${JSON.stringify(plan.testCommand)}\nexit ${exitCode}\nhead ${plan.headCommit}\n`)
  digest.update(logBytes)
  const evidenceDigest = digest.digest('hex')
  const treeSegment =
    portingOutcome.treeHash === undefined
      ? `tree:${treeHash} (legacy outcome without recorded treeHash, binding unverified)`
      : `tree:${treeHash}`
  const evidenceBase =
    `porting test run ${plan.proveRunId}: ${plan.testCommand.join(' ')} exit ${exitCode} ` +
    `${skippedSegment} ${testsSegment} ${treeSegment} ` +
    `validation:${validationResults.length}/${validationConfig.validationCommands.length} ` +
    `config:${configDigest} sha256:${evidenceDigest} log:${logRelativePath}`
  const evidence = passed ? evidenceBase : `${evidenceBase} FAILED: ${failReasons.join('; ')}`

  const behaviourChecks: ProofRecord['behaviourChecks'] = (item.criteria?.entries ?? []).map(
    (entry) => ({
      kind: plan.checkKind,
      name: `${entry.id} ${shortExpected(entry.expectedBehaviour)}`.trim(),
      result: passed ? ('passed' as const) : ('failed' as const),
      evidence,
    }),
  )

  const authoritativeValidation: AuthoritativeValidation = {
    contractVersion: 1,
    implementationRevision: {
      portingRunId: plan.portingRunId,
      branch: plan.branch,
      baseCommit: plan.baseCommit,
      headCommit: plan.headCommit,
      treeHash,
      authoritativeSourceCount: sourceManifest.count,
      authoritativeSourceDigest: sourceManifest.digest,
    },
    configDigest,
    config: validationConfig,
    validationResults,
    generatedArtifacts,
    tests: validationConfig.tests,
  }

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
      ...(leanness.normalized === undefined ? {} : { normalized: leanness.normalized }),
    },
    authoritativeValidation,
  }

  const saved = recordAgentReturn({
    registryDir,
    itemId: plan.itemId,
    by: plan.holderAgentId,
    proof,
    expectedCriteriaRevision: plan.criteriaRevision,
    preserveAuthoritativeValidation: true,
    authorization,
    eventLog,
    ...(input.now === undefined ? {} : { now: input.now }),
  })

  const endedAt = now().toISOString()
  try {
    eventLog.append({
      kind: 'porting.proofGenerated',
      subjectId: plan.itemId,
      ...eventIdentityFields(authorization, {
        actor: plan.holderAgentId,
        decision: 'proof generated',
      }),
      time: endedAt,
      after: asJson({
        proveRunId: plan.proveRunId,
        portingRunId: plan.portingRunId,
        testCommand: plan.testCommand,
        checkKind: plan.checkKind,
        exitCode,
        outcome,
        failReasons,
        skipped,
        testsExecuted,
        testsExecutedCount: executedCount,
        evidenceDigest,
        logPath: logRelativePath,
        checks: behaviourChecks.length,
        passedChecks: behaviourChecks.filter((check) => check.result === 'passed').length,
        worktreePath: plan.worktreePath,
        branch: plan.branch,
        baseCommit: plan.baseCommit,
        headCommit: plan.headCommit,
        treeHash,
        leanness,
        validationConfigDigest: configDigest,
        validationResults,
        generatedArtifacts,
        authoritativeRevision: authoritativeValidation.implementationRevision,
      }),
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
      ...(plan.validationOnly === true ? { validationOnly: true } : {}),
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
            message: `The proving run did not pass: ${failReasons.join('; ')}`,
            preserved: `test output kept at ${logRelativePath}`,
          },
      preserved: passed ? null : `test output kept at ${logRelativePath}`,
    })
  } catch {
    // The returned proof above is the record; a job write failure must not undo it.
  } finally {
    jobs.close()
  }

  const validation = plan.validationOnly === true
  const savedAssessment = registryProofAssessment(registryDir, saved, { validation })
  const allItems = loadPortItems(registryDir)
  const card = deriveBoardState(saved, undefined, [], savedAssessment.blockers, {
    trustedLegacyQualification: savedAssessment.trustedLegacyQualification,
    validation,
    ...absorptionOptionsForRegistry(registryDir, allItems, {
      validationForItem: (entry) => validation && entry.validationOnly === true,
    }),
  })
  return {
    proveRunId: plan.proveRunId,
    itemId: plan.itemId,
    holderAgentId: plan.holderAgentId,
    portingRunId: plan.portingRunId,
    worktreePath: plan.worktreePath,
    branch: plan.branch,
    baseCommit: plan.baseCommit,
    headCommit: plan.headCommit,
    testCommand: plan.testCommand,
    checkKind: plan.checkKind,
    exitCode,
    outcome,
    failReasons,
    skipped,
    testsExecuted,
    testsExecutedCount: executedCount,
    evidenceDigest,
    evidence,
    logPath: logAbsolutePath,
    logRelativePath,
    checksCount: behaviourChecks.length,
    passedChecks: behaviourChecks.filter((check) => check.result === 'passed').length,
    treeHash,
    validationConfigDigest: configDigest,
    validationResults,
    generatedArtifacts,
    authoritativeValidation,
    leanness,
    item: saved,
    card,
    ...(plan.validationOnly === true ? { validationOnly: true } : {}),
  }
}
