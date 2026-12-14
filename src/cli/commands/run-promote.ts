import {
  type PromotionPlan,
  type PromotionResult,
  planPromotion,
  promotePortedItem,
} from '../../core/porting/promote.ts'
import { loadWorkspace } from '../../core/workspace/config.ts'
import { type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import type { CliIo } from '../render.ts'
import { EXIT_OK } from './shared.ts'

/**
 * `atlas run promote --item <id>`: governed promotion (ticket #159).
 * Commits the proven porting worktree diff on its port branch and
 * fast-forwards the target HEAD to it, requiring the latest successful
 * porting outcome, passed machine proof, and the assignment still held by
 * that run's agent. Atlas acts on behalf of the holder; there is no
 * caller agent flag. --dry-run prints the plan and writes nothing.
 * Coded refusals throw AtlasError and exit 1 through the dispatcher.
 */
export function runPromoteCommand(parsed: ParsedArgs, io: CliIo): number {
  const allowed = new Set(['item', 'dry-run', 'json', 'help'])
  for (const name of parsed.flags.keys()) {
    if (!allowed.has(name)) throw new UsageError(`Unknown flag for run promote: --${name}`)
  }
  if (parsed.positionals.length !== 1 || parsed.positionals[0] !== 'promote') {
    throw new UsageError('atlas run promote takes no argument beyond the promote task')
  }
  const itemId = stringFlag(parsed, 'item')
  if (itemId === undefined || itemId.trim() === '') {
    throw new UsageError(
      'atlas run promote needs --item <id>: it promotes the proven porting worktree of that item',
    )
  }
  const workspace = loadWorkspace(io.cwd)

  if (parsed.flags.get('dry-run') === true) {
    const plan = planPromotion({ workspace, itemId })
    io.stdout(parsed.json ? planJson(plan) : planText(plan))
    return EXIT_OK
  }

  const result = promotePortedItem({ workspace, itemId })
  io.stdout(parsed.json ? resultJson(result) : resultText(result))
  return EXIT_OK
}

function planText(plan: PromotionPlan): string {
  const lines = [
    `promote     dry-run ${plan.itemId} (${plan.itemTitle})`,
    `holder      ${plan.holderAgentId}`,
    `porting     ${plan.portingRunId}`,
    `worktree    ${plan.worktreePath}`,
    `branch      ${plan.branch}`,
    `base        ${plan.baseCommit}`,
    `head        ${plan.headCommit}`,
    `target      ${plan.targetPath} at ${plan.targetHead}`,
    `changed     ${plan.changedFiles.length} file(s)`,
    ...plan.changedFiles.map((path) => `  ${path}`),
    'writes      nothing: no commit, no events, no job, no target change',
  ]
  return lines.join('\n')
}

function planJson(plan: PromotionPlan): string {
  return JSON.stringify({ dryRun: true, ...plan }, null, 2)
}

function resultText(result: PromotionResult): string {
  const lines = [
    `promote     ${result.itemId} (${result.itemTitle})`,
    `holder      ${result.holderAgentId}`,
    `porting     ${result.portingRunId}`,
    `branch      ${result.branch}`,
    `commit      ${result.commit}${result.committedByPromote ? '' : ' (already on the branch; promoted as-is)'}`,
    `target      ${result.targetHeadBefore} -> ${result.targetHeadAfter}`,
    `worktree    ${result.worktreePath}`,
    `changed     ${result.changedFiles.length} file(s)`,
    ...result.changedFiles.map((path) => `  ${path}`),
    ...(result.skippedQueueRelease === true
      ? ['assignment  release skipped: the item was reassigned or release failed']
      : []),
    'next        atlas build pins the new target HEAD; the worktree and branch are left in place',
  ]
  return lines.join('\n')
}

function resultJson(result: PromotionResult): string {
  return JSON.stringify({ dryRun: false, ...result }, null, 2)
}
