import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { ExecutableNotFoundError } from '../core/exec/exec.ts'
import {
  CACHE_DIR,
  CONFIG_FILE,
  initWorkspace,
  loadWorkspace,
  REGISTRY_DIR,
} from '../core/workspace/config.ts'
import { buildGraph } from '../extract/build.ts'
import { originRepository } from '../extract/git.ts'
import { statusReport } from '../extract/status.ts'
import { SERVER_CODES } from '../server/codes.ts'
import { defaultConsoleDir, packageVersion } from '../server/paths.ts'
import { startServer } from '../server/serve.ts'
import { formatAge, type SyncStatus, syncStatus, syncTickets } from '../tracker/sync.ts'
import { assertFlags, type ParsedArgs, parseArgs, stringFlag, UsageError } from './args.ts'
import { type CliIo, cell, errorPayload, errorText, shortCommit } from './render.ts'
import { usageText } from './usage.ts'

export const EXIT_OK = 0
export const EXIT_FAILURE = 1
export const EXIT_USAGE = 2

const VALUE_FLAGS = [
  'source',
  'target',
  'owner',
  'substrate',
  'runner',
  'source-commit',
  'target-commit',
  'port',
] as const

function jsonRequested(argv: readonly string[]): boolean {
  return argv.includes('--json')
}

function printError(error: AtlasError, io: CliIo, json: boolean): void {
  io.stderr(json ? JSON.stringify(errorPayload(error), null, 2) : errorText(error))
}

