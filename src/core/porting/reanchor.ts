import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import type { EventLog } from '../events/log.ts'
import { EventLog as EventLogCtor } from '../events/log.ts'
import { loadIdentityStore, type ResolvedIdentity } from '../identity/store.ts'
import { requirePortItem, savePortItem } from '../registry/items.ts'
import { samePath, type Workspace } from '../workspace/config.ts'
import { computeTreeHash, scanPortingOutcomes } from './prove.ts'

export interface ReanchorValidationProofInput {
  workspace: Workspace
  itemId: string
  identity: string | ResolvedIdentity
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
}

export interface ReanchorValidationProofResult {
  itemId: string
  status: 'reanchored' | 'unchanged'
  runId: string
  previousHead: string
  headCommit: string
  previousTreeHash: string
  treeHash: string
  validationOnly: true
}

interface GitResult {
  ok: boolean
  stdout: string
  stderr: string
}

function git(cwd: string, args: readonly string[]): GitResult {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.error !== undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.gitFailed,
      message: `git ${args[0] ?? ''} could not run in ${cwd}`,
      why: result.error.message,
      fix: 'Check the git installation and porting worktree, then retry',
      preserved: 'nothing was changed: no proof was updated',
    })
  }
  return {
    ok: result.status === 0,
    stdout: (result.stdout ?? '').trim(),
    stderr: (result.stderr ?? '').trim(),
  }
}

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, '-') || 'item'
}

