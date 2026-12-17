import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import type { GraphStore } from '../../core/graph/store.ts'
import type { Workspace } from '../../core/workspace/config.ts'
import {
  chooseRunner,
  describeRunner,
  runnerEntry,
  unknownRunnerError,
} from '../../swarm/detect.ts'
import { type PreparedRun, prepareSwarmRun, type RunTask } from '../../swarm/prepare-run.ts'
import { DEFAULT_CONCURRENCY, MAX_CONCURRENCY } from '../../swarm/run.ts'
import { type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import type { CliIo } from '../render.ts'

export type { BuildContext, PreparedRun, RunTask } from '../../swarm/prepare-run.ts'
export { openReadOnlyStore } from '../../swarm/prepare-run.ts'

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

/** The override wins; a misspelled name is a mistake even for a dry run. */
function chooseRunnerForRun(
  parsed: ParsedArgs,
  io: CliIo,
  workspace: Workspace,
): ReturnType<typeof chooseRunner> {
  const override = stringFlag(parsed, 'runner')
  if (override !== undefined && runnerEntry(override) === null) throw unknownRunnerError(override)
  return chooseRunner({ override, preferred: workspace.config.runner, env: io.env })
}

/** Read the build, plan the slices and compute the preflight, touching nothing. */
export function prepareRun(
  parsed: ParsedArgs,
  io: CliIo,
  store: GraphStore,
  workspace: Workspace,
  dryRun: boolean,
): PreparedRun {
  const task = runTask(parsed)
  const itemId = scopedItemId(parsed, task)
  const concurrency = parseConcurrency(parsed)
  const runner = chooseRunnerForRun(parsed, io, workspace)
  const only = stringFlag(parsed, 'only')
  return prepareSwarmRun({
    workspace,
    store,
    task,
    ...(itemId === undefined ? {} : { itemId }),
    ...(only === undefined ? {} : { only }),
    concurrency,
    runner,
    runnerLabel: describeRunner(runner),
    dryRun,
  })
}
