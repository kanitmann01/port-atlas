import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { loadIdentityStore } from '../../core/identity/store.ts'
import {
  type ReanchorValidationProofResult,
  reanchorValidationProof,
} from '../../core/porting/reanchor.ts'
import { loadWorkspace } from '../../core/workspace/config.ts'
import { type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import { authenticateCliIdentity, presentedCredential } from '../identity-credentials.ts'
import type { CliIo } from '../render.ts'
import { EXIT_OK } from './shared.ts'

/**
 * `atlas run reanchor --item <id>` (ticket #214): migrates an older
 * validation-only proof to the promoted commit recorded by the product
 * validation promotion event, without touching specs, suites, verifier
 * evidence, production records or the target checkout.
 */
export async function runReanchorCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const allowed = new Set([
    'item',
    'identity',
    'identity-credential',
    'credential',
    'credential-file',
    'json',
    'help',
  ])
  for (const name of parsed.flags.keys()) {
    if (!allowed.has(name)) throw new UsageError(`Unknown flag for run reanchor: --${name}`)
  }
  if (parsed.positionals.length !== 1 || parsed.positionals[0] !== 'reanchor') {
    throw new UsageError('atlas run reanchor takes no argument beyond the reanchor task')
  }
  const itemId = stringFlag(parsed, 'item')
  if (itemId === undefined || itemId.trim() === '') {
    throw new UsageError('atlas run reanchor needs --item <id>')
  }
  const workspace = loadWorkspace(io.cwd)
  const store = loadIdentityStore(workspace.registryDir)
  if (presentedCredential(parsed, io) === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.identityCredentialRequired,
      message: 'Validation proof re-anchoring requires an explicit validation identity credential',
      why: 'the migration writes a validation-only proof snapshot and event, so the acting identity must be authenticated',
      fix: 'Pass --identity <validation id> --credential-file <file>, then retry',
      preserved: 'nothing was changed: no proof was updated',
    })
  }
  const identity = authenticateCliIdentity({
    registryDir: workspace.registryDir,
    parsed,
    io,
    store,
  })
  const result = reanchorValidationProof({
    workspace,
    itemId,
    identity,
  })
  io.stdout(parsed.json ? resultJson(result) : resultText(result))
  return EXIT_OK
}

function resultText(result: ReanchorValidationProofResult): string {
  return [
    `reanchor    ${result.itemId}  ${result.status}  validation-only proof`,
    `run         ${result.runId}`,
    `head        ${result.previousHead} -> ${result.headCommit}`,
    `tree        ${result.previousTreeHash} -> ${result.treeHash}`,
  ].join('\n')
}

function resultJson(result: ReanchorValidationProofResult): string {
  return JSON.stringify(result, null, 2)
}
