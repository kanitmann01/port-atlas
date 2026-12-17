import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import {
  type AcceptanceCaseResult,
  type AcceptanceCriterionCoverage,
  type AcceptanceSuiteManifest,
  type AcceptanceSuiteScope,
  type AuthoritativeValidation,
  type BehaviourSpec,
  type BehaviourSpecFreezeRecord,
  type BehaviourSpecSourceEvidence,
  type EffectiveValidationConfig,
  type IndependentAcceptance,
  independentAcceptanceSchema,
  type PortItem,
  type ProofRecord,
} from '../../shared/contracts.ts'
import { gateRecordRefusalReason } from '../../shared/gate-authority.ts'
import { asJson } from '../../shared/json.ts'
import { deriveBoardState } from '../board/derive.ts'
import {
  absorptionOptionsForRegistry,
  registryProofAssessment,
} from '../board/registry-blockers.ts'
import { recordIndependentAcceptance } from '../board/store.ts'
import { criteriaGate } from '../criteria/gate.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import type { EventLog } from '../events/log.ts'
import { ExecutableNotFoundError, resolveExecutable, runCommand } from '../exec/exec.ts'
import {
  type Authorization,
  authorizeAction,
  gateRecordFor,
  type ResolvedIdentity,
} from '../identity/store.ts'
import { computeTreeHash, scanPortingOutcomes } from '../porting/prove.ts'
import {
  assertTimeoutBound,
  buildEffectiveValidationConfig,
  DEFAULT_COMMAND_TIMEOUT_MS,
  validationConfigDigest,
} from '../porting/validation-contract.ts'
import { canonicalJson } from '../proof/digest.ts'
import { isPathInsideOrEqual } from '../queue/job-sheet.ts'
import { loadPortItems, requirePortItem } from '../registry/items.ts'
import { writeJsonAtomic } from '../registry/write.ts'
import {
  loadWorkspace,
  MAX_TIMEOUT_MS,
  repositoryByRole,
  repositoryPath,
  samePath,
  type Workspace,
} from '../workspace/config.ts'
import {
  acceptanceDir,
  freezesFilePath,
  loadFrozenSpec,
  referenceProvenanceOf,
  sha256Hex,
  sourceEquivalenceOf,
  sourceEvidenceDigestOf,
  specFilePath,
  verifyPinnedSourceEvidence,
} from './specification.ts'
import { findAcceptanceSuiteForItem, type LoadedAcceptanceSuite } from './suites.ts'

const RUN_ID_PATTERN = /^[A-Za-z0-9._-]+$/
const EVIDENCE_DIR = 'evidence'

export interface VerifyItemInput {
  workspace?: Workspace | undefined
  registryDir?: string | undefined
  cacheDir?: string | undefined
  itemId: string
  /** Verifier-chosen suite id; omitted means the single suite covering the item. */
  suiteId?: string | undefined
  /** Explicit suite version; omitted means the latest authored version. */
  suiteVersion?: number | undefined
  /** The verifier identity; only a configured verifier identity kind may verify. */
  identity: string | ResolvedIdentity
  runId?: string | undefined
  timeoutMs?: number | undefined
  signal?: AbortSignal | undefined
  now?: (() => Date) | undefined
  env?: NodeJS.ProcessEnv | undefined
  eventLog?: EventLog | undefined
}

export interface VerificationPlan {
  verifyRunId: string
  itemId: string
  verifierIdentityId: string
  criteriaRevision: number
  suiteId: string
  suiteVersion: number
  suiteManifestDigest: string
  suiteScope: AcceptanceSuiteScope
  suiteCaseCount: number
  specRevision: number
  specDigest: string
  sourceEvidence: BehaviourSpecSourceEvidence[]
  sourceEvidenceDigest: string
  worktreePath: string
  portingRunId: string
  branch: string
  baseCommit: string
  headCommit: string
  treeHash: string
  validationConfigDigest: string
  validationConfig: EffectiveValidationConfig
  criterionCoverage: AcceptanceCriterionCoverage[]
  sourceEquivalence: 'not-claimed' | 'inferred-from-specification' | 'observed-from-source'
  validationOnly?: boolean
}

export interface VerificationCaseResult extends AcceptanceCaseResult {}

export interface VerificationResult {
  verifyRunId: string
  itemId: string
  verifierIdentityId: string
  criteriaRevision: number
  suiteId: string
  suiteVersion: number
  suiteManifestDigest: string
  specRevision: number
  specDigest: string
  worktreePath: string
  branch: string
  headCommit: string
  treeHash: string
  outcome: 'passed' | 'failed'
  failReasons: string[]
  cases: VerificationCaseResult[]
  evidence: IndependentAcceptance
  evidencePath: string
  logFolder: string
  item: PortItem
  card: ReturnType<typeof deriveBoardState>
  validationOnly?: boolean
}

interface ResolvedVerification {
  plan: VerificationPlan
  authorization: Authorization
  registryDir: string
  cacheDir: string
  workspace: Workspace
  workspaceRoot: string
  item: PortItem
  proof: ProofRecord
  authoritative: AuthoritativeValidation
  suite: LoadedAcceptanceSuite
  spec: BehaviourSpec
  freeze: BehaviourSpecFreezeRecord
  coverage: AcceptanceCriterionCoverage[]
  sourceEquivalence: 'not-claimed' | 'inferred-from-specification' | 'observed-from-source'
  referenceProvenance: IndependentAcceptance['referenceProvenance']
  worktreePath: string
  sourceExportDir: string | null
  validationConfig: EffectiveValidationConfig
  validationConfigDigest: string
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '-') || 'item'
}

function newVerificationRunId(now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  return `verify-${stamp}-${randomBytes(3).toString('hex')}`
}

function assertRunIdValid(runId: string | undefined): void {
  if (runId === undefined) return
  if (runId.trim() === '' || !RUN_ID_PATTERN.test(runId) || runId.includes('..')) {
    throw new AtlasError({
      code: ATLAS_CODES.usage,
      message: `Invalid verification run id: ${runId}`,
      why: 'a verification run id must contain only letters, digits, dots, hyphens and underscores',
      fix: 'Retry without --run-id or with a safe run id',
      preserved: 'nothing was changed',
    })
  }
}

function git(
  cwd: string,
  args: readonly string[],
): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
  })
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
  }
}

function registryDirOf(input: {
  workspace?: Workspace | undefined
  registryDir?: string | undefined
  cacheDir?: string | undefined
}): string {
  if (input.registryDir !== undefined) return resolve(input.registryDir)
  if (input.workspace !== undefined) return input.workspace.registryDir
  if (input.cacheDir !== undefined) return join(dirname(resolve(input.cacheDir)), 'registry')
  throw new AtlasError({
    code: ATLAS_CODES.usage,
    message: 'Verification needs a workspace, registryDir or cacheDir',
    why: 'no workspace location was given',
    fix: 'Pass a workspace or registry folder, then retry',
    preserved: 'nothing was changed',
  })
}

function cacheDirOf(
  input: { workspace?: Workspace | undefined; cacheDir?: string | undefined },
  registryDir: string,
): string {
  if (input.cacheDir !== undefined) return resolve(input.cacheDir)
  if (input.workspace !== undefined) return input.workspace.cacheDir
  return join(dirname(registryDir), '.atlas')
}

function targetMismatch(
  message: string,
  why: string,
  preserved = 'nothing was changed: no acceptance evidence was recorded',
): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.acceptanceTargetMismatch,
    message,
    why,
    fix: 'Re-prove the current target implementation revision, then run verification again',
    preserved,
  })
}

function verifyAuthorization(input: {
  registryDir: string
  identity: string | ResolvedIdentity
  now?: (() => Date) | undefined
}): Authorization {
  return authorizeAction({
    registryDir: input.registryDir,
    identity: input.identity,
    action: 'verification.run',
    ...(input.now === undefined ? {} : { now: input.now() }),
  })
}

