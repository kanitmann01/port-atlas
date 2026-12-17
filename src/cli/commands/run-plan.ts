import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { EventLog } from '../../core/events/log.ts'
import { GraphStore } from '../../core/graph/store.ts'
import { loadQueueRecord } from '../../core/queue/store.ts'
import { findPortItem, loadPortItems } from '../../core/registry/items.ts'
import { rejectedMappingItems, rejectedMappingSignatures } from '../../core/registry/mapping.ts'
import { rejectedMiningSignatures } from '../../core/registry/mining.ts'
import { DB_FILE, type loadWorkspace, repositoryByRole } from '../../core/workspace/config.ts'
import { exportDirOf, pinnedCommit } from '../../extract/build.ts'
import type { JobSheet } from '../../shared/contracts.ts'
import { type AdvisorScope, advisorTaskDefinition, planAdvisorSlice } from '../../swarm/advisor.ts'
import { SliceCache, type SliceRecord } from '../../swarm/cache.ts'
import {
  criteriaDraftScopeOfSlice,
  criteriaDraftTaskDefinition,
} from '../../swarm/criteria-draft.ts'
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
  advisorScopeForItem,
  planCriteriaDraftSlices,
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
 * port item over both pinned exports, optionally scoped to one item
 * with `--item` (ticket #177); advisor (ticket #142) plans the one
 * slice scoped to a single item; criteria-draft (ticket #203) plans one
 * slice per port item (or one item with `--item`) scoped to its job
 * sheet and tier maps; `all` is not built yet.
 */
const RUN_TASKS = ['ontology', 'mining', 'mapping', 'advisor', 'criteria-draft', 'all'] as const

export type RunTask = 'ontology' | 'mining' | 'mapping' | 'advisor' | 'criteria-draft'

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
  /**
   * Input digests a Review rejection busted (ticket #183): the rejected
   * slices only, so a rerun attempts those fresh and serves every other
   * slice from the cache as before. Empty on other tasks.
   */
  cacheBustDigests: ReadonlySet<string>
  buildId: string
  sourceLine: string
  /**
   * The item and module an advisor run is scoped to, plus the criteria
   * revision it was planned against (0 when the item carries no criteria
   * yet: the pre-port pass works on a draft, and on none, matching the
   * advisor machinery). Absent on other tasks.
   */
  advisorScope?: AdvisorScope | undefined
  criteriaRevision?: number | undefined
  /**
   * The one port item a mapping run is scoped to (ticket #177):
   * `atlas run mapping --item <id>` plans the same single-item slice
   * the whole-graph mapping run plans for that item. Absent on a
   * whole-graph mapping run and on other tasks.
   */
  itemId?: string | undefined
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
    throw new UsageError(
      'atlas run needs a task: ontology, mining, mapping, advisor or criteria-draft',
    )
  if (parsed.positionals.length > 1)
    throw new UsageError(`Unexpected argument: ${parsed.positionals[1]}`)
  if (!(RUN_TASKS as readonly string[]).includes(task)) {
    throw new UsageError(`Unknown run task: ${task} (expected ${RUN_TASKS.join(', ')})`)
  }
  if (
    task !== 'ontology' &&
    task !== 'mining' &&
    task !== 'mapping' &&
    task !== 'advisor' &&
    task !== 'criteria-draft'
  ) {
    throw new AtlasError({
      code: ATLAS_CODES.taskUnsupported,
      message: `The ${task} task is not implemented yet`,
      why: 'This build runs the ontology, mining, mapping, advisor and criteria-draft tasks only',
      fix: 'Run atlas run ontology, mining, mapping, advisor --item <id>, or criteria-draft [--item <id>]',
      preserved: 'nothing was changed: the run did not start',
    })
  }
  return task
}

/**
 * The item a run is scoped to. An advisor pass reads one item's one
 * module, so `--item` is required there; a mapping run accepts it to
 * plan that one item's slice through the same whole-graph planning
 * path (ticket #177), and it is refused on every other task (a silent
 * ignore would pretend a broader run was scoped). `--only` is refused
 * alongside `--item` on both tasks for the same reason: `--item`
 * already selects the one slice.
 */
function scopedItemId(parsed: ParsedArgs, task: RunTask): string | undefined {
  const itemId = stringFlag(parsed, 'item')
  if (task === 'advisor') {
    if (parsed.flags.has('only')) {
      throw new UsageError(
        '--only does not apply to atlas run advisor: --item already selects its one slice',
      )
    }
    if (itemId === undefined || itemId === '') {
      throw new UsageError(
        'atlas run advisor needs --item <id>: an advisor pass reads only the module of the item it is scoped to',
      )
    }
    return itemId
  }
  if (task === 'mapping' || task === 'criteria-draft') {
    if (itemId !== undefined && parsed.flags.has('only')) {
      throw new UsageError(
        `--only does not apply to atlas run ${task} --item: --item already selects its one slice`,
      )
    }
    if (itemId === '') {
      throw new UsageError(`atlas run ${task} --item needs an item id: pass --item <id>`)
    }
    return itemId
  }
  if (itemId !== undefined) {
    throw new UsageError(
      '--item applies only to atlas run advisor, mapping and criteria-draft: it scopes that run to one item',
    )
  }
  return undefined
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
  const itemId = scopedItemId(parsed, task)
  const concurrency = parseConcurrency(parsed)
  const runner = chooseRunnerForRun(parsed, io, workspace)
  const build = readBuild(workspace, store)
  const only = stringFlag(parsed, 'only')
  const advisorPlan =
    task === 'advisor' ? planAdvisorRunSlice(store, workspace, build, itemId ?? '') : null
  const criteriaItems =
    task === 'criteria-draft'
      ? itemId === undefined
        ? loadPortItems(workspace.registryDir)
        : [criteriaDraftItem(workspace, itemId)]
      : []
  const planned =
    task === 'mapping'
      ? planMappingSlices({
          store,
          sourceRepository: build.sourceName,
          targetRepository: build.targetName,
          sourceExportDir: build.exportDir,
          targetExportDir: build.targetExportDir,
          // Per-item parity (ticket #177): the same planning path over
          // the one named item, so digest, cache and accept flow match
          // the slice the whole-graph run would plan for it.
          items:
            itemId === undefined
              ? loadPortItems(workspace.registryDir)
              : [mappingItem(workspace, itemId)],
        })
      : task === 'advisor'
        ? advisorPlan?.slice === undefined
          ? []
          : [advisorPlan.slice]
        : task === 'criteria-draft'
          ? planCriteriaDraftSlices({
              store,
              sourceRepository: build.sourceName,
              targetRepository: build.targetName,
              sourceExportDir: build.exportDir,
              items: criteriaItems,
              jobSheets: jobSheetsForRun(workspace),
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
  if (task === 'criteria-draft') {
    if (criteriaItems.length === 0) {
      throw new UsageError(
        'No port items to draft criteria for yet: seed or select items first, then run atlas run criteria-draft',
      )
    }
    const empty = planned.find((slice) => slice.files.length === 0)
    if (empty !== undefined) {
      throw new UsageError(
        `Port item ${empty.criteriaDraft?.itemId ?? empty.title} cites no readable source file: criteria-draft needs at least one source file to derive criteria from`,
      )
    }
  }
  const slices = only === undefined ? planned : selectOnly(planned, only)
  if (only !== undefined && slices.length === 0) {
    throw new UsageError(
      `No slice matches --only "${only}": use a slice key, its tail (Screen/main) or an alias`,
    )
  }
  const digests = digestSlices(
    task,
    slices,
    {
      sourceName: repositoryByRole(workspace.config, 'source').name,
      targetName: repositoryByRole(workspace.config, 'target').name,
    },
    advisorPlan?.scope,
  )
  const cachedRecords = cachedSliceRecords(workspace, task, slices, digests, dryRun)
  const eventLog = new EventLog(join(workspace.registryDir, 'events.jsonl'))
  const excludedMappingEntries =
    task === 'mapping'
      ? rejectedMappingSignatures({ cacheDir: workspace.cacheDir, eventLog })
      : new Set<string>()
  const excludedMinedEntries =
    task === 'mining'
      ? rejectedMiningSignatures({ cacheDir: workspace.cacheDir, eventLog })
      : new Set<string>()
  // Ticket #183: a mapping slice whose cached row predates the rejection of
  // its item's proposal is busted, so the rerun attempts it fresh instead of
  // serving the rejected outcome as cached-empty. A fresh success rewrites
  // the cache row after the rejection, so the next rerun caches normally.
  const cacheBustDigests = new Set<string>()
  if (task === 'mapping') {
    const rejectedItems = rejectedMappingItems({ cacheDir: workspace.cacheDir, eventLog })
    for (const slice of slices) {
      const record = cachedRecords.get(slice.key)
      const itemId = mappingSliceItemId(slice.key)
      if (record === undefined || itemId === null) continue
      const rejectedAt = rejectedItems.get(itemId)
      if (rejectedAt === undefined) continue
      if (rejectionBustsCache(rejectedAt, record.updatedAt)) {
        cacheBustDigests.add(digests.get(slice.key) ?? '')
      }
    }
  }
  const cachedKeys = new Set(
    [...cachedRecords.keys()].filter((key) => !cacheBustDigests.has(digests.get(key) ?? '')),
  )
  return {
    workspace,
    task,
    excludedMinedEntries,
    excludedMappingEntries,
    cacheBustDigests,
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
    advisorScope: advisorPlan?.scope,
    criteriaRevision: advisorPlan?.criteriaRevision,
    itemId: task === 'mapping' || task === 'criteria-draft' ? itemId : undefined,
  }
}

/** The one registry item a per-item mapping run plans, named in the refusal. */
function mappingItem(workspace: ReturnType<typeof loadWorkspace>, itemId: string) {
  const item = findPortItem(workspace.registryDir, itemId)
  if (item === null) {
    throw new UsageError(
      `No port item ${itemId}: atlas run mapping --item needs the id of an item in the registry items folder`,
    )
  }
  return item
}

/** The one registry item a per-item criteria-draft run plans, named in the refusal. */
function criteriaDraftItem(workspace: ReturnType<typeof loadWorkspace>, itemId: string) {
  const item = findPortItem(workspace.registryDir, itemId)
  if (item === null) {
    throw new UsageError(
      `No port item ${itemId}: atlas run criteria-draft --item needs the id of an item in the registry items folder`,
    )
  }
  return item
}

/** Stored job sheets by item id, so criteria-draft slices carry the real sheet when queued. */
function jobSheetsForRun(workspace: ReturnType<typeof loadWorkspace>): Map<string, JobSheet> {
  return new Map(
    loadQueueRecord(workspace.registryDir).entries.map((entry) => [entry.itemId, entry.jobSheet]),
  )
}

interface AdvisorRunPlan {
  scope: AdvisorScope
  criteriaRevision: number
  slice: ReturnType<typeof planAdvisorSlice>
}

/**
 * Plan the one advisor slice for an item: the item's source scope resolved
 * through the planning machinery, then the advisor slice builder, which
 * refuses an empty module or file list. An item whose cited files span more
 * than one module area, or cite no readable file at all, is refused as a
 * usage error: an advisor pass reads one module only, and broadening or
 * narrowing that scope silently would misstate what was read. The slice
 * carries the planning report, so the preflight says what the bounds cut
 * and what was missing, exactly as the other tasks do.
 */
function planAdvisorRunSlice(
  store: GraphStore,
  workspace: ReturnType<typeof loadWorkspace>,
  build: BuildContext,
  itemId: string,
): AdvisorRunPlan {
  const item = findPortItem(workspace.registryDir, itemId)
  if (item === null) {
    throw new UsageError(
      `No port item ${itemId}: atlas run advisor needs the id of an item in the registry items folder`,
    )
  }
  const resolved = advisorScopeForItem({
    store,
    sourceExportDir: build.exportDir,
    item,
  })
  if (resolved.files.length === 0) {
    throw new UsageError(
      `Port item ${item.id} cites no readable source file: an advisor pass needs at least one file of its module`,
    )
  }
  if (resolved.modules.length !== 1) {
    throw new UsageError(
      `Port item ${item.id} cites files in more than one module (${resolved.modules.join(', ')}): an advisor pass reads one module only, so split the item or scope its source nodes to one module`,
    )
  }
  const scope: AdvisorScope = { itemId: item.id, module: resolved.module }
  const slice = planAdvisorSlice({
    sourceRepository: build.sourceName,
    module: resolved.module,
    nodeIds: resolved.nodeIds,
    files: resolved.files,
  })
  return {
    scope,
    criteriaRevision: item.criteria?.revision ?? 0,
    slice: { ...slice, report: resolved.report },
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
  /** The configured target repository name, for target tier availability (ticket #148 review). */
  targetName: string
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
  return {
    id: build.id,
    sourceName: source.name,
    targetName: target.name,
    commit,
    exportDir,
    targetExportDir,
  }
}

/** Each slice's input digest: its excerpts plus the whole task definition. */
function digestSlices(
  task: RunTask,
  slices: ReturnType<typeof planOntologySlices>,
  pair: { sourceName: string; targetName: string },
  advisorScope?: AdvisorScope | undefined,
): Map<string, string> {
  return new Map(
    slices.map((slice) => [
      slice.key,
      sliceInputDigest({
        task,
        key: slice.key,
        content: sliceContent(slice),
        definition:
          task === 'advisor'
            ? advisorTaskDefinition(advisorScope ?? { itemId: '', module: '' })
            : task === 'mining'
              ? miningTaskDefinition(pair)
              : task === 'mapping'
                ? mappingTaskDefinition(pair)
                : task === 'criteria-draft'
                  ? criteriaDraftTaskDefinition(criteriaDraftScopeOfSlice(slice), pair)
                  : ontologyTaskDefinition(pair),
      }),
    ]),
  )
}

/** The cached row per slice key whose input digest already succeeded. */
function cachedSliceRecords(
  workspace: ReturnType<typeof loadWorkspace>,
  task: RunTask,
  slices: ReturnType<typeof planOntologySlices>,
  digests: Map<string, string>,
  dryRun: boolean,
): Map<string, SliceRecord> {
  const cache = new SliceCache(join(workspace.cacheDir, DB_FILE), { readonly: dryRun })
  try {
    const records = new Map<string, SliceRecord>()
    for (const slice of slices) {
      const record = cache.findByDigest(task, digests.get(slice.key) ?? '')
      if (record !== null) records.set(slice.key, record)
    }
    return records
  } finally {
    cache.close()
  }
}

/** The item id a mapping slice key names (`mapping:<repo>:Item/<id>`), or null elsewhere. */
function mappingSliceItemId(key: string): string | null {
  const at = key.lastIndexOf(':Item/')
  return at === -1 ? null : key.slice(at + ':Item/'.length)
}

/**
 * Whether a rejection busts a cached row (ticket #183): decided at or after
 * the row was written, the cached outcome may be the rejected one, so the
 * slice must be attempted fresh. An unreadable timestamp busts too: serving
 * a possibly rejected outcome is the failure this avoids.
 */
function rejectionBustsCache(rejectedAt: string, updatedAt: string | undefined): boolean {
  if (updatedAt === undefined) return true
  const rejectedTime = Date.parse(rejectedAt)
  const updatedTime = Date.parse(updatedAt)
  if (Number.isNaN(rejectedTime) || Number.isNaN(updatedTime)) return rejectedAt >= updatedAt
  return rejectedTime >= updatedTime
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
