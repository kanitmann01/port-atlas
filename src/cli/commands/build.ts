import { loadWorkspace } from '../../core/workspace/config.ts'
import { buildGraph } from '../../extract/build.ts'
import { assertFlags, type ParsedArgs, stringFlag } from '../args.ts'
import * as importCli from '../import.ts'
import { type CliIo, cell, shortCommit } from '../render.ts'
import { EXIT_OK } from './shared.ts'

export async function buildCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  assertFlags(parsed, ['source-commit', 'target-commit', 'import', 'import-commit'])
  const workspace = loadWorkspace(io.cwd)
  const summary = await buildGraph({
    workspace,
    sourceCommit: stringFlag(parsed, 'source-commit'),
    targetCommit: stringFlag(parsed, 'target-commit'),
    imports: importCli.importRequests(parsed, workspace),
    env: io.env,
  })
  if (parsed.json) {
    io.stdout(
      JSON.stringify(
        {
          buildId: summary.buildId,
          builtAt: summary.metadata.builtAt,
          substrate: summary.metadata.substrate,
          substrateVersion: summary.metadata.substrateVersion,
          repositories: summary.repositories,
          nodes: summary.nodes,
          edges: summary.edges,
          byRepo: summary.byRepo,
          replacedBuilds: summary.replacedBuilds,
          extractors: summary.extractors,
          ...importCli.importJsonFields(summary),
          warnings: summary.warnings,
          durationMs: summary.durationMs,
        },
        null,
        2,
      ),
    )
  } else {
    const counts = Object.entries(summary.byRepo)
      .map(([name, count]) => `${name} ${count.nodes}/${count.edges}`)
      .join(', ')
    const lines = [
      `build      ${summary.buildId.slice(0, 8)}  ${summary.metadata.substrate} ${summary.metadata.substrateVersion ?? 'unknown'}`,
    ]
    for (const repository of summary.repositories) {
      lines.push(
        `pinned     ${cell(repository.role, 7)} ${cell(repository.name, 14)} ${shortCommit(repository.commit)}`,
      )
    }
    lines.push(...importCli.importLines(summary))
    lines.push(
      `graph      ${summary.nodes} nodes, ${summary.edges} edges${counts === '' ? '' : ` (${counts})`}`,
    )
    for (const extractor of summary.extractors) {
      const totals = Object.entries(extractor.summary)
        .map(([key, value]) => `${key} ${value}`)
        .join(', ')
      lines.push(
        `extractor  ${extractor.name} (${extractor.repo}, ${extractor.kind})${totals === '' ? '' : `: ${totals}`}`,
      )
    }
    if (summary.replacedBuilds > 0) {
      const plural = summary.replacedBuilds === 1 ? '' : 's'
      lines.push(`replaced   ${summary.replacedBuilds} earlier build${plural} of the same pins`)
    }
    lines.push(`took       ${summary.durationMs} ms`)
    io.stdout(lines.join('\n'))
    for (const warning of summary.warnings) {
      const where = warning.line === undefined ? warning.path : `${warning.path}:${warning.line}`
      io.stderr(`warning    ${warning.extractor} ${where}: ${warning.message}`)
    }
    for (const text of importCli.importWarningTexts(summary)) io.stderr(`warning    ${text}`)
  }
  return EXIT_OK
}
