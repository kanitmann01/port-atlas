import {
  type ProvingPlan,
  type ProvingResult,
  planProving,
  provePortedItem,
} from '../../core/porting/prove.ts'
import { loadWorkspace } from '../../core/workspace/config.ts'
import type { BehaviourCheckKind } from '../../shared/vocab.ts'
import { BEHAVIOUR_CHECK_KINDS } from '../../shared/vocab.ts'
import { type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import type { CliIo } from '../render.ts'
import { EXIT_FAILURE, EXIT_OK } from './shared.ts'

/**
 * `atlas run prove --item <id>`: machine-generated proof (ticket #150).
 * Runs the declared target test command argv directly (no shell) inside
 * the latest successful porting worktree, captures its output under the
 * workspace cache, and returns the proof through the board return as the
 * assignment holder. The command comes from repeated --test-command
 * flags when given, else porting.testCommand in atlas.config.json; the
 * check kind likewise from --check-kind, else porting.checkKind, else
 * unit. --dry-run prints the plan and writes nothing.
 */
export async function runProveCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const allowed = new Set([
    'item',
    'agent',
    'test-command',
    'check-kind',
    'timeout',
    'dry-run',
    'json',
    'help',
  ])
  for (const name of parsed.flags.keys()) {
    if (!allowed.has(name)) throw new UsageError(`Unknown flag for run prove: --${name}`)
  }
  if (parsed.positionals.length !== 1 || parsed.positionals[0] !== 'prove') {
    throw new UsageError('atlas run prove takes no argument beyond the prove task')
  }
  const itemId = stringFlag(parsed, 'item')
  if (itemId === undefined || itemId.trim() === '') {
    throw new UsageError(
      'atlas run prove needs --item <id>: it proves the assigned item whose porting worktree it tests',
    )
  }
  const timeoutMs = parseTimeout(stringFlag(parsed, 'timeout'))
  const checkKind = parseCheckKind(stringFlag(parsed, 'check-kind'))
  const workspace = loadWorkspace(io.cwd)
  const repeated = parsed.repeated.get('test-command') ?? []
  if (repeated.some((part) => part.trim() === '')) {
    throw new UsageError(
      '--test-command needs a non-empty argv part; use --test-command=<part> for a part that starts with dashes, for example --test-command=--run',
    )
  }
  const testCommand = repeated.length > 0 ? repeated : (workspace.config.porting?.testCommand ?? [])
  const kind = checkKind ?? workspace.config.porting?.checkKind
  const agentId = stringFlag(parsed, 'agent')

  if (parsed.flags.get('dry-run') === true) {
    const plan = planProving({
      workspace,
      itemId,
      ...(agentId === undefined ? {} : { agentId }),
      testCommand,
      ...(kind === undefined ? {} : { checkKind: kind }),
    })
    io.stdout(parsed.json ? planJson(plan) : planText(plan))
    return EXIT_OK
  }

  const controller = new AbortController()
  const onSigint = (): void => {
    controller.abort()
  }
  process.once('SIGINT', onSigint)
  try {
    const result = await provePortedItem({
      workspace,
      itemId,
      ...(agentId === undefined ? {} : { agentId }),
      testCommand,
      ...(kind === undefined ? {} : { checkKind: kind }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      signal: controller.signal,
    })
    io.stdout(parsed.json ? resultJson(result) : resultText(result))
    return result.outcome === 'passed' ? EXIT_OK : EXIT_FAILURE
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

function parseCheckKind(raw: string | undefined): BehaviourCheckKind | undefined {
  if (raw === undefined) return undefined
  if ((BEHAVIOUR_CHECK_KINDS as readonly string[]).includes(raw)) {
    return raw as BehaviourCheckKind
  }
  throw new UsageError(`--check-kind needs one of ${BEHAVIOUR_CHECK_KINDS.join(', ')}, got ${raw}`)
}

function planText(plan: ProvingPlan): string {
  const lines = [
    `prove       dry-run ${plan.itemId} (criteria revision ${plan.criteriaRevision})`,
    `holder      ${plan.holderAgentId}`,
    `porting     ${plan.portingRunId}`,
    `worktree    ${plan.worktreePath}`,
    `base        ${plan.baseCommit}`,
    `head        ${plan.headCommit}`,
    `command     ${plan.testCommand.join(' ')}`,
    `check-kind  ${plan.checkKind}`,
    `criteria    ${plan.criteriaCount} behaviour check(s), one suite run covering each`,
    'writes      nothing: no proof, no test run, no events, no job',
  ]
  return lines.join('\n')
}

function planJson(plan: ProvingPlan): string {
  return JSON.stringify({ dryRun: true, ...plan }, null, 2)
}

function resultText(result: ProvingResult): string {
  const lines = [
    `prove       ${result.proveRunId}  ${result.itemId}`,
    `holder      ${result.holderAgentId}`,
    `porting     ${result.portingRunId}`,
    `outcome     ${result.outcome} (test exit ${result.exitCode})`,
    `checks      ${result.passedChecks}/${result.checksCount} passed`,
    `skipped     ${result.skipped === null ? 'unknown' : result.skipped}`,
    result.testsExecuted
      ? `tests       executed (${result.testsExecutedCount ?? 0} parsed from output)`
      : 'tests       unknown (no parseable executed count in the output; exit evidence stands alone)',
    `worktree    ${result.worktreePath}`,
    `base        ${result.baseCommit}`,
    `head        ${result.headCommit}`,
    `command     ${result.testCommand.join(' ')}`,
    `evidence    sha256:${result.evidenceDigest}`,
    `log         ${result.logRelativePath}`,
    `leanness    production ${result.leanness.productionLoc} lines, test ${result.leanness.testLoc} lines, ${result.leanness.singleUseHelpers.length} single-use helper(s)`,
    `card        ${result.card.column}: ${result.card.reason}`,
  ]
  if (result.failReasons.length > 0) {
    lines.push(`failed      ${result.failReasons.join('; ')}`)
  }
  if (result.outcome === 'passed') {
    lines.push(
      'next        owner gates remain: exception and breach approvals, then done confirmation',
    )
  } else {
    lines.push('next        proof returned with failed checks; fix the port and re-prove')
  }
  return lines.join('\n')
}

function resultJson(result: ProvingResult): string {
  return JSON.stringify({ dryRun: false, ...result }, null, 2)
}
