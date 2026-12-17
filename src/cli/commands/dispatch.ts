import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { parseArgs, UsageError } from '../args.ts'
import * as importCli from '../import.ts'
import type { CliIo } from '../render.ts'
import { usageText } from '../usage.ts'
import { acceptanceCommand } from './acceptance.ts'
import { buildCommand } from './build.ts'
import { mcpCommand, publishChecklistCommand, pullChecklistCommand } from './checklist.ts'
import { identityCommand } from './identity.ts'
import { initCommand } from './init.ts'
import { issuesCommand } from './issues.ts'
import { itemCommand } from './item.ts'
import { runCommand } from './run.ts'
import { serveCommand } from './serve.ts'
import {
  EXIT_FAILURE,
  EXIT_OK,
  EXIT_USAGE,
  jsonRequested,
  printError,
  VALUE_FLAGS,
} from './shared.ts'
import { statusCommand } from './status.ts'
import { syncCommand } from './sync.ts'

/**
 * The command line: argv in, exit code and output out. Every command answers
 * with text, or with JSON when --json is given; every error carries a code.
 */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  try {
    const parsed = parseArgs(argv, {
      valueFlags: VALUE_FLAGS,
      repeatableFlags: [
        ...importCli.IMPORT_VALUE_FLAGS,
        'node',
        'feature',
        'test-command',
        'unit',
        'file',
        'include-unit',
        'exclude-unit',
        'exclude-reason',
      ],
    })
    if (parsed.help) {
      io.stdout(usageText())
      return EXIT_OK
    }
    if (parsed.command === null) {
      io.stderr(usageText())
      return EXIT_USAGE
    }
    switch (parsed.command) {
      case 'init':
        return await initCommand(parsed, io)
      case 'build':
        return await buildCommand(parsed, io)
      case 'status':
        return await statusCommand(parsed, io)
      case 'item':
        return await itemCommand(parsed, io)
      case 'identity':
        return await identityCommand(parsed, io)
      case 'discover': {
        const { discoverCommand } = await import('./discover.ts')
        return await discoverCommand(parsed, io)
      }
      case 'scope': {
        const { scopeCommand } = await import('./scope.ts')
        return await scopeCommand(parsed, io)
      }
      case 'acceptance':
        return await acceptanceCommand(parsed, io)
      case 'issues':
        return await issuesCommand(parsed, io)
      case 'sync':
        return await syncCommand(parsed, io)
      case 'serve':
        return await serveCommand(parsed, io)
      case 'run':
        return await runCommand(parsed, io)
      case 'publish-checklist':
        return await publishChecklistCommand(parsed, io)
      case 'pull-checklist':
        return await pullChecklistCommand(parsed, io)
      case 'mcp':
        return await mcpCommand(parsed, io)
      default:
        throw new UsageError(`Unknown command: ${parsed.command}`)
    }
  } catch (error) {
    if (error instanceof UsageError) {
      printError(
        new AtlasError({
          code: ATLAS_CODES.usage,
          message: error.message,
          why: error.why ?? 'The command line did not match any command or option atlas knows',
          fix: error.fix ?? 'Run atlas --help for usage',
          preserved: error.preserved ?? 'nothing was changed: the command did not run',
        }),
        io,
        jsonRequested(argv),
      )
      return EXIT_USAGE
    }
    if (error instanceof AtlasError) {
      printError(error, io, jsonRequested(argv))
      return EXIT_FAILURE
    }
    throw error
  }
}
