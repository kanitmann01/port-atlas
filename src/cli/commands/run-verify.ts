import {
  planVerification,
  type VerificationPlan,
  type VerificationResult,
  verifyItem,
} from '../../core/acceptance/verify.ts'
import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { loadIdentityStore } from '../../core/identity/store.ts'
import { loadWorkspace, MAX_TIMEOUT_MS } from '../../core/workspace/config.ts'
import { type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import { authenticateCliIdentity, presentedCredential } from '../identity-credentials.ts'
import type { CliIo } from '../render.ts'
import { EXIT_FAILURE, EXIT_OK } from './shared.ts'

/**
 * `atlas run verify --item <id>`: the independent acceptance verification
 * task (D46). A configured verifier identity authenticates with its own
 * credential; the task loads the frozen specification and pinned source
 * evidence, runs the verifier-owned acceptance suite cases against a
 * disposable copy of the proof-bound target worktree, and records separate
 * independent acceptance evidence on the item proof. It never edits
 * production implementation code and never fabricates a pass. --dry-run
 * prints the verification plan and writes nothing.
 */
export async function runVerifyCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const allowed = new Set([
    'item',
    'suite',
    'suite-version',
    'identity',
    'identity-credential',
    'credential',
    'credential-file',
    'timeout',
    'dry-run',
    'json',
    'help',
  ])
  for (const name of parsed.flags.keys()) {
    if (!allowed.has(name)) throw new UsageError(`Unknown flag for run verify: --${name}`)
  }
  if (parsed.positionals.length !== 1 || parsed.positionals[0] !== 'verify') {
    throw new UsageError('atlas run verify takes no argument beyond the verify task')
  }
  const itemId = stringFlag(parsed, 'item')
  if (itemId === undefined || itemId.trim() === '') {
    throw new UsageError(
      'atlas run verify needs --item <id>: it independently verifies the proof-bound item revision',
    )
  }
  const requestedIdentity = stringFlag(parsed, 'identity')
  if (requestedIdentity === undefined || requestedIdentity.trim() === '') {
    throw new AtlasError({
      code: ATLAS_CODES.verifierRequired,
      message: 'Independent verification needs a verifier identity',
      why: 'the verifier role is distinct from the implementation agent and the owner; an unnamed or default identity cannot act as verifier',
      fix: 'Pass --identity <verifier id> with that verifier credential (--identity-credential, ATLAS_IDENTITY_CREDENTIAL or --credential-file)',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  const workspace = loadWorkspace(io.cwd)
  const store = loadIdentityStore(workspace.registryDir)
  if (presentedCredential(parsed, io) === undefined) {
    const entry = store.identities.find((candidate) => candidate.id === requestedIdentity)
    if (entry?.kind === 'verifier') {
      throw new AtlasError({
        code: ATLAS_CODES.identityCredentialRequired,
        message: `Verifier identity ${requestedIdentity} requires its credential`,
        why: 'an identity id alone never binds a verifier action',
        fix: 'Present the verifier credential with --identity-credential, ATLAS_IDENTITY_CREDENTIAL, or a credential file',
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
  }
  const identity = authenticateCliIdentity({
    registryDir: workspace.registryDir,
    parsed,
    io,
    store,
  })
  const suiteId = stringFlag(parsed, 'suite')
  const suiteVersion = parseSuiteVersion(stringFlag(parsed, 'suite-version'))
  const timeoutMs = parseTimeout(stringFlag(parsed, 'timeout'))
  const input = {
    workspace,
    itemId,
    identity,
    ...(suiteId === undefined ? {} : { suiteId }),
    ...(suiteVersion === undefined ? {} : { suiteVersion }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  }
  const plan = planVerification(input)
  if (parsed.flags.get('dry-run') === true) {
    io.stdout(parsed.json ? planJson(plan) : planText(plan))
    return EXIT_OK
  }
  const controller = new AbortController()
  const onSigint = (): void => {
    controller.abort()
  }
  process.once('SIGINT', onSigint)
  try {
    const result = await verifyItem({
      ...input,
      signal: controller.signal,
    })
    io.stdout(parsed.json ? resultJson(result) : resultText(result))
    return result.outcome === 'passed' ? EXIT_OK : EXIT_FAILURE
  } finally {
    process.removeListener('SIGINT', onSigint)
  }
}

function parseSuiteVersion(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) {
    throw new UsageError(`--suite-version needs a positive whole number, got ${raw}`)
  }
  return value
}

function parseTimeout(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new UsageError(
      `--timeout needs a positive whole number of milliseconds no greater than ${MAX_TIMEOUT_MS}, got ${raw}`,
    )
  }
  return value
}

function planText(plan: VerificationPlan): string {
  const lines = [
    `verify      dry-run ${plan.itemId} (criteria revision ${plan.criteriaRevision})${plan.validationOnly === true ? ' validation-only simulation' : ''}`,
    `verifier    ${plan.verifierIdentityId}`,
    `suite       ${plan.suiteId} v${plan.suiteVersion} (${plan.suiteCaseCount} case(s)), manifest sha256:${plan.suiteManifestDigest}`,
    `spec        revision ${plan.specRevision}, digest sha256:${plan.specDigest}`,
    `source      ${plan.sourceEvidence.length} pinned evidence file(s), digest sha256:${plan.sourceEvidenceDigest}`,
    `target      ${plan.portingRunId} ${plan.branch} head ${plan.headCommit}`,
    `tree        sha256:${plan.treeHash}`,
    `contract    validation config sha256:${plan.validationConfigDigest}`,
    `coverage    ${plan.criterionCoverage.length} criterion(s), ${plan.criterionCoverage.filter((entry) => entry.covered).length} covered`,
    `provenance  reference source equivalence: ${plan.sourceEquivalence}`,
    'writes      nothing: no acceptance evidence, no proof change, no event, no case execution',
  ]
  return lines.join('\n')
}

function planJson(plan: VerificationPlan): string {
  return JSON.stringify({ dryRun: true, evidenceKind: 'independent-acceptance', ...plan }, null, 2)
}

function resultText(result: VerificationResult): string {
  const passedCases = result.cases.filter((entry) => entry.outcome === 'passed').length
  const validationOnly = result.validationOnly === true
  const lines = [
    `verify      ${result.verifyRunId}  ${result.itemId}${validationOnly ? '  validation-only simulation' : ''}`,
    validationOnly
      ? 'evidence    validation-only simulated independent acceptance, not production evidence or qualification'
      : 'evidence    independent acceptance, distinct from implementation tests',
    `verifier    ${result.verifierIdentityId}`,
    `outcome     ${result.outcome} (${passedCases}/${result.cases.length} case(s) passed)`,
    `criteria    revision ${result.criteriaRevision}`,
    `suite       ${result.suiteId} v${result.suiteVersion}, manifest sha256:${result.suiteManifestDigest}`,
    `spec        revision ${result.specRevision}, digest sha256:${result.specDigest}`,
    `target      head ${result.headCommit} tree sha256:${result.treeHash}`,
    `validation  config sha256:${result.evidence.validationConfig.digest}`,
    `provenance  reference source equivalence: ${result.evidence.sourceEquivalence}`,
    `cases       ${result.cases.length} executed (${result.cases.filter((entry) => entry.outcome === 'failed').length} failed)`,
    ...result.cases.map(
      (entry) =>
        `  ${entry.caseId}  ${entry.kind}  ${entry.outcome}  exit ${entry.exitCode}  log ${entry.logPath}`,
    ),
    `worktree    ${result.worktreePath}`,
    `logs        ${result.logFolder}`,
    `evidence    ${result.evidencePath}`,
    `card        ${result.card.column}: ${result.card.reason}`,
  ]
  if (result.failReasons.length > 0) {
    lines.push(`failed      ${result.failReasons.join('; ')}`)
  }
  lines.push(
    validationOnly
      ? 'next        simulation only: production Done and qualification stay blocked; rerun in a production-classified workspace as a verifier for production evidence'
      : 'next        both implementation evidence and independent acceptance must pass; owner gates remain: exception and breach approvals, then done confirmation',
  )
  return lines.join('\n')
}

function resultJson(result: VerificationResult): string {
  return JSON.stringify(
    { dryRun: false, evidenceKind: 'independent-acceptance', ...result },
    null,
    2,
  )
}
