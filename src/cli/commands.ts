import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { EventLog } from '../core/events/log.ts'
import { ExecutableNotFoundError } from '../core/exec/exec.ts'
import { GraphStore } from '../core/graph/store.ts'
import {
  CACHE_DIR,
  CONFIG_FILE,
  DB_FILE,
  initWorkspace,
  loadWorkspace,
  REGISTRY_DIR,
  repositoryByRole,
  type Workspace,
} from '../core/workspace/config.ts'
import {
  type BuildSummary,
  buildGraph,
  exportDirOf,
  type ImportRequest,
  openWorkspaceStore,
  pinnedCommit,
} from '../extract/build.ts'
import { originRepository } from '../extract/git.ts'
import { statusReport } from '../extract/status.ts'
import { SERVER_CODES } from '../server/codes.ts'
import { defaultConsoleDir, packageVersion } from '../server/paths.ts'
import { type RunningServer, type StartServerOptions, startServer } from '../server/serve.ts'
import { createRunner } from '../swarm/adapters.ts'
import { SliceCache } from '../swarm/cache.ts'
import {
  chooseRunner,
  describeRunner,
  type RunnerChoice,
  runnerEntry,
  selectRunner,
  unknownRunnerError,
} from '../swarm/detect.ts'
import { ontologyTaskDefinition } from '../swarm/ontology.ts'
import { planOntologySlices, sliceContent } from '../swarm/planning.ts'
import { type Preflight, preflight, sliceInputDigest } from '../swarm/rules.ts'
import {
  DEFAULT_CONCURRENCY,
  MAX_CONCURRENCY,
  type RunProgress,
  type RunResult,
  startRun,
} from '../swarm/run.ts'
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
  'concurrency',
  'import',
  'import-commit',
] as const

/** Flags that may repeat, once per repository. */
const REPEATABLE_FLAGS = ['import', 'import-commit'] as const