function currentValidationConfig(
  workspace: Workspace,
  authoritative: AuthoritativeValidation,
): { config: EffectiveValidationConfig; digest: string } {
  const contract = workspace.config.porting?.authoritativeImplementation
  if (contract === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.provingValidationConfigMissing,
      message: 'Verification needs the authoritative implementation validation contract',
      why: 'porting.authoritativeImplementation is absent from atlas.config.json, so the validation configuration bound to evidence cannot be checked',
      fix: 'Restore porting.authoritativeImplementation, re-prove under it, then verify',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  const effective = buildEffectiveValidationConfig(contract, {
    testCommand: authoritative.tests.command,
    checkKind: authoritative.tests.checkKind,
    ...(authoritative.tests.timeoutMs === undefined
      ? {}
      : { timeoutMs: authoritative.tests.timeoutMs }),
  })
  const digest = validationConfigDigest(effective)
  if (
    digest !== authoritative.configDigest ||
    canonicalJson(effective) !== canonicalJson(authoritative.config)
  ) {
    throw new AtlasError({
      code: ATLAS_CODES.provingValidationConfigMismatch,
      message:
        'The workspace validation configuration no longer matches the proof-bound configuration',
      why: `workspace effective config digest ${digest} differs from proof config digest ${authoritative.configDigest}; stale validation configuration cannot bind acceptance evidence`,
      fix: 'Restore the validation configuration, or re-prove the item under the current contract, then verify',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  return { config: effective, digest }
}

function assertReferenceBindings(spec: BehaviourSpec, manifest: AcceptanceSuiteManifest): void {
  const pinnedPointers = new Set(spec.sourceEvidence.map((entry) => entry.pointer))
  const check = (
    reference: NonNullable<
      | BehaviourSpec['referenceFixtures'][number]
      | AcceptanceSuiteManifest['cases'][number]['reference']
    >,
    id: string,
    origin: 'specification fixture' | 'suite case',
  ): void => {
    const observedClaim =
      reference.provenance === 'observed-from-source' ||
      reference.equivalenceClaim === 'independently-observed-from-source'
    if (
      (observedClaim || reference.sourceEvidence !== undefined) &&
      (reference.sourceEvidence === undefined || !pinnedPointers.has(reference.sourceEvidence))
    ) {
      throw new AtlasError({
        code: ATLAS_CODES.acceptanceReferenceUnbound,
        message: `Reference ${id} from ${origin} is not bound to a verified pinned source evidence entry`,
        why: `${id}: sourceEvidence ${reference.sourceEvidence ?? '(none)'} does not match any pinned sourceEvidence pointer of the frozen specification (${[...pinnedPointers].join(', ') || '(none)'})`,
        fix: 'Bind the reference to a pointer listed in spec.sourceEvidence, or mark it inferred-from-specification without an observed-source claim',
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
  }
  for (const fixture of spec.referenceFixtures) check(fixture, fixture.id, 'specification fixture')
  for (const testCase of manifest.cases) {
    if (testCase.reference !== undefined) check(testCase.reference, testCase.id, 'suite case')
  }
}

type TreeEntry =
  | { type: 'directory'; mode: number }
  | { type: 'file'; sha256: string; mode: number }
  | { type: 'symlink'; target: string; linkType: 'file' | 'dir' | 'junction' }

interface TreeSnapshot {
  exists: boolean
  entries: Record<string, TreeEntry>
  rootMode?: number | undefined
  error?: string
}

interface FileState {
  digest: string
  mode: number
}

function permissionMode(stat: { mode: number }): number {
  return stat.mode & 0o7777
}

function linkEntry(fullPath: string): TreeEntry {
  const target = readlinkSync(fullPath)
  let targetIsDirectory = false
  try {
    targetIsDirectory = statSync(fullPath).isDirectory()
  } catch {
    targetIsDirectory = target.endsWith('/') || target.endsWith('\\')
  }
  const linkType: 'file' | 'dir' | 'junction' =
    process.platform === 'win32' && targetIsDirectory
      ? 'junction'
      : targetIsDirectory
        ? 'dir'
        : 'file'
  return { type: 'symlink', target, linkType }
}

function snapshotTree(root: string): TreeSnapshot {
  if (!existsSync(root)) return { exists: false, entries: {} }
  const rootStat = lstatSync(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    return {
      exists: true,
      entries: {
        '': rootStat.isSymbolicLink()
          ? linkEntry(root)
          : { type: 'file', sha256: '', mode: permissionMode(rootStat) },
      },
      error: 'root is not a plain directory',
    }
  }
  const entries: Record<string, TreeEntry> = {}
  const walk = (prefix: string): void => {
    const dir = prefix === '' ? root : join(root, ...prefix.split('/'))
    const children = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )
    for (const child of children) {
      if (child.name === '.git') continue
      const rel = prefix === '' ? child.name : `${prefix}/${child.name}`
      const full = join(root, ...rel.split('/'))
      const stat = lstatSync(full)
      if (stat.isSymbolicLink()) {
        entries[rel] = linkEntry(full)
      } else if (stat.isDirectory()) {
        entries[rel] = { type: 'directory', mode: permissionMode(stat) }
        walk(rel)
      } else if (stat.isFile()) {
        entries[rel] = {
          type: 'file',
          sha256: sha256Hex(readFileSync(full)),
          mode: permissionMode(stat),
        }
      }
    }
  }
  walk('')
  return { exists: true, entries, rootMode: permissionMode(rootStat) }
}

function snapshotTreeSafe(root: string): TreeSnapshot {
  try {
    return snapshotTree(root)
  } catch (error) {
    return {
      exists: existsSync(root),
      entries: {},
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function sameTreeEntry(left: TreeEntry | undefined, right: TreeEntry | undefined): boolean {
  if (left === undefined || right === undefined) return left === right
  if (left.type !== right.type) return false
  if (left.type === 'directory') {
    return right.type === 'directory' && left.mode === right.mode
  }
  if (left.type === 'file') {
    return right.type === 'file' && left.sha256 === right.sha256 && left.mode === right.mode
  }
  return (
    right.type === 'symlink' && left.target === right.target && left.linkType === right.linkType
  )
}

function sameTreeSnapshot(left: TreeSnapshot, right: TreeSnapshot): boolean {
  if (left.exists !== right.exists) return false
  if ((left.error ?? '') !== (right.error ?? '')) return false
  if ((left.rootMode ?? null) !== (right.rootMode ?? null)) return false
  const leftKeys = Object.keys(left.entries).sort()
  const rightKeys = Object.keys(right.entries).sort()
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every(
    (key, index) =>
      rightKeys[index] === key && sameTreeEntry(left.entries[key], right.entries[key]),
  )
}

function fileStateOrNull(path: string): FileState | null {
  try {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink() || !stat.isFile()) return null
    return { digest: sha256Hex(readFileSync(path)), mode: permissionMode(stat) }
  } catch {
    return null
  }
}

function sameFileState(left: FileState | null, right: FileState | null): boolean {
  if (left === null || right === null) return left === right
  return left.digest === right.digest && left.mode === right.mode
}

function safeRemovePathNoFollow(path: string): void {
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (stat.isSymbolicLink()) {
    try {
      unlinkSync(path)
    } catch {
      rmdirSync(path)
    }
    return
  }
  if (stat.isDirectory()) {
    for (const child of readdirSync(path)) {
      safeRemovePathNoFollow(join(path, child))
    }
    rmdirSync(path)
    return
  }
  unlinkSync(path)
}

function ensureParentDirectory(path: string): void {
  mkdirSync(dirname(path), { recursive: true })
}

function backupTree(snapshot: TreeSnapshot, sourceRoot: string, backupRoot: string): boolean {
  safeRemovePathNoFollow(backupRoot)
  if (!snapshot.exists || snapshot.error !== undefined) return false
  mkdirSync(backupRoot, { recursive: true })
  const paths = Object.keys(snapshot.entries).sort(
    (a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b),
  )
  for (const path of paths) {
    const entry = snapshot.entries[path]
    if (entry === undefined) continue
    const target = join(backupRoot, ...path.split('/'))
    if (entry.type === 'directory') {
      mkdirSync(target, { recursive: true })
    } else if (entry.type === 'file') {
      ensureParentDirectory(target)
      copyFileSync(join(sourceRoot, ...path.split('/')), target)
      chmodSync(target, entry.mode)
    }
  }
  return true
}

function applyDirectoryModes(root: string, snapshot: TreeSnapshot): void {
  if (snapshot.rootMode !== undefined) {
    try {
      chmodSync(root, snapshot.rootMode)
    } catch {
      // The snapshot comparison after restore reports failures honestly.
    }
  }
  const directories = Object.entries(snapshot.entries)
    .filter(([, entry]) => entry.type === 'directory')
    .sort((a, b) => b[0].split('/').length - a[0].split('/').length)
  for (const [path, entry] of directories) {
    if (entry.type !== 'directory') continue
    try {
      chmodSync(join(root, ...path.split('/')), entry.mode)
    } catch {
      // The snapshot comparison after restore reports failures honestly.
    }
  }
}

function makeDirectoriesWritable(root: string): void {
  if (!existsSync(root)) return
  let stat: ReturnType<typeof lstatSync>
  try {
    stat = lstatSync(root)
  } catch {
    return
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return
  try {
    chmodSync(root, 0o700)
  } catch {
    // Best effort; restore verification catches an unwritable tree.
  }
  let children: string[]
  try {
    children = readdirSync(root)
  } catch {
    return
  }
  for (const child of children) makeDirectoriesWritable(join(root, child))
}

function materializeTree(snapshot: TreeSnapshot, backupRoot: string, destination: string): boolean {
  safeRemovePathNoFollow(destination)
  if (!snapshot.exists || snapshot.error !== undefined) return false
  mkdirSync(destination, { recursive: true })
  const paths = Object.keys(snapshot.entries).sort(
    (a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b),
  )
  for (const path of paths) {
    const entry = snapshot.entries[path]
    if (entry === undefined) continue
    const target = join(destination, ...path.split('/'))
    if (entry.type === 'directory') {
      mkdirSync(target, { recursive: true })
    } else if (entry.type === 'file') {
      ensureParentDirectory(target)
      copyFileSync(join(backupRoot, ...path.split('/')), target)
      chmodSync(target, entry.mode)
    } else {
      ensureParentDirectory(target)
      symlinkSync(entry.target, target, entry.linkType)
    }
  }
  applyDirectoryModes(destination, snapshot)
  return true
}

function restoreTreeFromBackup(root: string, snapshot: TreeSnapshot, backupRoot: string): boolean {
  try {
    if (!snapshot.exists) {
      safeRemovePathNoFollow(root)
      return !existsSync(root)
    }
    if (snapshot.error !== undefined || !existsSync(backupRoot)) return false
    if (!existsSync(root)) mkdirSync(root, { recursive: true })
    makeDirectoriesWritable(root)
    const current = snapshotTree(root)
    if (current.error !== undefined) {
      safeRemovePathNoFollow(root)
      mkdirSync(root, { recursive: true })
    }
    const currentSnapshot = snapshotTree(root)
    const originalKeys = new Set(Object.keys(snapshot.entries))
    const extraKeys = Object.keys(currentSnapshot.entries)
      .filter((key) => {
        const original = snapshot.entries[key]
        return original === undefined || original.type !== currentSnapshot.entries[key]?.type
      })
      .sort((a, b) => b.split('/').length - a.split('/').length || b.length - a.length)
    for (const key of extraKeys) {
      safeRemovePathNoFollow(join(root, ...key.split('/')))
    }
    const originalPaths = [...originalKeys].sort(
      (a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b),
    )
    for (const path of originalPaths) {
      const entry = snapshot.entries[path]
      if (entry === undefined) continue
      const target = join(root, ...path.split('/'))
      let existing: ReturnType<typeof lstatSync> | null = null
      try {
        existing = lstatSync(target)
      } catch {
        existing = null
      }
      if (entry.type === 'directory') {
        if (existing !== null && (existing.isSymbolicLink() || !existing.isDirectory())) {
          safeRemovePathNoFollow(target)
        }
        mkdirSync(target, { recursive: true })
      } else if (entry.type === 'file') {
        if (existing !== null && (existing.isSymbolicLink() || !existing.isFile())) {
          safeRemovePathNoFollow(target)
        } else if (existing !== null) {
          try {
            chmodSync(target, 0o600)
          } catch {
            // The verification below reports a file that cannot be restored.
          }
        }
        ensureParentDirectory(target)
        copyFileSync(join(backupRoot, ...path.split('/')), target)
        chmodSync(target, entry.mode)
      } else {
        if (existing !== null) safeRemovePathNoFollow(target)
        ensureParentDirectory(target)
        symlinkSync(entry.target, target, entry.linkType)
      }
    }
    applyDirectoryModes(root, snapshot)
    return sameTreeSnapshot(snapshot, snapshotTree(root))
  } catch {
    return false
  }
}

function restoreConfigFile(path: string, bytes: Buffer, mode: number): boolean {
  try {
    const temporary = `${path}.atlas-restore.${randomBytes(4).toString('hex')}`
    writeFileSync(temporary, bytes)
    if (existsSync(path)) {
      try {
        chmodSync(path, 0o600)
      } catch {
        // Rename below is still attempted and reports failure honestly.
      }
    }
    renameSync(temporary, path)
    chmodSync(path, mode)
    return true
  } catch {
    return false
  }
}

const ALLOWED_CASE_ENV = new Set([
  'path',
  'pathext',
  'systemroot',
  'systemdrive',
  'windir',
  'comspec',
  'temp',
  'tmp',
  'tmpdir',
  'home',
  'userprofile',
  'username',
  'lang',
  'lc_all',
  'lc_ctype',
  'os',
])

function sanitizedCaseEnv(
  source: NodeJS.ProcessEnv,
  extra: Record<string, string>,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue
    if (ALLOWED_CASE_ENV.has(key.toLowerCase())) sanitized[key] = value
  }
  for (const [key, value] of Object.entries(extra)) sanitized[key] = value
  return sanitized
}

function secureWriteLog(runFolder: string, logPath: string, bytes: Buffer): void {
  let folderStat: ReturnType<typeof lstatSync>
  try {
    folderStat = lstatSync(runFolder)
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceLogConflict,
      message: 'The verification run folder could not be trusted for log writing',
      why: error instanceof Error ? error.message : String(error),
      fix: 'Retry verification; do not alter the run folder during a case',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  if (!folderStat.isDirectory() || folderStat.isSymbolicLink()) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceLogConflict,
      message: 'The verification run folder was replaced during verification',
      why: `${runFolder} is not a plain directory owned by the verifier`,
      fix: 'Retry verification without tampering with the run folder',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  let existing = true
  try {
    lstatSync(logPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') existing = false
    else throw error
  }
  if (existing) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceLogConflict,
      message: 'An acceptance case log path already exists or is a symlink',
      why: `${logPath} exists before the verifier writes the case log; refusing to follow a pre-created path or symlink`,
      fix: 'Do not pre-create verifier log paths or symlinks; retry verification',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  let fd: number
  try {
    fd = openSync(logPath, 'wx')
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceLogConflict,
      message: 'The acceptance case log could not be created exclusively',
      why: error instanceof Error ? error.message : String(error),
      fix: 'Do not pre-create verifier log paths or symlinks; retry verification',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  try {
    writeSync(fd, bytes)
  } finally {
    closeSync(fd)
  }
}

function resolveVerification(input: VerifyItemInput): ResolvedVerification {
  assertRunIdValid(input.runId)
  assertTimeoutBound(input.timeoutMs, '--timeout')
  if (input.timeoutMs !== undefined && input.timeoutMs > MAX_TIMEOUT_MS) {
    throw new AtlasError({
      code: ATLAS_CODES.usage,
      message: 'Verification timeout is outside the allowed bound',
      why: `got ${input.timeoutMs}`,
      fix: `Use a positive timeout no greater than ${MAX_TIMEOUT_MS}`,
      preserved: 'nothing was changed',
    })
  }
  const registryDir = registryDirOf(input)
  const cacheDir = cacheDirOf(input, registryDir)
  const workspaceRoot = input.workspace?.root ?? dirname(registryDir)
  const workspace = input.workspace ?? loadWorkspace(workspaceRoot)
  const authorization = verifyAuthorization({
    registryDir,
    identity: input.identity,
    ...(input.now === undefined ? {} : { now: input.now }),
  })
  if (authorization.identityKind !== 'verifier') {
    throw new AtlasError({
      code: ATLAS_CODES.verifierRequired,
      message: `Independent verification requires a verifier identity, not ${authorization.identityId}`,
      why: 'only a configured verifier identity may run independent acceptance verification',
      fix: 'Add or select a verifier identity and present its credential',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  const validationSimulation = authorization.validationOnly === true
  const item = requirePortItem(registryDir, input.itemId)
  const criteria = item.criteria
  if (criteria === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceScopeUnapproved,
      message: `Item ${input.itemId} has no approved criteria for independent verification`,
      why: 'independent acceptance coverage derives from the approved criteria revisions',
      fix: 'Approve the item criteria first, then author and freeze the specification and suite',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  const gate = criteriaGate(criteria, { validation: validationSimulation })
  if (!gate.passes) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceScopeUnapproved,
      message: `Criteria revision ${criteria.revision} for ${input.itemId} has not passed the approval gate`,
      why: gate.blockers.join('; '),
      fix: 'Approve the current criteria revision and disposition advisor notes, then verify',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  const proof = item.proof
  if (proof === undefined || proof.authoritativeValidation === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationImplementationEvidenceMissing,
      message: `Item ${input.itemId} has no bound implementation evidence to verify`,
      why:
        proof === undefined
          ? 'no proof record is recorded; independent acceptance binds to an existing implementation revision'
          : 'the proof carries no authoritativeValidation binding, so there is no target implementation revision or validation configuration to bind acceptance evidence to',
      fix: 'Run atlas run prove as the assignment holder first, then run atlas run verify as a verifier identity',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  if (validationSimulation) {
    if (item.validationOnly !== true && proof.validationOnly !== true) {
      throw new AtlasError({
        code: ATLAS_CODES.verificationImplementationEvidenceMissing,
        message: `Item ${input.itemId} has no validation-only simulation proof to verify`,
        why: 'a validation-classified workspace verifies only validation-only simulated proof; production proof evidence stays untouched until verified in a production-classified workspace',
        fix: 'Prove the item in the validation workspace as a validation identity, or verify in a production-classified workspace as a verifier',
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
  } else {
    const qualificationBlockers = registryProofAssessment(registryDir, item).blockers
    if (
      proof.qualification === undefined ||
      proof.qualification.policy !== 'both-evidence-required' ||
      proof.qualification.writtenBy !== 'atlas' ||
      qualificationBlockers.length > 0
    ) {
      throw new AtlasError({
        code: ATLAS_CODES.verificationImplementationEvidenceMissing,
        message: `Item ${input.itemId} has no product-qualified implementation proof to verify`,
        why: `independent acceptance binds only to a product-written proof carrying an authenticated both-evidence qualification; ${qualificationBlockers.length > 0 ? qualificationBlockers.join('; ') : 'unmarked or legacy-trusted records cannot be verified under current policy'}`,
        fix: 'Run atlas run prove as the assignment holder to produce a product-written implementation proof, then verify',
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
  }
  const authoritative = proof.authoritativeValidation
  const validation = currentValidationConfig(workspace, authoritative)

  // Frozen specification and pinned source evidence.
  const frozen = loadFrozenSpec(registryDir, item.id, criteria.revision)
  if (frozen === null) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecNotFrozen,
      message: `Item ${item.id} has no frozen behavioural specification for criteria revision ${criteria.revision}`,
      why: 'expected behaviour must be frozen from the approved criteria and pinned source evidence before independent verification',
      fix: 'Author the behavioural specification as a verifier, have the owner approve it, then freeze it before verifying',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  const { freeze, spec } = frozen
  if (
    spec.criteriaRevision !== criteria.revision ||
    freeze.criteriaRevision !== criteria.revision
  ) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecStale,
      message: `Frozen specification for ${item.id} targets criteria revision ${spec.criteriaRevision}, not current revision ${criteria.revision}`,
      why: 'the frozen expected behaviour does not match the approved criteria revision being verified',
      fix: 'Author, approve and freeze a new specification revision for the current criteria revision',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  if (
    freeze.frozenBy.identityKind !== 'verifier' ||
    (!validationSimulation && freeze.frozenBy.validationOnly === true) ||
    (validationSimulation &&
      freeze.frozenBy.validationOnly === true &&
      freeze.frozenBy.workspaceClassification !== 'validation')
  ) {
    throw new AtlasError({
      code: ATLAS_CODES.verifierRequired,
      message: `Specification v${freeze.specRevision} was not frozen by a verifier identity`,
      why: `frozenBy identity kind is ${freeze.frozenBy.identityKind}`,
      fix: 'Freeze the approved specification as a verifier identity',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  if (spec.approval === undefined || spec.approval.revision !== spec.revision) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecNotApproved,
      message: `Specification v${spec.revision} for ${item.id} is not owner-approved`,
      why: 'the specification must be owner-approved before it can be frozen or verified',
      fix: 'Have the owner approve the specification revision, then freeze it',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  const approvalRefusal = gateRecordRefusalReason(
    spec.approval.gateRecord,
    'behavioural specification approval',
    { validation: validationSimulation },
  )
  if (approvalRefusal !== undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecNotApproved,
      message: `Specification v${spec.revision} approval is not production owner authorization`,
      why: approvalRefusal,
      fix: 'Have the human owner approve the specification revision',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  for (const decision of spec.materialDecisions) {
    if (decision.approval === undefined) {
      throw new AtlasError({
        code: ATLAS_CODES.verificationSpecNotApproved,
        message: `Material business decision ${decision.id} has no owner approval`,
        why: 'material business decisions require explicit owner approval',
        fix: 'Have the owner approve the specification revision and its material decisions',
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
    const refusal = gateRecordRefusalReason(
      decision.approval.gateRecord,
      `material business decision ${decision.id} approval`,
      { validation: validationSimulation },
    )
    if (refusal !== undefined) {
      throw new AtlasError({
        code: ATLAS_CODES.verificationSpecNotApproved,
        message: `Material business decision ${decision.id} approval is not production owner authorization`,
        why: refusal,
        fix: 'Have the human owner approve the specification revision',
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
  }
  if (spec.escalations.some((entry) => entry.status !== 'resolved')) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecEscalated,
      message: `Specification v${spec.revision} for ${item.id} has unresolved escalations`,
      why: spec.escalations
        .filter((entry) => entry.status !== 'resolved')
        .map((entry) => `${entry.id} (${entry.kind}): ${entry.description}`)
        .join('; '),
      fix: 'Resolve ambiguous behaviour, conflicting evidence and intentional deviations with the owner before verifying',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  if (freeze.sourceEvidenceDigest !== sourceEvidenceDigestOf(spec.sourceEvidence)) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecTampered,
      message: `Frozen specification v${spec.revision} source evidence digest does not match its entries`,
      why: `frozen ${freeze.sourceEvidenceDigest}, current ${sourceEvidenceDigestOf(spec.sourceEvidence)}`,
      fix: 'Restore the frozen specification revision, or author and freeze a new revision',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  const expectedIds = new Set(spec.expectedBehaviours.map((entry) => entry.criterionId))
  const missingExpected = criteria.entries
    .map((entry) => entry.id)
    .filter((criterionId) => !expectedIds.has(criterionId))
  if (missingExpected.length > 0) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecInvalid,
      message: `Frozen specification v${spec.revision} does not state expected behaviour for every approved criterion`,
      why: `missing expected behaviour for: ${missingExpected.join(', ')}`,
      fix: 'Author, approve and freeze a specification covering every approved criterion',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  const verifiedSource = verifyPinnedSourceEvidence({
    workspace,
    entries: spec.sourceEvidence,
  })

  // Suite resolution, integrity and approved scope/criteria coverage.
  const suite = findAcceptanceSuiteForItem(registryDir, item.id, input.suiteId, input.suiteVersion)
  const manifest: AcceptanceSuiteManifest = suite.manifest
  assertReferenceBindings(spec, manifest)
  const primaryScope = manifest.scope.items.find((entry) => entry.itemId === item.id)
  if (primaryScope === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceScopeUnapproved,
      message: `Acceptance suite ${manifest.suiteId} v${manifest.version} does not cover ${item.id}`,
      why: `suite scope names ${manifest.scope.items.map((entry) => entry.itemId).join(', ')}`,
      fix: `Author a suite version whose scope includes ${item.id} at criteria revision ${criteria.revision}`,
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  if (primaryScope.criteriaRevision !== criteria.revision) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceScopeUnapproved,
      message: `Acceptance suite ${manifest.suiteId} v${manifest.version} targets criteria revision ${primaryScope.criteriaRevision} for ${item.id}, not current revision ${criteria.revision}`,
      why: 'a suite version is bound to the approved criteria revision it was authored against; a criteria change requires a new suite version',
      fix: `Author a new suite version for criteria revision ${criteria.revision} as the verifier`,
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  const allItems = new Map(loadPortItems(registryDir).map((candidate) => [candidate.id, candidate]))
  const coverageItems: Array<{ item: PortItem; scope: (typeof manifest.scope.items)[number] }> = []
  for (const scope of manifest.scope.items) {
    const scopedItem = allItems.get(scope.itemId)
    if (scopedItem === undefined) {
      throw new AtlasError({
        code: ATLAS_CODES.acceptanceScopeUnapproved,
        message: `Acceptance suite ${manifest.suiteId} v${manifest.version} names unknown item ${scope.itemId}`,
        why: `registry items contains no ${scope.itemId}`,
        fix: 'Correct the suite scope as the verifier and author a new version',
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
    if (
      scopedItem.criteria === undefined ||
      scopedItem.criteria.revision !== scope.criteriaRevision
    ) {
      throw new AtlasError({
        code: ATLAS_CODES.acceptanceScopeUnapproved,
        message: `Acceptance suite ${manifest.suiteId} v${manifest.version} targets criteria revision ${scope.criteriaRevision} for ${scope.itemId}, but the current revision is ${scopedItem.criteria?.revision ?? '(none)'}`,
        why: 'suite scope must match the approved criteria revisions of every unit it covers',
        fix: `Author a new suite version against the current criteria revisions`,
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
    const scopeGate = criteriaGate(scopedItem.criteria, { validation: validationSimulation })
    if (!scopeGate.passes) {
      throw new AtlasError({
        code: ATLAS_CODES.acceptanceScopeUnapproved,
        message: `Criteria revision ${scopedItem.criteria.revision} for ${scope.itemId} has not passed the approval gate`,
        why: scopeGate.blockers.join('; '),
        fix: 'Approve the current criteria revision for every item in the suite scope, then verify',
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
    coverageItems.push({ item: scopedItem, scope })
  }
  for (const { item: scopedItem, scope } of coverageItems) {
    const criterionIds = new Set(scopedItem.criteria?.entries.map((entry) => entry.id) ?? [])
    for (const ref of manifest.cases.flatMap((entry) => entry.criterionRefs)) {
      if (ref.itemId !== scope.itemId) continue
      if (!criterionIds.has(ref.criterionId)) {
        throw new AtlasError({
          code: ATLAS_CODES.acceptanceCoverageMissing,
          message: `Acceptance case traces to criterion ${ref.criterionId}, which is not in ${scope.itemId} criteria revision ${scope.criteriaRevision}`,
          why: `approved criteria: ${[...criterionIds].join(', ')}`,
          fix: 'Correct the case criterion traceability and author a new suite version as the verifier',
          preserved: 'nothing was changed: no acceptance evidence was recorded',
        })
      }
    }
  }
  const coverage: AcceptanceCriterionCoverage[] = []
  for (const { item: scopedItem, scope } of coverageItems) {
    for (const criterion of scopedItem.criteria?.entries ?? []) {
      const matchingCases = manifest.cases
        .filter((entry) =>
          entry.criterionRefs.some(
            (ref) => ref.itemId === scope.itemId && ref.criterionId === criterion.id,
          ),
        )
        .map((entry) => entry.id)
      coverage.push({
        itemId: scope.itemId,
        criterionId: criterion.id,
        criteriaRevision: scope.criteriaRevision,
        caseIds: matchingCases,
        covered: matchingCases.length > 0,
      })
    }
  }
  const uncovered = coverage.filter((entry) => !entry.covered)
  if (uncovered.length > 0) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceCoverageMissing,
      message: `Independent acceptance suite ${manifest.suiteId} v${manifest.version} has no case covering ${uncovered.length} approved criterion(s)`,
      why: uncovered
        .map((entry) => `${entry.itemId}:${entry.criterionId} (revision ${entry.criteriaRevision})`)
        .join('; '),
      fix: 'Add acceptance cases with explicit criterion traceability, author a new suite version, then retry',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }

  // Target implementation worktree resolution: exact canonical worktree for
  // the proof-bound porting run, git branch and HEAD matching the proof, and
  // a recomputed tree hash equal to the proof binding.
  const candidate = scanPortingOutcomes(cacheDir, item.id, { validationOnly: validationSimulation })
  if (candidate === null) {
    throw new AtlasError({
      code: ATLAS_CODES.provingNoPortingOutcome,
      message: `Item ${item.id} has no successful porting outcome to verify`,
      why: `no outcome.json under ${join(cacheDir, 'runs')} records a succeeded run for ${item.id}`,
      fix: 'Port the item first (atlas run port), then re-prove and verify',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  const outcome = candidate.record
  if (
    candidate.folder !== authoritative.implementationRevision.portingRunId ||
    outcome.runId !== authoritative.implementationRevision.portingRunId
  ) {
    throw targetMismatch(
      `The latest porting outcome ${candidate.folder} is not the revision bound to the item proof`,
      `proof binds porting run ${authoritative.implementationRevision.portingRunId}, latest outcome folder is ${candidate.folder}; re-prove the current implementation before verifying`,
    )
  }
  const worktreePath = resolve(outcome.worktreePath)
  const expectedWorktree = resolve(
    join(cacheDir, 'port-worktrees', `${sanitize(item.id)}-${candidate.folder}`),
  )
  if (!samePath(worktreePath, expectedWorktree)) {
    throw targetMismatch(
      `The recorded worktree ${worktreePath} is not the canonical ${expectedWorktree} for run ${candidate.folder}`,
      'the porting outcome worktree path does not match the canonical port-worktree folder',
    )
  }
  if (!existsSync(worktreePath)) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationWorktreeMissing,
      message: `The porting worktree for item ${item.id} is missing: ${worktreePath}`,
      why: `porting run ${outcome.runId} recorded this worktree, but it no longer exists`,
      fix: 'Re-run the porting execution and prove the item, then verify',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  const sourcePath = repositoryPath(workspace, repositoryByRole(workspace.config, 'source'))
  if (isPathInsideOrEqual(worktreePath, sourcePath)) {
    throw targetMismatch(
      `The porting worktree ${worktreePath} sits inside the pinned source ${sourcePath}`,
      'verification never reads or executes inside the source checkout',
    )
  }
  const toplevel = git(worktreePath, ['rev-parse', '--show-toplevel'])
  if (!toplevel.ok || !samePath(toplevel.stdout, worktreePath)) {
    throw targetMismatch(
      `The recorded worktree ${worktreePath} is not a git worktree root`,
      `git rev-parse --show-toplevel returned ${toplevel.stdout || '(nothing)'}`,
    )
  }
  const head = git(worktreePath, ['rev-parse', 'HEAD'])
  if (!head.ok || head.stdout === '') {
    throw targetMismatch(
      `The porting worktree ${worktreePath} has no HEAD commit`,
      head.stderr === '' ? 'git rev-parse HEAD returned nothing' : head.stderr,
    )
  }
  const branchNow = git(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (!branchNow.ok || branchNow.stdout !== authoritative.implementationRevision.branch) {
    throw targetMismatch(
      `The worktree branch ${branchNow.ok ? branchNow.stdout : '(unreadable)'} does not match the proof-bound branch ${authoritative.implementationRevision.branch}`,
      'independent acceptance binds to the exact target revision the proof names',
    )
  }
  if (head.stdout !== authoritative.implementationRevision.headCommit) {
    throw targetMismatch(
      `The worktree HEAD ${head.stdout} does not match the proof-bound head ${authoritative.implementationRevision.headCommit}`,
      'the target implementation moved after proving; re-prove the current revision before verifying',
    )
  }
  const baseVerify = git(worktreePath, [
    'rev-parse',
    '--verify',
    `${authoritative.implementationRevision.baseCommit}^{commit}`,
  ])
  if (!baseVerify.ok) {
    throw targetMismatch(
      `The proof-bound base commit ${authoritative.implementationRevision.baseCommit} does not exist in the worktree`,
      'the worktree history no longer contains the base the proof bound',
    )
  }
  const treeHash = computeTreeHash(
    worktreePath,
    authoritative.implementationRevision.baseCommit,
    new Map(),
  )
  if (treeHash !== authoritative.implementationRevision.treeHash) {
    throw targetMismatch(
      `The porting worktree tree ${treeHash} does not match the proof-bound tree ${authoritative.implementationRevision.treeHash}`,
      'the target implementation content changed after proving; re-prove the current tree before verifying',
    )
  }
  const referenceProvenance = [
    ...spec.referenceFixtures.map((fixture) => ({
      origin: 'specification' as const,
      id: fixture.id,
      provenance: fixture.provenance,
      ...(fixture.equivalenceClaim === undefined
        ? {}
        : { equivalenceClaim: fixture.equivalenceClaim }),
      ...(fixture.sourceEvidence === undefined ? {} : { sourceEvidence: fixture.sourceEvidence }),
    })),
    ...manifest.cases.flatMap((entry) =>
      entry.reference === undefined
        ? []
        : [
            {
              origin: 'case' as const,
              id: entry.id,
              provenance: entry.reference.provenance,
              ...(entry.reference.equivalenceClaim === undefined
                ? {}
                : { equivalenceClaim: entry.reference.equivalenceClaim }),
              ...(entry.reference.sourceEvidence === undefined
                ? {}
                : { sourceEvidence: entry.reference.sourceEvidence }),
            },
          ],
    ),
  ]
  const sourceEquivalence = sourceEquivalenceOf(referenceProvenance)
  const verifyRunId = input.runId ?? newVerificationRunId((input.now ?? (() => new Date()))())
  const evidencePath = join(acceptanceDir(registryDir), EVIDENCE_DIR, `${verifyRunId}.json`)
  if (existsSync(evidencePath)) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceEvidenceExists,
      message: `Acceptance evidence ${verifyRunId} already exists`,
      why: `${evidencePath} is recorded; existing evidence is preserved and never overwritten`,
      fix: 'Retry without --run-id or with a fresh verification run id',
      preserved: 'the existing evidence is unchanged',
    })
  }
  const plan: VerificationPlan = {
    verifyRunId,
    itemId: item.id,
    verifierIdentityId: authorization.identityId,
    criteriaRevision: criteria.revision,
    suiteId: manifest.suiteId,
    suiteVersion: manifest.version,
    suiteManifestDigest: suite.manifestDigest,
    suiteScope: manifest.scope,
    suiteCaseCount: manifest.cases.length,
    specRevision: spec.revision,
    specDigest: freeze.specDigest,
    sourceEvidence: spec.sourceEvidence,
    sourceEvidenceDigest: freeze.sourceEvidenceDigest,
    worktreePath,
    portingRunId: outcome.runId,
    branch: outcome.branch,
    baseCommit: outcome.baseCommit,
    headCommit: head.stdout,
    treeHash,
    validationConfigDigest: validation.digest,
    validationConfig: validation.config,
    criterionCoverage: coverage,
    sourceEquivalence,
    ...(validationSimulation ? { validationOnly: true } : {}),
  }
  return {
    plan,
    authorization,
    registryDir,
    cacheDir,
    workspace,
    workspaceRoot,
    item,
    proof,
    authoritative,
    suite,
    spec,
    freeze,
    coverage,
    sourceEquivalence,
    referenceProvenance,
    worktreePath,
    sourceExportDir: verifiedSource.exportDir,
    validationConfig: validation.config,
    validationConfigDigest: validation.digest,
  }
}

/** Dry-run verification plan: reads only, runs nothing, writes nothing. */
export function planVerification(input: VerifyItemInput): VerificationPlan {
  return resolveVerification(input).plan
}

function expandCommand(
  command: readonly string[],
  suiteSnapshotDir: string,
  suiteSnapshotFilesDir: string,
): string[] {
  return command.map((part) =>
    part.replaceAll('{suite}', suiteSnapshotDir).replaceAll('{suiteFiles}', suiteSnapshotFilesDir),
  )
}

function normalizeReferenceText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\n+$/, '')
}

function workspaceRelativePath(workspaceRoot: string, absolutePath: string): string {
  return relative(workspaceRoot, absolutePath).split(sep).join('/')
}

function caseLogName(caseId: string): string {
  return `case-${caseId.replace(/[^A-Za-z0-9._-]+/g, '-')}.log`
}

/**
 * Independent acceptance verification task (D46). Runs the verifier-owned
 * suite cases in a disposable sandbox copy of the proof-bound target
 * worktree (never in the production implementation worktree or the pinned
 * source), records actual case results and provenance, binds the evidence to
 * scope, criteria revisions, frozen specification, pinned source evidence,
 * suite version and hashes, target revision and validation configuration, and
 * records it through the verifier-only board write.
 */
export async function verifyItem(input: VerifyItemInput): Promise<VerificationResult> {
  const resolved = resolveVerification(input)
  const {
    plan,
    authorization,
    registryDir,
    cacheDir,
    workspace,
    workspaceRoot,
    authoritative,
    suite,
    spec,
    freeze,
    coverage,
    sourceEquivalence,
    referenceProvenance,
    worktreePath,
    sourceExportDir,
    validationConfig,
    validationConfigDigest: configDigest,
  } = resolved
  const now = input.now ?? (() => new Date())
  const env = input.env ?? process.env
  const manifest = suite.manifest
  const runFolder = join(cacheDir, 'acceptance', plan.verifyRunId)
  const sandboxPath = join(runFolder, 'target-snapshot')
  const suiteSnapshotRoot = join(runFolder, 'suite-snapshots')
  const specSnapshotPath = join(runFolder, 'spec-snapshot.json')
  const freezeSnapshotPath = join(runFolder, 'freeze-snapshot.json')
  // Preflight every case binary before creating any run folder or log.
  for (const testCase of manifest.cases) {
    const expanded = expandCommand(
      testCase.command,
      join(suiteSnapshotRoot, testCase.id),
      join(suiteSnapshotRoot, testCase.id, 'files'),
    )
    if (resolveExecutable(expanded[0] as string, { path: env.PATH ?? env.Path }) === null) {
      throw new AtlasError({
        code: ATLAS_CODES.acceptanceCommandMissing,
        message: `Acceptance case ${testCase.id} binary ${expanded[0] as string} was not found on PATH`,
        why: 'acceptance cases run argv directly with no shell, and a missing binary produces no exit code or output to record',
        fix: 'Install the named tool, or correct the suite case command, then author a new suite version',
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
  }
  mkdirSync(cacheDir, { recursive: true })
  if (existsSync(runFolder)) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceEvidenceExists,
      message: `Verification run folder ${plan.verifyRunId} already exists`,
      why: `${runFolder} is already present; verification never writes into or deletes an existing run folder`,
      fix: 'Use a fresh verify run id, or move the stale run folder out of .atlas/acceptance before verifying again',
      preserved:
        'nothing was changed: the existing run folder was left untouched and no acceptance evidence was recorded',
    })
  }
  let backupRoot = ''
  let runFolderCreated = false
  let keepRunFolder = false
  try {
    backupRoot = mkdtempSync(join(cacheDir, '.verify-protect-'))
    const pristinePath = join(backupRoot, 'target-pristine')
    const registryBackup = join(backupRoot, 'registry')
    const sourceExportBackup = join(backupRoot, 'source-export')
    const liveSourceBackup = join(backupRoot, 'live-source')
    const itemFile = join(registryDir, 'items', `${plan.itemId}.json`)
    const liveSourcePath = repositoryPath(workspace, repositoryByRole(workspace.config, 'source'))
    const specFile = specFilePath(registryDir, plan.itemId, spec.revision)
    const freezeFile = freezesFilePath(registryDir, plan.itemId)
    const configBytesBefore = existsSync(workspace.configPath)
      ? readFileSync(workspace.configPath)
      : null
    const protectedBefore = {
      config: fileStateOrNull(workspace.configPath),
      item: fileStateOrNull(itemFile),
      spec: fileStateOrNull(specFile),
      freeze: fileStateOrNull(freezeFile),
      registry: snapshotTreeSafe(registryDir),
      suiteVersion: snapshotTreeSafe(suite.versionDir),
      exportSnapshot:
        sourceExportDir === null
          ? { exists: false, entries: {} }
          : snapshotTreeSafe(sourceExportDir),
      liveSourceSnapshot: snapshotTreeSafe(liveSourcePath),
      worktreeSnapshot: snapshotTreeSafe(worktreePath),
    }
    if (
      !protectedBefore.worktreeSnapshot.exists ||
      protectedBefore.worktreeSnapshot.error !== undefined
    ) {
      throw new AtlasError({
        code: ATLAS_CODES.verificationTreeChanged,
        message: 'The production implementation worktree could not be snapshotted for verification',
        why:
          protectedBefore.worktreeSnapshot.error ??
          `${worktreePath} does not exist as a plain directory`,
        fix: 'Restore the porting worktree to the proof-bound revision, then verify again',
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
    if (!backupTree(protectedBefore.worktreeSnapshot, worktreePath, pristinePath)) {
      throw new AtlasError({
        code: ATLAS_CODES.verificationTreeChanged,
        message: 'The production implementation worktree could not be backed up for verification',
        why: 'the full tree snapshot could not be copied to the protected backup',
        fix: 'Restore the porting worktree to the proof-bound revision, then verify again',
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
    if (protectedBefore.registry.exists) {
      backupTree(protectedBefore.registry, registryDir, registryBackup)
    }
    if (sourceExportDir !== null && protectedBefore.exportSnapshot.exists) {
      backupTree(protectedBefore.exportSnapshot, sourceExportDir, sourceExportBackup)
    }
    if (protectedBefore.liveSourceSnapshot.exists) {
      backupTree(protectedBefore.liveSourceSnapshot, liveSourcePath, liveSourceBackup)
    }
    mkdirSync(runFolder, { recursive: true })
    runFolderCreated = true
    if (!materializeTree(protectedBefore.worktreeSnapshot, pristinePath, sandboxPath)) {
      throw new AtlasError({
        code: ATLAS_CODES.verificationTreeChanged,
        message: 'The disposable verification sandbox could not be created',
        why: 'the pristine worktree snapshot could not be materialized',
        fix: 'Retry verification; no evidence was recorded',
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
    safeRemovePathNoFollow(suiteSnapshotRoot)
    mkdirSync(suiteSnapshotRoot, { recursive: true })
    writeFileSync(
      specSnapshotPath,
      `${JSON.stringify(spec, null, 2)}
`,
      'utf8',
    )
    writeFileSync(
      freezeSnapshotPath,
      `${JSON.stringify(freeze, null, 2)}
`,
      'utf8',
    )
    const startedAt = now().toISOString()
    const cases: VerificationCaseResult[] = []
    const failureReasons: string[] = []
    let executionError: unknown = null
    try {
      for (const testCase of manifest.cases) {
        const caseSuiteSnapshotDir = join(suiteSnapshotRoot, testCase.id)
        const caseSuiteSnapshotFilesDir = join(caseSuiteSnapshotDir, 'files')
        rmSync(caseSuiteSnapshotDir, { recursive: true, force: true })
        cpSync(suite.versionDir, caseSuiteSnapshotDir, { recursive: true })
        const expanded = expandCommand(
          testCase.command,
          caseSuiteSnapshotDir,
          caseSuiteSnapshotFilesDir,
        )
        if (input.signal?.aborted === true) {
          throw new AtlasError({
            code: ATLAS_CODES.runCancelled,
            message: `Verifying item ${plan.itemId} was cancelled before every case ran`,
            why: 'the abort signal was set',
            fix: 'Retry without cancelling',
            preserved: 'nothing was changed: no acceptance evidence was recorded',
          })
        }
        const caseStartedAt = now().toISOString()
        const caseStartMs = Date.now()
        const timeoutMs = input.timeoutMs ?? testCase.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
        const commandEnv = sanitizedCaseEnv(env, {
          ATLAS_TARGET_PATH: sandboxPath,
          ATLAS_SUITE_PATH: caseSuiteSnapshotDir,
          ATLAS_SUITE_FILES: caseSuiteSnapshotFilesDir,
          ATLAS_SPEC_PATH: specSnapshotPath,
        })
        let exitCode: number
        let stdout = ''
        let stderr = ''
        try {
          const ran = await runCommand(expanded[0] as string, expanded.slice(1), {
            cwd: sandboxPath,
            env: commandEnv,
            timeoutMs,
            ...(input.signal === undefined ? {} : { signal: input.signal }),
          })
          exitCode = ran.code
          stdout = ran.stdout
          stderr = ran.stderr
        } catch (error) {
          if (error instanceof ExecutableNotFoundError) {
            throw new AtlasError({
              code: ATLAS_CODES.acceptanceCommandMissing,
              message: `Acceptance case ${testCase.id} binary ${expanded[0] as string} was not found on PATH`,
              why: error.message,
              fix: 'Install the named tool, or correct the suite case command, then author a new suite version',
              preserved: 'nothing was changed: no acceptance evidence was recorded',
            })
          }
          if (
            error instanceof AtlasError &&
            (error.code === ATLAS_CODES.runCancelled ||
              error.code === ATLAS_CODES.toolTimeout ||
              error.code === ATLAS_CODES.outputLimit)
          ) {
            throw new AtlasError({
              code: ATLAS_CODES.acceptanceRunStopped,
              message: `Acceptance case ${testCase.id} did not finish cleanly`,
              why: error.message,
              fix: 'Fix the timeout, abort or output limit, then run verification again',
              preserved: 'nothing was changed: no acceptance evidence was recorded',
            })
          }
          throw new AtlasError({
            code: ATLAS_CODES.acceptanceRunUnavailable,
            message: `Acceptance case ${testCase.id} could not be spawned`,
            why: error instanceof Error ? error.message : String(error),
            fix: 'Check the suite case command argv and its binary on PATH, then retry',
            preserved: 'nothing was changed: no acceptance evidence was recorded',
          })
        }
        const caseEndedAt = now().toISOString()
        const durationMs = Math.max(0, Date.now() - caseStartMs)
        const combinedOutput = `${stdout}${stderr}`
        const outputDigest = sha256Hex(Buffer.from(combinedOutput, 'utf8'))
        let outputMatchedReference: boolean | null = null
        const failReasons: string[] = []
        if (testCase.expectedExitCode !== undefined && exitCode !== testCase.expectedExitCode) {
          failReasons.push(`expected exit ${testCase.expectedExitCode}, got ${exitCode}`)
        }
        if (testCase.reference !== undefined) {
          outputMatchedReference =
            normalizeReferenceText(stdout) === normalizeReferenceText(testCase.reference.output)
          if (!outputMatchedReference) {
            failReasons.push(
              `output did not match the recorded reference fixture for ${testCase.id}`,
            )
          }
        }
        const casePassed = failReasons.length === 0
        const logText = [
          `$ ${expanded.join(' ')}`,
          `exit      ${exitCode}`,
          `case      ${testCase.id} (${testCase.kind})`,
          `criteria  ${testCase.criterionRefs.map((ref) => `${ref.itemId}:${ref.criterionId}`).join(', ')}`,
          `worktree  ${worktreePath}`,
          `sandbox   ${sandboxPath}`,
          `started   ${caseStartedAt}`,
          `ended     ${caseEndedAt}`,
          `reference ${testCase.reference === undefined ? 'none' : `${testCase.reference.provenance}${outputMatchedReference === true ? ', matched' : ', did not match'}`}`,
          '--- stdout ---',
          stdout === '' || stdout.endsWith('\n') ? stdout : `${stdout}\n`,
          '--- stderr ---',
          stderr === '' || stderr.endsWith('\n') ? stderr : `${stderr}\n`,
        ].join('\n')
        const logBytes = Buffer.from(logText, 'utf8')
        const logAbsolute = join(runFolder, caseLogName(testCase.id))
        secureWriteLog(runFolder, logAbsolute, logBytes)
        const logDigest = sha256Hex(logBytes)
        const logPath = workspaceRelativePath(workspaceRoot, logAbsolute)
        const result: VerificationCaseResult = {
          caseId: testCase.id,
          ...(testCase.title === undefined ? {} : { title: testCase.title }),
          kind: testCase.kind,
          criterionRefs: testCase.criterionRefs.map((ref) => ({ ...ref })),
          command: [...testCase.command],
          expandedCommand: [...expanded],
          expectedExitCode: testCase.expectedExitCode ?? 0,
          exitCode,
          outcome: casePassed ? 'passed' : 'failed',
          failReasons,
          outputDigest,
          outputMatchedReference,
          ...(testCase.reference === undefined ? {} : { reference: { ...testCase.reference } }),
          startedAt: caseStartedAt,
          endedAt: caseEndedAt,
          durationMs,
          logPath,
          logDigest,
        }
        cases.push(result)
        if (!casePassed) {
          failureReasons.push(`case ${testCase.id} failed: ${failReasons.join('; ')}`)
        }
      }
    } catch (error) {
      executionError = error
    }

    const productionAfter = snapshotTreeSafe(worktreePath)
    const afterHead = git(worktreePath, ['rev-parse', 'HEAD'])
    const productionChanged =
      !sameTreeSnapshot(protectedBefore.worktreeSnapshot, productionAfter) ||
      productionAfter.error !== undefined ||
      !afterHead.ok ||
      afterHead.stdout !== authoritative.implementationRevision.headCommit
    const productionWhy = productionChanged
      ? `expected head ${authoritative.implementationRevision.headCommit} tree ${authoritative.implementationRevision.treeHash}, found head ${afterHead.stdout || '(unreadable)'} with changed or missing production files`
      : ''

    const changedInputs: string[] = []
    const configBytesAfter = existsSync(workspace.configPath)
      ? readFileSync(workspace.configPath)
      : null
    const configStateAfter = fileStateOrNull(workspace.configPath)
    const configChanged =
      !sameFileState(protectedBefore.config, configStateAfter) ||
      (configBytesBefore === null) !== (configBytesAfter === null) ||
      (configBytesBefore !== null &&
        configBytesAfter !== null &&
        !configBytesBefore.equals(configBytesAfter))
    if (configChanged) changedInputs.push('workspace configuration')
    if (!sameFileState(protectedBefore.item, fileStateOrNull(itemFile))) {
      changedInputs.push('registry item')
    }
    if (!sameFileState(protectedBefore.spec, fileStateOrNull(specFile))) {
      changedInputs.push('frozen specification')
    }
    if (!sameFileState(protectedBefore.freeze, fileStateOrNull(freezeFile))) {
      changedInputs.push('freeze record')
    }
    if (!sameTreeSnapshot(snapshotTreeSafe(suite.versionDir), protectedBefore.suiteVersion)) {
      changedInputs.push('acceptance suite files or manifest')
    }
    const registryAfter = snapshotTreeSafe(registryDir)
    const registryChanged = !sameTreeSnapshot(registryAfter, protectedBefore.registry)
    if (registryChanged) changedInputs.push('workspace registry tree')
    const exportAfter =
      sourceExportDir === null ? { exists: false, entries: {} } : snapshotTreeSafe(sourceExportDir)
    const exportChanged = !sameTreeSnapshot(exportAfter, protectedBefore.exportSnapshot)
    if (sourceExportDir !== null && exportChanged) changedInputs.push('pinned source export tree')
    try {
      verifyPinnedSourceEvidence({ workspace, entries: spec.sourceEvidence })
    } catch {
      changedInputs.push('pinned source evidence entries')
    }
    const liveAfter = snapshotTreeSafe(liveSourcePath)
    const liveChanged = !sameTreeSnapshot(liveAfter, protectedBefore.liveSourceSnapshot)
    if (liveChanged) changedInputs.push('live source repository tree')

    if (productionChanged || changedInputs.length > 0) {
      const restoreErrors: string[] = []
      if (productionChanged) {
        if (!restoreTreeFromBackup(worktreePath, protectedBefore.worktreeSnapshot, pristinePath)) {
          restoreErrors.push('production implementation worktree')
        }
        const restoredSnapshot = snapshotTreeSafe(worktreePath)
        const restoredHead = git(worktreePath, ['rev-parse', 'HEAD'])
        if (
          !sameTreeSnapshot(protectedBefore.worktreeSnapshot, restoredSnapshot) ||
          !restoredHead.ok ||
          restoredHead.stdout !== authoritative.implementationRevision.headCommit
        ) {
          restoreErrors.push('production implementation worktree')
        }
      }
      if (configChanged) {
        if (configBytesBefore === null) {
          try {
            safeRemovePathNoFollow(workspace.configPath)
          } catch {
            restoreErrors.push('workspace configuration')
          }
        } else if (
          protectedBefore.config === null ||
          !restoreConfigFile(workspace.configPath, configBytesBefore, protectedBefore.config.mode)
        ) {
          restoreErrors.push('workspace configuration')
        }
        const configMatches =
          configBytesBefore === null
            ? !existsSync(workspace.configPath)
            : sameFileState(protectedBefore.config, fileStateOrNull(workspace.configPath)) &&
              fileStateOrNull(workspace.configPath)?.digest === sha256Hex(configBytesBefore)
        if (!configMatches) restoreErrors.push('workspace configuration')
      }
      if (registryChanged) {
        if (!restoreTreeFromBackup(registryDir, protectedBefore.registry, registryBackup)) {
          restoreErrors.push('workspace registry')
        }
        if (!sameTreeSnapshot(protectedBefore.registry, snapshotTreeSafe(registryDir))) {
          restoreErrors.push('workspace registry')
        }
      }
      if (sourceExportDir !== null && exportChanged) {
        if (
          !restoreTreeFromBackup(
            sourceExportDir,
            protectedBefore.exportSnapshot,
            sourceExportBackup,
          )
        ) {
          restoreErrors.push('pinned source export')
        }
        if (!sameTreeSnapshot(protectedBefore.exportSnapshot, snapshotTreeSafe(sourceExportDir))) {
          restoreErrors.push('pinned source export')
        }
      }
      if (liveChanged) {
        if (
          !restoreTreeFromBackup(
            liveSourcePath,
            protectedBefore.liveSourceSnapshot,
            liveSourceBackup,
          )
        ) {
          restoreErrors.push('live source repository')
        }
        if (
          !sameTreeSnapshot(protectedBefore.liveSourceSnapshot, snapshotTreeSafe(liveSourcePath))
        ) {
          restoreErrors.push('live source repository')
        }
      }
      const uniqueRestoreErrors = [...new Set(restoreErrors)]
      const restoredClean = uniqueRestoreErrors.length === 0
      const changedAll = [
        ...(productionChanged ? ['production implementation worktree'] : []),
        ...changedInputs,
      ]
      const onlyProduction = productionChanged && changedInputs.length === 0
      const code = onlyProduction
        ? ATLAS_CODES.verificationTreeChanged
        : ATLAS_CODES.acceptanceInputChanged
      const subject =
        productionChanged && changedInputs.length > 0
          ? 'Production implementation worktree and protected workspace, source or acceptance inputs'
          : productionChanged
            ? 'The production implementation worktree'
            : 'Protected workspace, source or acceptance inputs'
      const message = restoredClean
        ? `${subject} changed while verification ran and ${
            productionChanged && changedInputs.length > 0 ? 'were' : 'was'
          } restored`
        : `${subject} changed while verification ran and could not be fully restored`
      throw new AtlasError({
        code,
        message,
        why: `${productionChanged ? `production worktree: ${productionWhy}; ` : ''}changed during the verification execution: ${changedAll.join('; ')}${restoredClean ? '' : `; restore failed for: ${uniqueRestoreErrors.join('; ')}`}`,
        fix: 'Do not edit the acceptance suite, specification, workspace config, registry store, source export, live source or target implementation during verification; restore the inputs and run verification again',
        preserved: !restoredClean
          ? `no acceptance evidence was recorded; restore failed for: ${uniqueRestoreErrors.join('; ')}`
          : productionChanged && changedInputs.length > 0
            ? 'the production worktree and changed protected inputs were restored byte-for-byte; no acceptance evidence was recorded'
            : productionChanged
              ? 'the production worktree was restored byte-for-byte to its proof-bound content; no acceptance evidence was recorded'
              : 'the changed protected inputs were restored byte-for-byte; no acceptance evidence was recorded',
      })
    }
    if (executionError !== null) {
      throw executionError
    }
    const endedAt = now().toISOString()
    const outcome: 'passed' | 'failed' = failureReasons.length === 0 ? 'passed' : 'failed'
    const verifierGateRecord = gateRecordFor(authorization, {
      at: endedAt,
      decision:
        outcome === 'passed' ? 'independent acceptance passed' : 'independent acceptance failed',
      criteriaRevision: plan.criteriaRevision,
      evidenceRevision: `spec:${freeze.specRevision}:suite:${manifest.suiteId}@v${manifest.version}`,
    })
    const evidence: IndependentAcceptance = {
      contractVersion: 1,
      evidenceId: plan.verifyRunId,
      verifier: {
        identityId: authorization.identityId,
        identityKind: 'verifier',
        gateRecord: verifierGateRecord,
      },
      provenance: {
        tool: 'atlas',
        task: 'verify',
        verifyRunId: plan.verifyRunId,
        recordedAt: endedAt,
      },
      scope: manifest.scope,
      criteriaRevision: plan.criteriaRevision,
      specification: {
        revision: spec.revision,
        criteriaRevision: spec.criteriaRevision,
        specDigest: freeze.specDigest,
        sourceEvidenceDigest: freeze.sourceEvidenceDigest,
        referenceProvenance: referenceProvenanceOf(spec.referenceFixtures),
        frozenAt: freeze.frozenAt,
        frozenBy: freeze.frozenBy,
        approvedBy: spec.approval?.by ?? '',
        approvedAt: spec.approval?.at ?? freeze.frozenAt,
        ...(spec.approval?.gateRecord === undefined
          ? {}
          : { approvalGateRecord: spec.approval.gateRecord }),
      },
      sourceEvidence: spec.sourceEvidence.map((entry) => ({ ...entry })),
      sourceEvidenceDigest: freeze.sourceEvidenceDigest,
      suite: {
        suiteId: manifest.suiteId,
        version: manifest.version,
        manifestDigest: suite.manifestDigest,
        manifest,
      },
      target: {
        portingRunId: authoritative.implementationRevision.portingRunId,
        branch: authoritative.implementationRevision.branch,
        baseCommit: authoritative.implementationRevision.baseCommit,
        headCommit: authoritative.implementationRevision.headCommit,
        treeHash: authoritative.implementationRevision.treeHash,
      },
      validationConfig: {
        digest: configDigest,
        config: validationConfig,
      },
      results: {
        outcome,
        cases,
        failureReasons,
        startedAt,
        endedAt,
      },
      criterionCoverage: coverage.map((entry) => ({
        ...entry,
        caseIds: [...entry.caseIds],
      })),
      referenceProvenance,
      sourceEquivalence,
      ...(authorization.validationOnly ? { validationOnly: true } : {}),
    }
    // Validate the full bound record before writing anything.
    const validatedEvidence = independentAcceptanceSchema.parse(evidence)
    const evidencePath = join(acceptanceDir(registryDir), EVIDENCE_DIR, `${plan.verifyRunId}.json`)
    writeJsonAtomic(evidencePath, asJson(validatedEvidence))
    const saved = recordIndependentAcceptance({
      registryDir,
      itemId: plan.itemId,
      by: authorization.identityId,
      evidence: validatedEvidence,
      authorization,
      ...(input.now === undefined ? {} : { now: input.now }),
      ...(input.eventLog === undefined ? {} : { eventLog: input.eventLog }),
    })
    const validation = authorization.validationOnly === true
    const savedAssessment = registryProofAssessment(registryDir, saved, { validation })
    const allItems = loadPortItems(registryDir)
    const card = deriveBoardState(saved, undefined, [], savedAssessment.blockers, {
      trustedLegacyQualification: savedAssessment.trustedLegacyQualification,
      validation,
      ...absorptionOptionsForRegistry(registryDir, allItems, {
        validationForItem: (entry) =>
          entry.validationOnly === true && entry.proof?.validationOnly === true,
      }),
    })
    keepRunFolder = true
    return {
      verifyRunId: plan.verifyRunId,
      itemId: plan.itemId,
      verifierIdentityId: authorization.identityId,
      criteriaRevision: plan.criteriaRevision,
      suiteId: manifest.suiteId,
      suiteVersion: manifest.version,
      suiteManifestDigest: suite.manifestDigest,
      specRevision: spec.revision,
      specDigest: freeze.specDigest,
      worktreePath,
      branch: plan.branch,
      headCommit: plan.headCommit,
      treeHash: plan.treeHash,
      outcome,
      failReasons: failureReasons,
      cases,
      evidence: validatedEvidence,
      evidencePath,
      logFolder: runFolder,
      item: saved,
      card,
      ...(authorization.validationOnly ? { validationOnly: true } : {}),
    }
  } finally {
    if (backupRoot !== '') {
      try {
        safeRemovePathNoFollow(backupRoot)
      } catch {
        // Cleanup must not hide the verification outcome.
      }
    }
    try {
      safeRemovePathNoFollow(sandboxPath)
    } catch {
      // Cleanup must not hide the verification outcome.
    }
    try {
      safeRemovePathNoFollow(suiteSnapshotRoot)
    } catch {
      // Cleanup must not hide the verification outcome.
    }
    if (!keepRunFolder && runFolderCreated) {
      try {
        safeRemovePathNoFollow(runFolder)
      } catch {
        // Cleanup must not hide the verification outcome.
      }
    }
  }
}
