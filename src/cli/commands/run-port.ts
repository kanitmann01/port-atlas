import { identityCredentialMatches, loadIdentityStore } from '../../core/identity/store.ts'
import {
  type PortingPlan,
  type PortingResult,
  planPorting,
  runPorting,
} from '../../core/porting/run-port.ts'
import { loadWorkspace } from '../../core/workspace/config.ts'
import { createRunner } from '../../swarm/adapters.ts'
import { selectRunner } from '../../swarm/detect.ts'
import { type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import { presentedCredential, verifyHolderCredential } from '../identity-credentials.ts'
import type { CliIo } from '../render.ts'
import { EXIT_FAILURE, EXIT_OK } from './shared.ts'

/**
 * `atlas run port --item <id>`: native porting execution (ticket #149).
 * Consumes one queued job sheet whose assignment holder is the caller
 * (--agent, defaulting to the holder), creates an isolated target worktree
 * in the workspace cache, and runs one runner adapter there in worktree
 * mode. --dry-run prints the plan and writes nothing. A runner that cannot
 * confine its writes to the worktree (hermes) is refused by name before
 * anything is created.
 */
export async function runPortCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const allowed = new Set([
    'item',
    'agent',
    'runner',
    'model',
    'timeout',
    'dry-run',
    'json',
    'help',
    'identity-credential',
    'credential',
    'credential-file',
  ])
  for (const name of parsed.flags.keys()) {
    if (!allowed.has(name)) throw new UsageError(`Unknown flag for run port: --${name}`)
  }
  if (parsed.positionals.length !== 1 || parsed.positionals[0] !== 'port') {
    throw new UsageError('atlas run port takes no argument beyond the port task')
  }
  const itemId = stringFlag(parsed, 'item')
  if (itemId === undefined || itemId.trim() === '') {
    throw new UsageError(
      'atlas run port needs --item <id>: it ports the item whose assigned job sheet it consumes',
    )
  }
  const timeoutMs = parseTimeout(stringFlag(parsed, 'timeout'))
  const workspace = loadWorkspace(io.cwd)
  const entry = selectRunner({
    override: stringFlag(parsed, 'runner'),
    preferred: workspace.config.runner,
    env: io.env,
  })
  const model = stringFlag(parsed, 'model')
  const agentId = stringFlag(parsed, 'agent')
  const store = loadIdentityStore(workspace.registryDir)
  const credential = presentedCredential(parsed, io)
  const credentialIdentity =
    credential === undefined
      ? undefined
      : store.identities.find((identity) => identityCredentialMatches(identity, credential))?.id
  // The plan resolves the holder and validates queue concurrency before
  // anything is created; the holder credential is checked when the holder
  // is a configured identity (decision D38, ticket #206).
  const plan = planPorting({
    workspace,
    itemId,
    ...(agentId === undefined ? {} : { agentId }),
    ...(credentialIdentity === undefined ? {} : { identity: credentialIdentity }),
    runnerName: entry.name,
    ...(model === undefined ? {} : { model }),
  })
  if (store.identities.some((identity) => identity.id === plan.agentId)) {
    verifyHolderCredential({
      registryDir: workspace.registryDir,
      identityId: plan.agentId,
      parsed,
      io,
      store,
    })
  }
  if (parsed.flags.get('dry-run') === true) {
    io.stdout(parsed.json ? planJson(plan) : planText(plan))
    return EXIT_OK
  }

  const runner = createRunner(entry.name, { env: io.env })
  const controller = new AbortController()
  const onSigint = (): void => {
    controller.abort()
    runner.cancel()
  }
  process.once('SIGINT', onSigint)
  try {
    const result = await runPorting({
      workspace,
      itemId,
      ...(agentId === undefined ? {} : { agentId }),
      ...(credentialIdentity === undefined ? {} : { identity: credentialIdentity }),
      runner,
      runnerName: entry.name,
      ...(model === undefined ? {} : { model }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      signal: controller.signal,
    })
    io.stdout(parsed.json ? resultJson(result) : resultText(result))
    return result.outcome === 'succeeded' ? EXIT_OK : EXIT_FAILURE
  } finally {
    process.removeListener('SIGINT', onSigint)
  }
}

function parseTimeout(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) {
    throw new UsageError(`--timeout needs a positive whole number of milliseconds, got ${raw}`)
  }
  return value
}

function planText(plan: PortingPlan): string {
  const lines = [
    `port        dry-run ${plan.itemId} (job sheet revision ${plan.jobSheetRevision})${plan.validationOnly === true ? ' validation-only simulation' : ''}`,
    `agent       ${plan.agentId}`,
    `runner      ${plan.runnerName}${plan.model === null ? '' : ` (${plan.model})`}`,
    `worktree    ${plan.worktreePath}`,
    `branch      ${plan.branch}`,
    `base        ${plan.baseCommit}${plan.targetDirty ? ' (target checkout dirty; worktree bases on HEAD)' : ''}`,
    `source      pinned commit ${plan.sourceCommit ?? '(none cited)'}`,
    `sources     ${plan.sourceFiles.length} resolved file(s) from the pinned export`,
    ...plan.sourceFiles.map((file) => `  ${file}`),
    'writes      nothing: no worktree, no assignment change, no events',
  ]
  return lines.join('\n')
}

function planJson(plan: PortingPlan): string {
  return JSON.stringify({ dryRun: true, ...plan }, null, 2)
}

function resultText(result: PortingResult): string {
  const lines = [
    `port        ${result.runId}  ${result.itemId}${result.validationOnly === true ? '  validation-only simulation' : ''}`,
    `agent       ${result.agentId}`,
    `runner      ${result.runnerName}${result.model === null ? '' : ` (${result.model})`}`,
    `outcome     ${result.outcome}`,
    `worktree    ${result.worktreePath}`,
    `branch      ${result.branch}`,
    `base        ${result.baseCommit}`,
    `source      pinned commit ${result.sourceCommit ?? '(none cited)'}`,
    ...(result.headCommit === undefined
      ? ['commit      none (agent did not commit; diff stat recorded, Atlas did not commit)']
      : [`commit      ${result.headCommit}`]),
    `changed     ${result.changedFiles.length} file(s)`,
    ...result.changedFiles.map((file) => `  ${file}`),
    ...(result.targetDirty ? ['target      checkout was dirty; the worktree bases on HEAD'] : []),
    `transcript  ${result.transcriptPath}`,
    ...(result.skippedRelease === true
      ? ['assignment  release skipped: the item was reassigned during the run']
      : []),
    ...(result.sourceDelta !== undefined
      ? ['source      MODIFIED during the run (see outcome.json)']
      : []),
    result.outcome === 'succeeded'
      ? 'assignment  stays assigned to the holder for the proof-return step'
      : 'assignment  released; the worktree is kept for inspection',
  ]
  if (result.error !== undefined)
    lines.push(`error       ${result.error.code}: ${result.error.message}`)
  return lines.join('\n')
}

function resultJson(result: PortingResult): string {
  return JSON.stringify({ dryRun: false, ...result }, null, 2)
}
