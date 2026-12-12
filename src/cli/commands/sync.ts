import { loadWorkspace } from '../../core/workspace/config.ts'
import { syncTickets } from '../../tracker/sync.ts'
import { assertFlags, type ParsedArgs } from '../args.ts'
import type { CliIo } from '../render.ts'
import { EXIT_OK } from './shared.ts'

export async function syncCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  assertFlags(parsed, ['full'])
  const workspace = loadWorkspace(io.cwd)
  const summary = await syncTickets({
    workspace,
    full: parsed.flags.get('full') === true,
    env: io.env,
  })
  if (parsed.json) {
    io.stdout(JSON.stringify(summary, null, 2))
  } else {
    const { tickets } = summary
    const lines = [
      `repository ${summary.repository.owner}/${summary.repository.name}${summary.full ? ' (full sync)' : ''}`,
      `requests   ${summary.requests}`,
      `fetched    ${summary.fetched} records${summary.shortCircuited ? ' (nothing changed: the conditional request answered 304)' : ''}${summary.conditionalSkipped ? ' (the ETag was refused by the tool, so the page was read without it)' : ''}`,
      `tickets    open ${tickets.open}, closed ${tickets.closed}, merged ${tickets.merged} (${tickets.total} total)`,
      ...(summary.full ? [`removed    ${summary.removed} cached tickets no longer on GitHub`] : []),
      `linked     ${summary.linked} tickets linked to an item`,
      `watermark  ${summary.watermark ?? 'none'}`,
      `took       ${summary.durationMs} ms`,
    ]
    io.stdout(lines.join('\n'))
    for (const warning of summary.warnings) io.stderr(`warning    ${warning}`)
  }
  return EXIT_OK
}
