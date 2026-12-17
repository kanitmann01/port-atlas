import type { AtlasError } from '../../core/errors.ts'
import * as importCli from '../import.ts'
import { type CliIo, errorPayload, errorText } from '../render.ts'

export const EXIT_OK = 0
export const EXIT_FAILURE = 1
export const EXIT_USAGE = 2

export const VALUE_FLAGS = [
  'source',
  'target',
  'source-name',
  'target-name',
  'owner',
  'substrate',
  'runner',
  'model',
  'source-commit',
  'target-commit',
  'port',
  'concurrency',
  ...importCli.IMPORT_VALUE_FLAGS,
  'only',
  'job',
  'checklist-path',
  'item',
  'by',
  'decision',
  'who',
  'title',
  'area',
  'proof-digest',
  'absorbing',
  'node',
  'feature',
  'agent',
  'timeout',
  'check-kind',
  'test-command',
  'identity',
  'identity-credential',
  'credential',
  'credential-file',
  'id',
  'kind',
  'name',
  'to',
  'scope',
  'evidence-revision',
  'valid-from',
  'valid-until',
  'reason',
  'grant',
  'workspace',
  'select',
  'capability',
  'unit',
  'file',
  'include-unit',
  'exclude-unit',
  'exclude-reason',
  'order',
  'estimate-points',
  'estimate-note',
  'notes',
  'plan',
  'patch',
  'revision',
  'suite',
  'suite-version',
  'from',
  'escalation',
  'resolution',
] as const

export function jsonRequested(argv: readonly string[]): boolean {
  return argv.includes('--json')
}

export function printError(error: AtlasError, io: CliIo, json: boolean): void {
  io.stderr(json ? JSON.stringify(errorPayload(error), null, 2) : errorText(error))
}
