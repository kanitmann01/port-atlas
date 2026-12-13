import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { EventLog } from '../../core/events/log.ts'
import { GraphStore } from '../../core/graph/store.ts'
import { loadPortItems } from '../../core/registry/items.ts'
import { rejectedMappingSignatures } from '../../core/registry/mapping.ts'
import { rejectedMiningSignatures } from '../../core/registry/mining.ts'
import { DB_FILE, type loadWorkspace, repositoryByRole } from '../../core/workspace/config.ts'
import { exportDirOf, pinnedCommit } from '../../extract/build.ts'
import { SliceCache } from '../../swarm/cache.ts'
import {
  chooseRunner,
  describeRunner,
  type RunnerChoice,
  runnerEntry,
  unknownRunnerError,
} from '../../swarm/detect.ts'
import { mappingTaskDefinition } from '../../swarm/mapping.ts'
import { miningTaskDefinition } from '../../swarm/mining.ts'
import { ontologyTaskDefinition } from '../../swarm/ontology.ts'
import {
  planMappingSlices,
  planOntologySlices,
  selectOnly,
  sliceChars,
  sliceContent,
} from '../../swarm/planning.ts'
import { type Preflight, preflight, sliceInputDigest } from '../../swarm/rules.ts'
import { DEFAULT_CONCURRENCY, MAX_CONCURRENCY } from '../../swarm/run.ts'
import { type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import type { CliIo } from '../render.ts'

/**
 * The tasks `atlas run` knows. Mining (ticket #14) reuses the ontology
 * slices over the pinned source export; mapping (ticket #18) slices per
 * port item over both pinned exports; `all` is not built yet.
 */
const RUN_TASKS = ['ontology', 'mining', 'mapping', 'all'] as const

export type RunTask = 'ontology' | 'mining' | 'mapping'

export interface PreparedRun {
  workspace: ReturnType<typeof loadWorkspace>
  task: RunTask
  /**
   * Signatures of mined entries a rejected proposal carries; a mining run
   * never re-proposes them. Empty on an ontology run.
   */
  excludedMinedEntries: ReadonlySet<string>
  /**
   * Signatures mapping entries a rejected proposal carries; a mapping run
   * never re-proposes them. Empty on other tasks.
   */
  excludedMappingEntries: ReadonlySet<string>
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

function parseConcurrency(parsed: ParsedArgs): number {
  const raw = stringFlag(parsed, 'concurrency')
  if (raw === undefined) return DEFAULT_CONCURRENCY
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > MAX_CONCURRENCY) {
    throw new UsageError(`--concurrency must be a whole number from 1 to ${MAX_CONCURRENCY}`)
  }
  return value
}

function runTask(parsed: ParsedArgs): RunTask {
  const task = parsed.positionals[0]
  if (task === undefined)
    throw new UsageError('atlas run needs a task: ontology, mining or mapping')
  if (parsed.positionals.length > 1)
    throw new UsageError(`Unexpected argument: ${parsed.positionals[1]}`)
  if (!(RUN_TASKS as readonly string[]).includes(task)) {
    throw new UsageError(`Unknown run task: ${task} (expected ${RUN_TASKS.join(', ')})`)
  }
  if (task !== 'ontology' && task !== 'mining' && task !== 'mapping') {
    throw new AtlasError({
      code: ATLAS_CODES.taskUnsupported,
      message: `The ${task} task is not implemented yet`,
      why: 'This build runs the ontology, mining and mapping tasks only',
      fix: 'Run atlas run ontology, atlas run mining, or atlas run mapping',
      preserved: 'nothing was changed: the run did not start',
    })
  }
  return task
}

/** Read the build, plan the slices and compute the preflight, touching nothing. */
export function prepareRun(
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
  const only = stringFlag(parsed, 'only')
  const planned =
    task === 'mapping'
      ? planMappingSlices({
          store,
          sourceRepository: build.sourceName,
          sourceExportDir: build.exportDir,
          targetExportDir: build.targetExportDir,
          items: loadPortItems(workspace.registryDir),
        })
      : planOntologySlices({
          store,
          task,
          sourceRepository: build.sourceName,
          sourceExportDir: build.exportDir,
        })
  if (task === 'mapping' && planned.length === 0) {
    throw new UsageError(
      'No port items to map yet: seed or mine items first, then run atlas run mapping',
    )
  }
  const slices = only === undefined ? planned : selectOnly(planned, only)
  if (only !== undefined && slices.length === 0) {
    throw new UsageError(
      `No slice matches --only "${only}": use a slice key, its tail (Screen/main) or an alias`,
    )
  }
  const digests = digestSlices(task, slices, {
    sourceName: repositoryByRole(workspace.config, 'source').name,
    targetName: repositoryByRole(workspace.config, 'target').name,
  })
  const cachedKeys = cachedSliceKeys(workspace, task, slices, digests, dryRun)
  const excludedMappingEntries =
    task === 'mapping'
      ? rejectedMappingSignatures({
          cacheDir: workspace.cacheDir,
          eventLog: new EventLog(join(workspace.registryDir, 'events.jsonl')),
        })
      : new Set<string>()
  const excludedMinedEntries =
    task === 'mining'
      ? rejectedMiningSignatures({
          cacheDir: workspace.cacheDir,
          eventLog: new EventLog(join(workspace.registryDir, 'events.jsonl')),
        })
      : new Set<string>()
  return {
    workspace,
    task,
    excludedMinedEntries,
    excludedMappingEntries,
    runner,
    runnerLabel: describeRunner(runner),
    concurrency,
    slices,
    plan: preflight({
      sliceCount: slices.length,
      cached: cachedKeys.size,
      charsToRun: slices.filter((slice) => !cachedKeys.has(slice.key)).map(sliceChars),
    }),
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
  targetExportDir: string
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
  const target = repositoryByRole(workspace.config, 'target')
  const targetCommit = pinnedCommit(build.metadata, target.name)
  const targetExportDir =
    targetCommit === null ? '' : (exportDirOf(workspace, target.name, targetCommit) ?? '')
  return { id: build.id, sourceName: source.name, commit, exportDir, targetExportDir }
}

/** Each slice's input digest: its excerpts plus the whole task definition. */
function digestSlices(
  task: RunTask,
  slices: ReturnType<typeof planOntologySlices>,
  pair: { sourceName: string; targetName: string },
): Map<string, string> {
  const definition =
    task === 'mining'
      ? miningTaskDefinition(pair)
      : task === 'mapping'
        ? mappingTaskDefinition(pair)
        : ontologyTaskDefinition(pair)
  return new Map(
    slices.map((slice) => [
      slice.key,
      sliceInputDigest({
        task,
        key: slice.key,
        content: sliceContent(slice),
        definition,
      }),
    ]),
  )
}

/** The keys of slices a rerun skips: those whose input digest already succeeded. */
function cachedSliceKeys(
  workspace: ReturnType<typeof loadWorkspace>,
  task: RunTask,
  slices: ReturnType<typeof planOntologySlices>,
  digests: Map<string, string>,
  dryRun: boolean,
): Set<string> {
  const cache = new SliceCache(join(workspace.cacheDir, DB_FILE), { readonly: dryRun })
  try {
    return new Set(
      slices
        .filter((slice) => cache.findByDigest(task, digests.get(slice.key) ?? '') !== null)
        .map((slice) => slice.key),
    )
  } finally {
    cache.close()
  }
}

/** Open the graph for reading only; a missing database is the no-build error. */
export function openReadOnlyStore(workspace: ReturnType<typeof loadWorkspace>): GraphStore {
  const dbPath = join(workspace.cacheDir, DB_FILE)
  if (!existsSync(dbPath)) {
    throw new AtlasError({
      code: ATLAS_CODES.noBuild,
      message: 'No graph build yet',
      why: 'There is no graph database in the workspace',
      fix: 'Run atlas build first',
      preserved: 'nothing was changed: the run did not start',
    })
  }
  return new GraphStore(dbPath, { readonly: true })
}
