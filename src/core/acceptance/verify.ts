import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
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
  listWorktreeFiles,
  validationConfigDigest,
  worktreeFileHashes,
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
  freezesFilePath,
  loadFrozenSpec,
  referenceProvenanceOf,
  sha256Hex,
  sourceEquivalenceOf,
  sourceEvidenceDigestOf,
  specFilePath,
  verifyPinnedSourceEvidence,
} from './specification.ts'
import {
  findAcceptanceSuiteForItem,
  type LoadedAcceptanceSuite,
  loadAcceptanceSuite,
} from './suites.ts'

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
  if (runId.trim() === '' || !RUN_ID_PATTERN.test(runId)) {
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

interface TreeSnapshot {
  exists: boolean
  hashes: Record<string, string>
}

function snapshotTree(root: string): TreeSnapshot {
  if (!existsSync(root)) return { exists: false, hashes: {} }
  const files = listWorktreeFiles(root)
  const hashes = worktreeFileHashes(root, files)
  const record: Record<string, string> = {}
  for (const entry of hashes) record[entry.path] = entry.sha256
  return { exists: true, hashes: record }
}

function sameTreeSnapshot(left: TreeSnapshot, right: TreeSnapshot): boolean {
  if (left.exists !== right.exists) return false
  const leftKeys = Object.keys(left.hashes).sort()
  const rightKeys = Object.keys(right.hashes).sort()
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every(
    (key, index) => rightKeys[index] === key && left.hashes[key] === right.hashes[key],
  )
}

function fileDigestOrNull(path: string): string | null {
  return existsSync(path) ? sha256Hex(readFileSync(path)) : null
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

function restoreWorktreeFromSnapshot(worktreePath: string, snapshotPath: string): boolean {
  try {
    const current = listWorktreeFiles(worktreePath)
    const original = listWorktreeFiles(snapshotPath)
    const originalSet = new Set(original)
    for (const file of current) {
      if (!originalSet.has(file)) {
        rmSync(join(worktreePath, ...file.split('/')), { force: true })
      }
    }
    cpSync(snapshotPath, worktreePath, { recursive: true, force: true })
    return true
  } catch {
    return false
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
  if (authorization.identityKind !== 'verifier' || authorization.validationOnly) {
    throw new AtlasError({
      code: ATLAS_CODES.verifierRequired,
      message: `Independent verification requires a verifier identity, not ${authorization.identityId}`,
      why: 'only a configured verifier identity may run independent acceptance verification',
      fix: 'Add or select a verifier identity and present its credential',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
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
  const gate = criteriaGate(criteria)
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
  if (freeze.frozenBy.identityKind !== 'verifier' || freeze.frozenBy.validationOnly === true) {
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
    const scopeGate = criteriaGate(scopedItem.criteria)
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
  const candidate = scanPortingOutcomes(cacheDir, item.id)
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
  const evidencePath = join(registryDir, 'acceptance', EVIDENCE_DIR, `${verifyRunId}.json`)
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
  const pristinePath = join(runFolder, 'target-pristine')
  const suiteSnapshotRoot = join(runFolder, 'suite-snapshots')
  const specSnapshotPath = join(runFolder, 'spec-snapshot.json')
  const freezeSnapshotPath = join(runFolder, 'freeze-snapshot.json')
  const preflightExpanded = expandCommand(
    manifest.cases[0]?.command ?? [],
    join(suiteSnapshotRoot, 'preflight'),
    join(suiteSnapshotRoot, 'preflight', 'files'),
  )
  if (
    preflightExpanded.length > 0 &&
    resolveExecutable(preflightExpanded[0] as string, { path: env.PATH ?? env.Path }) === null
  ) {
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
  }
  const itemFile = join(registryDir, 'items', `${plan.itemId}.json`)
  const liveSourcePath = repositoryPath(workspace, repositoryByRole(workspace.config, 'source'))
  const protectedBefore = {
    config: fileDigestOrNull(workspace.configPath),
    item: fileDigestOrNull(itemFile),
    spec: fileDigestOrNull(specFilePath(registryDir, plan.itemId, spec.revision)),
    freeze: fileDigestOrNull(freezesFilePath(registryDir, plan.itemId)),
    suiteManifestDigest: suite.manifestDigest,
    exportSnapshot:
      sourceExportDir === null ? { exists: false, hashes: {} } : snapshotTree(sourceExportDir),
    liveSourceSnapshot: snapshotTree(liveSourcePath),
  }
  mkdirSync(runFolder, { recursive: true })
  rmSync(pristinePath, { recursive: true, force: true })
  cpSync(worktreePath, pristinePath, {
    recursive: true,
    filter: (source) => basename(source) !== '.git',
  })
  rmSync(sandboxPath, { recursive: true, force: true })
  cpSync(pristinePath, sandboxPath, { recursive: true })
  rmSync(suiteSnapshotRoot, { recursive: true, force: true })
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
        failReasons.push(`output did not match the recorded reference fixture for ${testCase.id}`)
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
    writeFileSync(logAbsolute, logBytes)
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

  // The production worktree must remain byte-identical: verifier commands
  // run in the sandbox copy, and any change is restored and refuses evidence.
  const afterHead = git(worktreePath, ['rev-parse', 'HEAD'])
  const afterTree = computeTreeHash(
    worktreePath,
    authoritative.implementationRevision.baseCommit,
    new Map(),
  )
  if (
    !afterHead.ok ||
    afterHead.stdout !== authoritative.implementationRevision.headCommit ||
    afterTree !== authoritative.implementationRevision.treeHash
  ) {
    const beforeRestore = `expected head ${authoritative.implementationRevision.headCommit} tree ${authoritative.implementationRevision.treeHash}, found head ${afterHead.stdout || '(unreadable)'} tree ${afterTree}`
    const restored = restoreWorktreeFromSnapshot(worktreePath, pristinePath)
    const restoredHead = git(worktreePath, ['rev-parse', 'HEAD'])
    const restoredTree = computeTreeHash(
      worktreePath,
      authoritative.implementationRevision.baseCommit,
      new Map(),
    )
    const restoredClean =
      restored &&
      restoredHead.ok &&
      restoredHead.stdout === authoritative.implementationRevision.headCommit &&
      restoredTree === authoritative.implementationRevision.treeHash
    if (!restoredClean) {
      throw new AtlasError({
        code: ATLAS_CODES.verificationTreeChanged,
        message:
          'The production implementation worktree changed while verification ran and could not be restored',
        why: beforeRestore,
        fix: 'Restore the production worktree to the proof-bound revision and re-run verification; no evidence was recorded',
        preserved:
          'no acceptance evidence was recorded; the production worktree could not be fully restored',
      })
    }
    throw new AtlasError({
      code: ATLAS_CODES.verificationTreeChanged,
      message:
        'The production implementation worktree changed while verification ran and was restored',
      why: beforeRestore,
      fix: 'Do not edit the production implementation during verification; re-prove and verify again',
      preserved:
        'the production worktree was restored to its proof-bound content; no acceptance evidence was recorded',
    })
  }

  // Every protected input must remain unchanged after the sandboxed execution.
  const changedInputs: string[] = []
  const compareFile = (label: string, path: string, before: string | null): void => {
    if (fileDigestOrNull(path) !== before) changedInputs.push(label)
  }
  compareFile('workspace configuration', workspace.configPath, protectedBefore.config)
  compareFile('registry item', itemFile, protectedBefore.item)
  compareFile(
    'frozen specification',
    specFilePath(registryDir, plan.itemId, spec.revision),
    protectedBefore.spec,
  )
  compareFile('freeze record', freezesFilePath(registryDir, plan.itemId), protectedBefore.freeze)
  try {
    const reloadedSuite = loadAcceptanceSuite(registryDir, manifest.suiteId, manifest.version)
    if (reloadedSuite.manifestDigest !== protectedBefore.suiteManifestDigest) {
      changedInputs.push('acceptance suite manifest digest')
    }
  } catch {
    changedInputs.push('acceptance suite files or manifest')
  }
  try {
    verifyPinnedSourceEvidence({ workspace, entries: spec.sourceEvidence })
  } catch {
    changedInputs.push('pinned source evidence entries')
  }
  if (
    sourceExportDir !== null &&
    !sameTreeSnapshot(snapshotTree(sourceExportDir), protectedBefore.exportSnapshot)
  ) {
    changedInputs.push('pinned source export tree')
  }
  if (!sameTreeSnapshot(snapshotTree(liveSourcePath), protectedBefore.liveSourceSnapshot)) {
    changedInputs.push('live source repository tree')
  }
  try {
    const currentFrozen = loadFrozenSpec(registryDir, plan.itemId, plan.criteriaRevision)
    if (
      currentFrozen === null ||
      currentFrozen.freeze.specDigest !== freeze.specDigest ||
      currentFrozen.spec.revision !== spec.revision
    ) {
      changedInputs.push('frozen specification record')
    }
  } catch {
    changedInputs.push('frozen specification record')
  }
  if (changedInputs.length > 0) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceInputChanged,
      message: 'Protected workspace, source or acceptance inputs changed while verification ran',
      why: `changed during the verification execution: ${[...new Set(changedInputs)].join('; ')}`,
      fix: 'Do not edit the acceptance suite, specification, workspace config, source export, live source or target implementation during verification; restore the inputs and run verification again',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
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
  }
  // Validate the full bound record before writing anything.
  const validatedEvidence = independentAcceptanceSchema.parse(evidence)
  const evidencePath = join(registryDir, 'acceptance', EVIDENCE_DIR, `${plan.verifyRunId}.json`)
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
  const card = deriveBoardState(saved, undefined)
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
  }
}