/** The tasks `atlas run` knows; only the ontology is implemented in this build. */
const RUN_TASKS = ['ontology', 'mining', 'mapping', 'all'] as const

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
    const parsed = parseArgs(argv, {
      valueFlags: VALUE_FLAGS,
      repeatableFlags: REPEATABLE_FLAGS,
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
      case 'sync':
        return await syncCommand(parsed, io)
      case 'serve':
        return await serveCommand(parsed, io)
      case 'run':
        return await runCommand(parsed, io)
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

/** One import warning in the --json payload: what happened, how many, and a few ids. */
interface ImportWarningJson {
  what: string
  count: number
  ids: string[]
}

/**
 * The import's warnings in one shape. They are kept apart from the extractor
 * warnings in `warnings`, whose shape is unchanged from before imports existed.
 */
function importWarnings(summary: BuildSummary): ImportWarningJson[] {
  const warnings: ImportWarningJson[] = []
  for (const imported of summary.imports) {
    if (imported.hyperedges > 0) {
      warnings.push({
        what: `import ${imported.repository}: hyperedges have no binary edge form`,
        count: imported.hyperedges,
        ids: imported.hyperedgeIds,
      })
    }
    if (imported.skippedNodes + imported.skippedEdges > 0) {
      warnings.push({
        what: `import ${imported.repository}: records skipped because the same id mapped twice`,
        count: imported.skippedNodes + imported.skippedEdges,
        ids: imported.skippedIds,
      })
    }
    const displaced = imported.merge.nodes.displaced + imported.merge.edges.displaced
    if (displaced > 0) {
      warnings.push({
        what: `import ${imported.repository}: records already in the build kept their code-only record`,
        count: displaced,
        ids: imported.displacedIds,
      })
    }
    const replaced = imported.merge.nodes.replaced + imported.merge.edges.replaced
    if (replaced > 0) {
      warnings.push({
        what: `import ${imported.repository}: parsed import records replaced a base proposal`,
        count: replaced,
        ids: imported.replacedIds,
      })
    }
  }
  return warnings
}

async function buildCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  assertFlags(parsed, ['source-commit', 'target-commit', 'import', 'import-commit'])
  const workspace = loadWorkspace(io.cwd)
  const imports = importRequests(parsed, workspace)
  const summary = await buildGraph({
    workspace,
    sourceCommit: stringFlag(parsed, 'source-commit'),
    targetCommit: stringFlag(parsed, 'target-commit'),
    imports,
    env: io.env,
  })
  if (parsed.json) {
    const importWarningEntries = importWarnings(summary)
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
          ...(summary.imports.length === 0 ? {} : { imports: summary.imports }),
          ...(importWarningEntries.length === 0 ? {} : { importWarnings: importWarningEntries }),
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
    for (const imported of summary.imports) {
      lines.push(
        `import     ${cell(imported.repository, 14)} ${imported.path}  at ${shortCommit(imported.commit)} added to ${shortCommit(imported.addedToCommit)}  ` +
          `${imported.nodes} nodes, ${imported.edges} edges ` +
          `(${imported.proposedNodes}/${imported.proposedEdges} proposed)`,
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
    for (const imported of summary.imports) {
      if (imported.hyperedges > 0) {
        const plural = imported.hyperedges === 1 ? '' : 's'
        io.stderr(
          `warning    import ${imported.repository}: ${imported.hyperedges} hyperedge${plural} skipped (n-ary records have no binary edge form)`,
        )
      }
      if (imported.skippedNodes > 0 || imported.skippedEdges > 0) {
        io.stderr(
          `warning    import ${imported.repository}: ${imported.skippedNodes} node(s) and ${imported.skippedEdges} edge(s) skipped (the same id mapped twice)`,
        )
      }
      const displaced = imported.merge.nodes.displaced + imported.merge.edges.displaced
      const replaced = imported.merge.nodes.replaced + imported.merge.edges.replaced
      if (displaced > 0 || replaced > 0) {
        io.stderr(
          `warning    import ${imported.repository}: kept ${imported.merge.nodes.kept}/${imported.merge.edges.kept} nodes/edges, ` +
            `merged ${imported.merge.nodes.merged}/${imported.merge.edges.merged} ` +
            `(base kept ${imported.merge.nodes.displaced}/${imported.merge.edges.displaced}, ` +
            `import replaced ${imported.merge.nodes.replaced}/${imported.merge.edges.replaced})`,
        )
      }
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

/** Split `<repository>=<value>`; both halves must be non-empty. */
function repositoryFlag(flag: string, value: string): { repository: string; value: string } {
  const equals = value.indexOf('=')
  const repository = equals === -1 ? '' : value.slice(0, equals)
  const rest = equals === -1 ? '' : value.slice(equals + 1)
  if (repository === '' || rest === '') {
    throw new UsageError(`Flag --${flag} needs <repository>=<value>, got "${value}"`)
  }
  return { repository, value: rest }
}

/**
 * Collect --import and --import-commit: at most one of each per repository,
 * every import with its commit, every named repository configured here.
 * Checked before anything is built.
 */
function importRequests(parsed: ParsedArgs, workspace: Workspace): ImportRequest[] {
  const paths = parsed.repeated.get('import') ?? []
  const commits = parsed.repeated.get('import-commit') ?? []
  if (paths.length === 0 && commits.length === 0) return []
  const configured: string[] = workspace.config.repositories.map((repository) => repository.name)
  const byRepository = new Map<string, { path?: string; commit?: string }>()
  const entry = (repository: string): { path?: string; commit?: string } => {
    if (!configured.includes(repository)) {
      throw new UsageError(`Repository ${repository} is not configured in this workspace`, {
        why: `Configured repositories: ${configured.join(', ')}`,
        fix: 'Use a configured repository name with --import and --import-commit, or run atlas init first',
        preserved: 'nothing was built: the previous build, if any, is unchanged',
      })
    }
    const existing = byRepository.get(repository)
    if (existing !== undefined) return existing
    const created: { path?: string; commit?: string } = {}
    byRepository.set(repository, created)
    return created
  }
  for (const value of paths) {
    const { repository, value: path } = repositoryFlag('import', value)
    const target = entry(repository)
    if (target.path !== undefined) throw new UsageError(`--import appears twice for ${repository}`)
    target.path = path
  }
  for (const value of commits) {
    const { repository, value: commit } = repositoryFlag('import-commit', value)
    const target = entry(repository)
    if (target.commit !== undefined) {
      throw new UsageError(`--import-commit appears twice for ${repository}`)
    }
    target.commit = commit
  }
  const requests: ImportRequest[] = []
  for (const [repository, target] of byRepository) {
    if (target.path === undefined) {
      throw new UsageError(`--import-commit for ${repository} has no --import`)
    }
    if (target.commit === undefined) {
      throw new UsageError(
        `--import for ${repository} needs --import-commit ${repository}=<commit>`,
      )
    }
    requests.push({ repository, path: target.path, commit: target.commit })
  }
  return requests.sort((a, b) => a.repository.localeCompare(b.repository))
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
      const hasImports = repository.importedNodes > 0 || repository.importedEdges > 0
      const importNote = hasImports
        ? `(code ${repository.nodes - repository.importedNodes}/${repository.edges - repository.importedEdges}, imported ${repository.importedNodes}/${repository.importedEdges}) `
        : ''
      lines.push(
        `${cell(repository.role, 7)} ${cell(repository.name, 14)} ` +
          `pinned ${cell(shortCommit(repository.pinnedCommit), 7)}  ` +
          `head ${cell(shortCommit(repository.head), 7)}  ` +
          `nodes ${cell(String(repository.nodes), 6)} edges ${cell(String(repository.edges), 6)} ` +
          `${importNote}${repository.stale ? 'stale' : 'fresh'}`,
      )
      for (const [extractor, counts] of Object.entries(repository.byExtractor)) {
        lines.push(
          `  ${cell(extractor, 24)} nodes ${cell(String(counts.nodes), 6)} edges ${counts.edges}`,
        )
      }
    }
    lines.push(
      `${cell('shared', 7)} ${cell('shared', 14)} nodes ${cell(String(report.shared.nodes), 6)} edges ${report.shared.edges}`,
    )
    for (const [extractor, counts] of Object.entries(report.shared.byExtractor)) {
      lines.push(
        `  ${cell(extractor, 24)} nodes ${cell(String(counts.nodes), 6)} edges ${counts.edges}`,
      )
    }
    lines.push(
      `graph      ${report.totals.nodes} nodes, ${report.totals.edges} edges, ${report.stale ? 'stale' : 'fresh'}`,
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

/** Start the console server, turning a busy port into a coded error. */
async function startConsole(options: StartServerOptions): Promise<RunningServer> {
  try {
    return await startServer(options)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
    throw new AtlasError({
      code: ATLAS_CODES.portInUse,
      message: `Port ${options.port} is already in use`,
      why: 'Another process is listening on that port',
      fix: 'Run atlas serve --port <another port>, or stop the process using it',
      preserved: 'No server was started; the process on that port is untouched',
    })
  }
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
  const running = await startConsole({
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

function parseConcurrency(parsed: ParsedArgs): number {
  const raw = stringFlag(parsed, 'concurrency')
  if (raw === undefined) return DEFAULT_CONCURRENCY
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > MAX_CONCURRENCY) {
    throw new UsageError(`--concurrency must be a whole number from 1 to ${MAX_CONCURRENCY}`)
  }
  return value
}

function runTask(parsed: ParsedArgs): 'ontology' {
  const task = parsed.positionals[0]
  if (task === undefined) throw new UsageError('atlas run needs a task: ontology')
  if (parsed.positionals.length > 1)
    throw new UsageError(`Unexpected argument: ${parsed.positionals[1]}`)
  if (!(RUN_TASKS as readonly string[]).includes(task)) {
    throw new UsageError(`Unknown run task: ${task} (expected ${RUN_TASKS.join(', ')})`)
  }
  if (task !== 'ontology') {
    throw new AtlasError({
      code: ATLAS_CODES.taskUnsupported,
      message: `The ${task} task is not implemented yet`,
      why: 'This build runs the ontology task only',
      fix: 'Run atlas run ontology',
    })
  }
  return 'ontology'
}

interface PreparedRun {
  workspace: ReturnType<typeof loadWorkspace>
  task: 'ontology'
  runner: RunnerChoice
  runnerLabel: string
  concurrency: number
  slices: ReturnType<typeof planOntologySlices>
  plan: Preflight
  /** Slice key to input digest, computed once for the preflight and the cache. */
  digests: Map<string, string>
  buildId: string
  sourceLine: string
}

/** Read the build, plan the slices and compute the preflight, touching nothing. */
function prepareRun(
  parsed: ParsedArgs,
  io: CliIo,
  store: GraphStore,
  workspace: ReturnType<typeof loadWorkspace>,
  dryRun: boolean,
): PreparedRun {
  const task = runTask(parsed)
  const concurrency = parseConcurrency(parsed)
  const runner = chooseRunnerForRun(parsed, io, workspace)
  const build = readBuild(workspace, store)
  const slices = planOntologySlices({
    store,
    task,
    sourceRepository: build.sourceName,
    sourceExportDir: build.exportDir,
  })
  const digests = digestSlices(task, slices)
  const cached = countCachedSlices(workspace, task, slices, digests, dryRun)
  return {
    workspace,
    task,
    runner,
    runnerLabel: describeRunner(runner),
    concurrency,
    slices,
    plan: preflight({ sliceCount: slices.length, cached }),
    digests,
    buildId: build.id,
    sourceLine: `${build.sourceName}@${build.commit.slice(0, 7)}`,
  }
}

/** The override wins; a misspelled name is a mistake even for a dry run. */
function chooseRunnerForRun(
  parsed: ParsedArgs,
  io: CliIo,
  workspace: ReturnType<typeof loadWorkspace>,
): RunnerChoice {
  const override = stringFlag(parsed, 'runner')
  if (override !== undefined && runnerEntry(override) === null) throw unknownRunnerError(override)
  return chooseRunner({ override, preferred: workspace.config.runner, env: io.env })
}

interface BuildContext {
  id: string
  sourceName: string
  commit: string
  exportDir: string
}

/** The current build, its source pin and that pin's export, all read-only. */
function readBuild(workspace: ReturnType<typeof loadWorkspace>, store: GraphStore): BuildContext {
  const build = store.currentBuild()
  if (build === null) {
    throw new AtlasError({
      code: ATLAS_CODES.noBuild,
      message: 'No graph build yet',
      why: 'The swarm reads the current build of the graph',
      fix: 'Run atlas build first',
      preserved: 'nothing was changed: the run did not start',
    })
  }
  const source = repositoryByRole(workspace.config, 'source')
  const commit = pinnedCommit(build.metadata, source.name)
  const exportDir = commit === null ? null : exportDirOf(workspace, source.name, commit)
  if (commit === null || exportDir === null || !existsSync(exportDir)) {
    throw new AtlasError({
      code: ATLAS_CODES.noBuild,
      message: `The pinned export of ${source.name} is missing`,
      why:
        commit === null ? 'The current build records no pin for it' : `${exportDir} does not exist`,
      fix: 'Run atlas build again',
      preserved: 'nothing was changed: the run did not start',
    })
  }
  return { id: build.id, sourceName: source.name, commit, exportDir }
}

/** Each slice's input digest: its excerpts plus the whole task definition. */
function digestSlices(
  task: 'ontology',
  slices: ReturnType<typeof planOntologySlices>,
): Map<string, string> {
  return new Map(
    slices.map((slice) => [
      slice.key,
      sliceInputDigest({
        task,
        key: slice.key,
        content: sliceContent(slice),
        definition: ontologyTaskDefinition(),
      }),
    ]),
  )
}

/** How many slices a rerun skips: those whose input digest already succeeded. */
function countCachedSlices(
  workspace: ReturnType<typeof loadWorkspace>,
  task: 'ontology',
  slices: ReturnType<typeof planOntologySlices>,
  digests: Map<string, string>,
  dryRun: boolean,
): number {
  const cache = new SliceCache(join(workspace.cacheDir, DB_FILE), { readonly: dryRun })
  try {
    return slices.filter((slice) => cache.findByDigest(task, digests.get(slice.key) ?? '') !== null)
      .length
  } finally {
    cache.close()
  }
}

function preflightText(prepared: PreparedRun): string {
  return [
    `run         ${prepared.task}`,
    `build       ${prepared.buildId.slice(0, 8)}  ${prepared.sourceLine}`,
    `runner      ${prepared.runnerLabel}`,
    `slices      ${prepared.plan.slices}`,
    `cached      ${prepared.plan.cached} (skipped on this run)`,
    `estimate    ${prepared.plan.estimatedTokens.toLocaleString('en-US')} tokens (${prepared.plan.basis})`,
    `concurrency ${prepared.concurrency}`,
  ].join('\n')
}

function preflightJson(prepared: PreparedRun, dryRun: boolean): string {
  return JSON.stringify({
    task: prepared.task,
    build: prepared.buildId,
    source: prepared.sourceLine,
    runner: prepared.runner.name,
    runnerSource: prepared.runner.source,
    slices: prepared.plan.slices,
    cached: prepared.plan.cached,
    toRun: prepared.plan.toRun,
    estimatedTokens: prepared.plan.estimatedTokens,
    basis: prepared.plan.basis,
    concurrency: prepared.concurrency,
    dryRun,
  })
}

/** Open the graph for reading only; a missing database is the no-build error. */
function openReadOnlyStore(workspace: ReturnType<typeof loadWorkspace>): GraphStore {
  const dbPath = join(workspace.cacheDir, DB_FILE)
  if (!existsSync(dbPath)) {
    throw new AtlasError({
      code: ATLAS_CODES.noBuild,
      message: 'No graph build yet',
      why: 'There is no graph database in the workspace',
      fix: 'Run atlas build first',
    })
  }
  return new GraphStore(dbPath, { readonly: true })
}

async function runCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const allowed = new Set(['runner', 'concurrency', 'yes', 'dry-run', 'json', 'help'])
  for (const name of parsed.flags.keys()) {
    if (!allowed.has(name)) throw new UsageError(`Unknown flag for run: --${name}`)
  }
  const workspace = loadWorkspace(io.cwd)
  const dryRun = parsed.flags.get('dry-run') === true
  // A dry run only reads: no migration, no run folder, no event log.
  const store = dryRun ? openReadOnlyStore(workspace) : openWorkspaceStore(workspace)
  try {
    const prepared = prepareRun(parsed, io, store, workspace, dryRun)
    // The preflight always comes first: as text, or as the first JSON document.
    io.stdout(parsed.json ? preflightJson(prepared, dryRun) : preflightText(prepared))
    if (dryRun) return EXIT_OK
    const entry = selectRunner({
      override: stringFlag(parsed, 'runner'),
      preferred: prepared.workspace.config.runner,
      env: io.env,
    })
    if (!(await confirmRun(parsed, io, prepared))) {
      if (io.interactive !== true || io.confirm === undefined) {
        throw new UsageError(
          'A run needs confirmation: pass --yes to start, or --dry-run to print the preflight and stop',
        )
      }
      io.stdout('run         not started')
      return EXIT_OK
    }
    const result = await executeSwarm(parsed, io, prepared, entry.name)
    return reportRun(parsed, io, prepared, result)
  } finally {
    store.close()
  }
}

/** --yes, or the owner's answer to the question; false when not confirmed. */
async function confirmRun(parsed: ParsedArgs, io: CliIo, prepared: PreparedRun): Promise<boolean> {
  if (parsed.flags.get('yes') === true) return true
  if (io.interactive === true && io.confirm !== undefined) {
    return await io.confirm(`Run ${prepared.slices.length} slice(s) now? [y/N] `)
  }
  return false
}

/** Start the swarm, print each settled slice, and answer with its result. */
async function executeSwarm(
  parsed: ParsedArgs,
  io: CliIo,
  prepared: PreparedRun,
  runnerName: string,
): Promise<RunResult> {
  const runId = newRunId()
  const eventLog = new EventLog(join(prepared.workspace.registryDir, 'events.jsonl'))
  const cache = new SliceCache(join(prepared.workspace.cacheDir, DB_FILE))
  try {
    const runFolder = join(prepared.workspace.cacheDir, 'runs', runId)
    mkdirSync(runFolder, { recursive: true })
    const printed = new Set<string>()
    const handle = startRun({
      runId,
      task: prepared.task,
      slices: prepared.slices,
      createRunner: () => createRunner(runnerName, { env: io.env }),
      concurrency: prepared.concurrency,
      runFolder,
      cacheDir: prepared.workspace.cacheDir,
      cache,
      eventLog,
      runnerName,
      onProgress: (progress) => printProgress(parsed, io, progress, printed),
    })
    const onSigint = (): void => handle.cancel()
    process.once('SIGINT', onSigint)
    try {
      return await handle.result
    } finally {
      process.removeListener('SIGINT', onSigint)
    }
  } finally {
    cache.close()
  }
}

/** One line per slice as it settles, in text mode only. */
function printProgress(
  parsed: ParsedArgs,
  io: CliIo,
  progress: RunProgress,
  printed: Set<string>,
): void {
  if (parsed.json) return
  for (const [index, slice] of progress.slices.entries()) {
    if (printed.has(slice.key)) continue
    if (slice.state !== 'succeeded' && slice.state !== 'failed' && slice.state !== 'cached') {
      continue
    }
    printed.add(slice.key)
    const detail =
      slice.state === 'failed' && slice.reason !== undefined ? `  (${slice.reason})` : ''
    io.stdout(`slice ${index + 1} of ${progress.total}  ${slice.state}  ${slice.key}${detail}`)
  }
}

/** Print the result and, for a non-succeeded run, the error anatomy; exit code. */
function reportRun(
  parsed: ParsedArgs,
  io: CliIo,
  prepared: PreparedRun,
  result: RunResult,
): number {
  if (parsed.json) io.stdout(runJson(prepared, result, result.runId))
  else io.stdout(runText(prepared, result, result.runId))
  if (result.outcome !== 'succeeded' && result.error !== undefined) {
    const error = new AtlasError(result.error)
    io.stderr(parsed.json ? JSON.stringify(errorPayload(error), null, 2) : errorText(error))
  }
  return result.outcome === 'succeeded' ? EXIT_OK : EXIT_FAILURE
}

/** A run id that sorts by time: run-<UTC stamp>-<random>. */
function newRunId(): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  return `run-${stamp}-${randomBytes(3).toString('hex')}`
}

function runText(prepared: PreparedRun, result: RunResult, runId: string): string {
  const cached = result.slices.filter((slice) => slice.state === 'cached').length
  const proposals = result.slices.flatMap((slice) =>
    slice.proposalId === undefined ? [] : [slice.proposalId],
  )
  const lines = [
    `run         ${runId}  ${prepared.task}`,
    `runner      ${prepared.runnerLabel}`,
    `slices      ${result.slices.length} (${cached} cached)`,
    `tokens      ${result.tokensUsed.toLocaleString('en-US')} used, about ${prepared.plan.estimatedTokens.toLocaleString('en-US')} estimated`,
    `outcome     ${result.outcome}`,
  ]
  if (result.failed.length > 0) lines.push(`failed      ${result.failed.join(', ')}`)
  if (result.outcome === 'cancelled') lines.push('kept        completed slices and their proposals')
  if (result.error !== undefined)
    lines.push(`error       ${result.error.code}: ${result.error.message}`)
  if (proposals.length > 0) lines.push(`proposals   ${proposals.join(', ')}`)
  return lines.join('\n')
}

function runJson(prepared: PreparedRun, result: RunResult, runId: string): string {
  return JSON.stringify(
    {
      runId,
      task: prepared.task,
      runner: prepared.runner.name,
      outcome: result.outcome,
      build: prepared.buildId,
      source: prepared.sourceLine,
      slices: result.slices.length,
      cached: result.slices.filter((slice) => slice.state === 'cached').length,
      failed: result.failed,
      tokensUsed: result.tokensUsed,
      estimatedTokens: prepared.plan.estimatedTokens,
      basis: prepared.plan.basis,
      concurrency: prepared.concurrency,
      startedAt: result.startedAt,
      endedAt: result.endedAt,
      proposals: result.slices.flatMap((slice) =>
        slice.proposalId === undefined ? [] : [slice.proposalId],
      ),
      sliceResults: result.slices,
      ...(result.error === undefined ? {} : { error: result.error }),
    },
    null,
    2,
  )
}