/**
 * The command line: argv in, exit code and output out. Every command answers
 * with text, or with JSON when --json is given; every error carries a code.
 */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  try {
    const parsed = parseArgs(argv, { valueFlags: VALUE_FLAGS })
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
      case 'sync':
        return await syncCommand(parsed, io)
      case 'serve':
        return await serveCommand(parsed, io)
      default:
        throw new UsageError(`Unknown command: ${parsed.command}`)
    }
  } catch (error) {
    if (error instanceof UsageError) {
      printError(
        new AtlasError({
          code: ATLAS_CODES.usage,
          message: error.message,
          why: 'The command line did not match any command or option atlas knows',
          fix: 'Run atlas --help for usage',
          preserved: 'nothing was changed: the command did not run',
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

async function initCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  assertFlags(parsed, ['source', 'target', 'owner', 'substrate', 'runner'])
  const substrate = stringFlag(parsed, 'substrate')
  if (substrate !== undefined && substrate !== 'graphify' && substrate !== 'graphify-ts') {
    throw new UsageError(
      `Unknown substrate adapter: ${substrate} (expected graphify or graphify-ts)`,
    )
  }
  const { workspace, created } = await initWorkspace({
    root: io.cwd,
    source: stringFlag(parsed, 'source'),
    target: stringFlag(parsed, 'target'),
    owner: stringFlag(parsed, 'owner'),
    substrate,
    runner: stringFlag(parsed, 'runner'),
    readOrigin: async (repositoryPath) => {
      try {
        return await originRepository(repositoryPath, { env: io.env })
      } catch (error) {
        if (error instanceof ExecutableNotFoundError) {
          throw new AtlasError({
            code: ATLAS_CODES.gitMissing,
            message: 'git is not installed or not on PATH',
            why: "init reads each repository's origin remote with git",
            fix: 'Install git from https://git-scm.com and make sure it is on PATH',
            preserved: 'nothing was changed: no workspace files were written',
          })
        }
        throw error
      }
    },
  })
  if (parsed.json) {
    io.stdout(
      JSON.stringify(
        {
          workspace: workspace.root,
          config: CONFIG_FILE,
          registry: REGISTRY_DIR,
          cache: CACHE_DIR,
          created,
          repositories: workspace.config.repositories,
          adapters: workspace.config.adapters,
          runner: workspace.config.runner,
        },
        null,
        2,
      ),
    )
  } else {
    const lines = [
      `workspace  ${workspace.root}`,
      `config     ${CONFIG_FILE}${created ? '' : ' (kept the existing configuration)'}`,
      `registry   ${REGISTRY_DIR}`,
      `cache      ${CACHE_DIR} (ignored)`,
    ]
    for (const repository of workspace.config.repositories) {
      lines.push(
        `${cell(repository.role, 7)} ${cell(repository.name, 14)} -> ${repository.path} (${repository.github.owner}/${repository.github.name})`,
      )
    }
    lines.push(`substrate  ${workspace.config.adapters.substrate}`)
    lines.push(`runner     ${workspace.config.runner}`)
    io.stdout(lines.join('\n'))
  }
  return EXIT_OK
}

async function buildCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  assertFlags(parsed, ['source-commit', 'target-commit'])
  const workspace = loadWorkspace(io.cwd)
  const summary = await buildGraph({
    workspace,
    sourceCommit: stringFlag(parsed, 'source-commit'),
    targetCommit: stringFlag(parsed, 'target-commit'),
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
  }
  return EXIT_OK
}

/** The sync section of the status output: never synced, or its last state. */
function syncText(sync: SyncStatus | null): string {
  if (sync === null) return 'sync       never (run atlas sync)'
  const { tickets } = sync
  return (
    `sync       ${formatAge(sync.ageMs)} ago (${sync.lastSyncAt}), ` +
    `watermark ${sync.watermark ?? 'none'}, ` +
    `${tickets.total} tickets (open ${tickets.open}, closed ${tickets.closed}, ` +
    `merged ${tickets.merged}), ${sync.linked} linked`
  )
}

async function statusCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  assertFlags(parsed, [])
  const workspace = loadWorkspace(io.cwd)
  const report = await statusReport(workspace, { env: io.env })
  // The graph report comes from extract; the sync section from the tracker,
  // combined here because neither module may import the other.
  const sync = syncStatus(workspace)
  if (parsed.json) {
    io.stdout(JSON.stringify({ ...report, sync }, null, 2))
  } else {
    const lines = [`workspace  ${report.workspace}`]
    if (report.build === null) {
      lines.push('build      none (run atlas build)')
    } else {
      lines.push(
        `build      ${report.build.id.slice(0, 8)}  ${report.build.substrate} ${report.build.substrateVersion ?? 'unknown'}  ${report.build.builtAt}`,
      )
    }
    for (const repository of report.repositories) {
      lines.push(
        `${cell(repository.role, 7)} ${cell(repository.name, 14)} ` +
          `pinned ${cell(shortCommit(repository.pinnedCommit), 7)}  ` +
          `head ${cell(shortCommit(repository.head), 7)}  ` +
          `nodes ${cell(String(repository.nodes), 6)} edges ${cell(String(repository.edges), 6)} ` +
          `${repository.stale ? 'stale' : 'fresh'}`,
      )
      for (const [extractor, counts] of Object.entries(repository.byExtractor)) {
        lines.push(
          `  ${cell(extractor, 24)} nodes ${cell(String(counts.nodes), 6)} edges ${counts.edges}`,
        )
      }
    }
    const totalNodes = report.repositories.reduce((sum, repository) => sum + repository.nodes, 0)
    const totalEdges = report.repositories.reduce((sum, repository) => sum + repository.edges, 0)
    lines.push(
      `graph      ${totalNodes} nodes, ${totalEdges} edges, ${report.stale ? 'stale' : 'fresh'}`,
    )
    lines.push(syncText(sync))
    io.stdout(lines.join('\n'))
  }
  return EXIT_OK
}

async function syncCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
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

async function serveCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  assertFlags(parsed, ['port'])
  const portText = stringFlag(parsed, 'port')
  let port = 0
  if (portText !== undefined) {
    if (!/^\d+$/.test(portText) || Number(portText) > 65535) {
      throw new UsageError(`--port must be a number from 0 to 65535, got ${portText}`)
    }
    port = Number(portText)
  }
  const workspace = loadWorkspace(io.cwd)
  const consoleDir = defaultConsoleDir()
  if (!existsSync(join(consoleDir, 'index.html'))) {
    throw new AtlasError({
      code: SERVER_CODES.consoleMissing,
      message: 'The console is not built',
      why: `${consoleDir} has no index.html`,
      fix: 'Run pnpm build in the Port Atlas folder, then run atlas serve again',
    })
  }
  const running = await startServer({
    workspace,
    version: packageVersion(),
    port,
    env: io.env,
    status: () => statusReport(workspace, { env: io.env }),
    runBuild: (onProgress) => buildGraph({ workspace, env: io.env, onProgress }),
  })
  if (parsed.json) {
    io.stdout(JSON.stringify({ url: running.url, host: '127.0.0.1', port: running.port }, null, 2))
  } else {
    io.stdout(`console  ${running.url}`)
    io.stdout('Press Ctrl+C to stop.')
  }
  await new Promise<void>((resolveStop) => {
    const stop = (): void => {
      void running.close().finally(() => resolveStop())
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  })
  return EXIT_OK
}
