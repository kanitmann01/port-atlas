import {
  checkChecklistDrift,
  publishChecklist,
  pullChecklist,
} from '../../core/checklist/publish.ts'
import { loadWorkspace, repositoryByRole, repositoryPath } from '../../core/workspace/config.ts'
import { serveAtlasMcpStdio } from '../../mcp/server.ts'
import { assertFlags, type ParsedArgs, stringFlag } from '../args.ts'
import type { CliIo } from '../render.ts'
import { EXIT_FAILURE, EXIT_OK } from './shared.ts'

/**
 * The checklist commands (ticket #74): publish-checklist writes the
 * Markdown checklist to the configured path in the target repository and
 * changes nothing else there; pull-checklist imports ticked boxes only;
 * --check on either reports drift with the differing ids and exits 1 when
 * the published file differs. `mcp` serves the stdio MCP tools and speaks
 * only the protocol on stdout.
 */

function targetDir(parsedWorkspace: ReturnType<typeof loadWorkspace>): string {
  const target = repositoryByRole(parsedWorkspace.config, 'target')
  return repositoryPath(parsedWorkspace, target)
}

function configuredPath(
  parsed: ParsedArgs,
  workspace: ReturnType<typeof loadWorkspace>,
): string | undefined {
  return stringFlag(parsed, 'checklist-path') ?? workspace.config.checklist?.path
}

export async function publishChecklistCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  assertFlags(parsed, ['check', 'checklist-path'])
  const workspace = loadWorkspace(io.cwd)
  const input = {
    registryDir: workspace.registryDir,
    targetDir: targetDir(workspace),
    checklistPath: configuredPath(parsed, workspace),
  }
  if (parsed.flags.get('check') === true) {
    const drift = checkChecklistDrift(input)
    if (parsed.json) io.stdout(JSON.stringify(drift, null, 2))
    else if (drift.drift) {
      io.stdout(
        [
          `checklist  drift at ${drift.path}`,
          ...drift.differingIds.map((id) => `drift      ${id}`),
        ].join('\n'),
      )
    } else {
      io.stdout(`checklist  ${drift.path} matches the registry`)
    }
    return drift.drift ? EXIT_FAILURE : EXIT_OK
  }
  const result = publishChecklist(input)
  if (parsed.json) io.stdout(JSON.stringify(result, null, 2))
  else io.stdout(`checklist  published ${result.entries} entries to ${result.path}`)
  return EXIT_OK
}

export async function pullChecklistCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  assertFlags(parsed, ['check', 'checklist-path'])
  const workspace = loadWorkspace(io.cwd)
  const input = {
    registryDir: workspace.registryDir,
    targetDir: targetDir(workspace),
    checklistPath: configuredPath(parsed, workspace),
  }
  if (parsed.flags.get('check') === true) {
    const drift = checkChecklistDrift(input)
    if (parsed.json) io.stdout(JSON.stringify(drift, null, 2))
    else if (drift.drift) {
      io.stdout(
        [
          `checklist  drift at ${drift.path}`,
          ...drift.differingIds.map((id) => `drift      ${id}`),
        ].join('\n'),
      )
    } else {
      io.stdout(`checklist  ${drift.path} matches the registry`)
    }
    return drift.drift ? EXIT_FAILURE : EXIT_OK
  }
  const result = pullChecklist(input)
  if (parsed.json) io.stdout(JSON.stringify(result, null, 2))
  else {
    io.stdout(
      [
        `checklist  pulled from ${result.path}`,
        `imported   ${result.importedIds.length} ticked ${result.importedIds.length === 1 ? 'entry' : 'entries'}` +
          (result.importedIds.length === 0 ? '' : `: ${result.importedIds.join(', ')}`),
      ].join('\n'),
    )
  }
  return EXIT_OK
}

export async function mcpCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  assertFlags(parsed, [])
  const workspace = loadWorkspace(io.cwd)
  await serveAtlasMcpStdio({ registryDir: workspace.registryDir, workspace })
  return EXIT_OK
}
