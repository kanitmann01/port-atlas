import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { AtlasError } from '../../core/errors.ts'
import { EventLog } from '../../core/events/log.ts'
import { DB_FILE, loadWorkspace, repositoryByRole } from '../../core/workspace/config.ts'
import { openWorkspaceStore } from '../../extract/build.ts'
import { createRunner } from '../../swarm/adapters.ts'
import { SliceCache } from '../../swarm/cache.ts'
import { selectRunner } from '../../swarm/detect.ts'
import { type RunProgress, type RunResult, startRun } from '../../swarm/run.ts'
import { type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import { type CliIo, errorPayload, errorText } from '../render.ts'
import { openReadOnlyStore, type PreparedRun, prepareRun } from './run-plan.ts'
import { preflightJson, preflightText } from './run-preflight.ts'
import { EXIT_FAILURE, EXIT_OK } from './shared.ts'

export async function runCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const allowed = new Set(['runner', 'concurrency', 'yes', 'dry-run', 'json', 'help', 'only'])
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
      pair: {
        sourceName: repositoryByRole(prepared.workspace.config, 'source').name,
        targetName: repositoryByRole(prepared.workspace.config, 'target').name,
      },
      excludedMinedEntries: prepared.excludedMinedEntries,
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
  if (prepared.task === 'mining') {
    lines.push(
      'next        review the mined proposals in Review: accepting an entry creates its port item, and starts no porting (criteria drafting and the advisor gate follow mining)',
    )
  }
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
      ...(prepared.task === 'mining'
        ? {
            note: 'Accepting a mined entry in Review creates its port item and starts no porting: criteria drafting and the advisor gate follow mining',
          }
        : {}),
    },
    null,
    2,
  )
}
