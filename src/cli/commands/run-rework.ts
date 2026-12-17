import { resolve } from 'node:path'
import { loadIdentityStore } from '../../core/identity/store.ts'
import { reworkValidationItem, type ValidationReworkResult } from '../../core/porting/rework.ts'
import { loadQueueRecordForActor } from '../../core/queue/store.ts'
import { requirePortItem } from '../../core/registry/items.ts'
import { loadWorkspace } from '../../core/workspace/config.ts'
import { type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import { verifyHolderCredential } from '../identity-credentials.ts'
import type { CliIo } from '../render.ts'
import { EXIT_OK } from './shared.ts'

/**
 * `atlas run rework --item <id> --patch <file>` (ticket #214): a
 * validation-only correction path. It applies an explicit unified diff to a
 * fresh canonical validation port worktree based on the accumulated
 * validation base and records a normal validation-only porting outcome;
 * proving, promotion and verification then run through their usual tasks.
 */
export async function runReworkCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const allowed = new Set([
    'item',
    'patch',
    'agent',
    'identity-credential',
    'credential',
    'credential-file',
    'json',
    'help',
  ])
  for (const name of parsed.flags.keys()) {
    if (!allowed.has(name)) throw new UsageError(`Unknown flag for run rework: --${name}`)
  }
  if (parsed.positionals.length !== 1 || parsed.positionals[0] !== 'rework') {
    throw new UsageError('atlas run rework takes no argument beyond the rework task')
  }
  const itemId = stringFlag(parsed, 'item')
  if (itemId === undefined || itemId.trim() === '') {
    throw new UsageError('atlas run rework needs --item <id>')
  }
  const patch = stringFlag(parsed, 'patch')
  if (patch === undefined || patch.trim() === '') {
    throw new UsageError('atlas run rework needs --patch <file> with a unified diff correction')
  }
  const agentId = stringFlag(parsed, 'agent')
  const workspace = loadWorkspace(io.cwd)
  const store = loadIdentityStore(workspace.registryDir)
  const queue = loadQueueRecordForActor(workspace.registryDir, { validationOnly: true })
  const entry = queue.entries.find((candidate) => candidate.itemId === itemId)
  const holder = entry?.state === 'assigned' ? entry.assignment?.agentId : undefined
  if (holder !== undefined && store.identities.some((identity) => identity.id === holder)) {
    verifyHolderCredential({
      registryDir: workspace.registryDir,
      identityId: holder,
      parsed,
      io,
      store,
    })
  }
  requirePortItem(workspace.registryDir, itemId)
  const result = reworkValidationItem({
    workspace,
    itemId,
    patchPath: resolve(io.cwd, patch),
    ...(agentId === undefined ? {} : { agentId }),
  })
  io.stdout(parsed.json ? resultJson(result) : resultText(result))
  return EXIT_OK
}

function resultText(result: ValidationReworkResult): string {
  return [
    `rework      ${result.runId}  ${result.itemId} validation-only simulation`,
    `agent       ${result.agentId}`,
    `worktree    ${result.worktreePath}`,
    `branch      ${result.branch}`,
    `base        ${result.baseCommit}`,
    `tree        ${result.treeHash ?? '(none)'}`,
    `changed     ${result.changedFiles.length} file(s)`,
    ...result.changedFiles.map((file) => `  ${file}`),
    `outcome     ${result.runFolder}/outcome.json`,
  ].join('\n')
}

function resultJson(result: ValidationReworkResult): string {
  return JSON.stringify({ dryRun: false, ...result }, null, 2)
}