function refusal(message: string, why: string, fix: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.portingReanchorUnavailable,
    message,
    why,
    fix,
    preserved: 'nothing was changed: no proof was updated',
  })
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * Validation-only migration (ticket #214): re-anchor a validation proof
 * created before the promotion re-anchor fix to the promoted validation
 * commit. It requires a clean validation worktree at that commit, a product
 * validation promotion event matching the proof run and base, and a direct
 * parent relationship from the proof head to the promoted commit. Everything
 * else in the proof and the production workspace stays untouched.
 */
export function reanchorValidationProof(
  input: ReanchorValidationProofInput,
): ReanchorValidationProofResult {
  const registryDir = input.workspace.registryDir
  const cacheDir = input.workspace.cacheDir
  const store = loadIdentityStore(registryDir)
  if (store.workspaceClassification !== 'validation') {
    throw new AtlasError({
      code: ATLAS_CODES.validationWorkspaceRequired,
      message: 'Proof re-anchoring runs only in a validation-classified workspace',
      why: `this workspace is classified ${store.workspaceClassification}; production proofs are never re-anchored`,
      fix: 'Use the validation workspace or re-prove in production through the normal workflow',
      preserved: 'nothing was changed: no proof was updated',
    })
  }
  const identityId = typeof input.identity === 'string' ? input.identity : input.identity.id
  const identityEntry = store.identities.find((entry) => entry.id === identityId)
  if (
    identityEntry === undefined ||
    (identityEntry.kind !== 'validation' && identityEntry.kind !== 'owner')
  ) {
    throw new AtlasError({
      code: ATLAS_CODES.identityDenied,
      message: `Identity ${identityId} cannot re-anchor validation proofs`,
      why:
        identityEntry === undefined
          ? `identity ${identityId} is not configured in this workspace; proof re-anchoring requires a configured validation identity or the owner`
          : `identity ${identityId} is ${identityEntry.kind}; proof re-anchoring is a validation-simulation migration reserved for a validation identity or the owner`,
      fix: 'Act with a configured validation identity or the owner identity and its credential',
      preserved: 'nothing was changed: no proof was updated',
    })
  }
  const item = requirePortItem(registryDir, input.itemId)
  const proof = item.proof
  if (
    item.validationOnly !== true ||
    proof?.validationOnly !== true ||
    proof.authoritativeValidation === undefined
  ) {
    throw refusal(
      `Item ${input.itemId} has no validation-only authoritative proof to re-anchor`,
      're-anchoring only applies to validation-only proof records with an authoritative implementation revision',
      'Choose a validation item whose proof passed machine proving',
    )
  }
  const revision = proof.authoritativeValidation.implementationRevision
  const candidate = scanPortingOutcomes(cacheDir, input.itemId, { validationOnly: true })
  if (candidate === null) {
    throw refusal(
      `Item ${input.itemId} has no successful porting outcome to read`,
      'proof re-anchoring needs the outcome and canonical worktree of the proof-bound run',
      'Re-prove the item through the normal validation workflow',
    )
  }
  if (
    candidate.folder !== revision.portingRunId ||
    candidate.record.runId !== revision.portingRunId ||
    candidate.record.validationOnly !== true
  ) {
    throw refusal(
      `Item ${input.itemId} latest validation outcome ${candidate.folder} is not the proof-bound validation run ${revision.portingRunId}`,
      'only the exact validation-only outcome recorded in the proof may supply its worktree',
      'Re-prove the current implementation in validation before re-anchoring',
    )
  }
  if (candidate.record.baseCommit !== revision.baseCommit) {
    throw refusal(
      `The outcome base commit ${candidate.record.baseCommit} does not match the proof-bound base ${revision.baseCommit}`,
      'proof re-anchoring requires the outcome and proof to bind the same base commit',
      'Inspect the proof and outcome base commits before retrying',
    )
  }
  const worktreePath = resolve(candidate.record.worktreePath)
  const canonical = resolve(
    join(cacheDir, 'port-worktrees', `${sanitize(input.itemId)}-${candidate.folder}`),
  )
  if (!samePath(worktreePath, canonical)) {
    throw refusal(
      `The outcome worktree ${worktreePath} is not the canonical port worktree ${canonical}`,
      'a re-anchored proof must bind the canonical validation worktree of its porting run',
      'Inspect the outcome and worktree, then re-prove through the normal workflow',
    )
  }
  if (!existsSync(worktreePath)) {
    throw refusal(
      `The porting worktree for item ${input.itemId} is missing: ${worktreePath}`,
      `outcome ${candidate.folder} records this worktree, but it does not exist`,
      'Restore the worktree or re-prove the item through the normal workflow',
    )
  }
  const branch = git(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (
    !branch.ok ||
    branch.stdout !== revision.branch ||
    branch.stdout !== candidate.record.branch
  ) {
    throw refusal(
      `The worktree branch ${branch.stdout || '(unreadable)'} does not match the proof-bound branch ${revision.branch}`,
      'proof re-anchoring requires the exact branch recorded by the proof and outcome',
      'Inspect the worktree branch before retrying',
    )
  }
  const headResult = git(worktreePath, ['rev-parse', 'HEAD'])
  if (!headResult.ok || headResult.stdout === '') {
    throw refusal(
      `The worktree for item ${input.itemId} has no HEAD commit`,
      'a validation proof can only re-anchor to an existing promoted commit',
      'Inspect the worktree git state before retrying',
    )
  }
  const head = headResult.stdout
  const status = git(worktreePath, ['status', '--porcelain'])
  if (!status.ok || status.stdout !== '') {
    throw refusal(
      `The worktree for item ${input.itemId} has uncommitted changes`,
      status.stderr === '' ? status.stdout : status.stderr,
      'Commit or discard worktree changes before re-anchoring the proof',
    )
  }
  const treeHash = computeTreeHash(worktreePath, revision.baseCommit)
  if (revision.headCommit === head && revision.treeHash === treeHash) {
    return {
      itemId: input.itemId,
      status: 'unchanged',
      runId: revision.portingRunId,
      previousHead: revision.headCommit,
      headCommit: head,
      previousTreeHash: revision.treeHash,
      treeHash,
      validationOnly: true,
    }
  }
  const eventLog = input.eventLog ?? new EventLogCtor(join(registryDir, 'events.jsonl'))
  const promotion = eventLog.read().find((event) => {
    if (
      event.kind !== 'porting.promoted' ||
      event.subjectId !== input.itemId ||
      event.validationOnly !== true
    ) {
      return false
    }
    const after = asRecord(event.after)
    return (
      after !== null &&
      after.itemId === input.itemId &&
      after.runId === revision.portingRunId &&
      after.commit === head &&
      after.baseCommit === revision.headCommit &&
      after.branch === revision.branch &&
      typeof after.worktreePath === 'string' &&
      samePath(after.worktreePath, worktreePath) &&
      after.simulated === true
    )
  })
  if (promotion === undefined) {
    throw refusal(
      `Item ${input.itemId} has no validation promotion event binding the worktree HEAD ${head}`,
      `no validation-only porting.promoted event records run ${revision.portingRunId} committing ${head} from proof head ${revision.headCommit}`,
      'Re-run validation promotion through the fixed product workflow instead of re-anchoring',
    )
  }
  const ancestry = git(worktreePath, ['rev-list', '--parents', '-n', '1', head])
  const ancestryParts = ancestry.ok ? ancestry.stdout.split(' ') : []
  if (
    ancestryParts.length !== 2 ||
    ancestryParts[0] !== head ||
    ancestryParts[1] !== revision.headCommit
  ) {
    throw refusal(
      `Promoted commit ${head} is not a direct child of the proof head ${revision.headCommit}`,
      'proof re-anchoring only accepts the simple sequential promotion commit recorded as the proof head child',
      'Re-prove and promote through the current validation workflow',
    )
  }
  const updatedProof = {
    ...proof,
    authoritativeValidation: {
      ...proof.authoritativeValidation,
      implementationRevision: {
        ...revision,
        headCommit: head,
        treeHash,
      },
    },
  }
  savePortItem(registryDir, { ...item, proof: updatedProof })
  const at = (input.now ?? (() => new Date()))().toISOString()
  try {
    eventLog.append({
      kind: 'porting.proofReanchored',
      subjectId: input.itemId,
      actor: identityId,
      identityId,
      identityKind: identityEntry.kind,
      validationOnly: true,
      workspaceClassification: 'validation',
      decision: 'validation proof re-anchored to promoted commit',
      time: at,
      after: {
        itemId: input.itemId,
        runId: revision.portingRunId,
        previousHead: revision.headCommit,
        previousTreeHash: revision.treeHash,
        headCommit: head,
        treeHash,
        promotionCommit: head,
      },
    })
  } catch {
    // The updated proof snapshot is the authoritative migration record.
  }
  return {
    itemId: input.itemId,
    status: 'reanchored',
    runId: revision.portingRunId,
    previousHead: revision.headCommit,
    headCommit: head,
    previousTreeHash: revision.treeHash,
    treeHash,
    validationOnly: true,
  }
}
