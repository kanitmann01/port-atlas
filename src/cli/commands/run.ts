import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { AtlasError } from '../../core/errors.ts'
import { EventLog } from '../../core/events/log.ts'
import {
  authorizeAction,
  isValidationWorkspace,
  type ResolvedIdentity,
} from '../../core/identity/store.ts'
import { JobStore } from '../../core/jobs/store.ts'
import { DB_FILE, loadWorkspace, repositoryByRole } from '../../core/workspace/config.ts'
import { openWorkspaceStore } from '../../extract/build.ts'
import { proposalKey } from '../../shared/proposal.ts'
import { createRunner } from '../../swarm/adapters.ts'
import { SliceCache } from '../../swarm/cache.ts'
import { selectRunner } from '../../swarm/detect.ts'
import { startLiveSwarmJob } from '../../swarm/live-job.ts'
import { planSwarmRetry, startSwarmRetryRun } from '../../swarm/retry.ts'
import {
  DEFAULT_CONCURRENCY,
  MAX_CONCURRENCY,
  type RunHandle,
  type RunProgress,
  type RunResult,
  type SliceResult,
  startRun,
} from '../../swarm/run.ts'
import { newRunId } from '../../swarm/run-id.ts'
import { type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import { authenticateCliIdentity, presentedCredential } from '../identity-credentials.ts'
import { type CliIo, errorPayload, errorText } from '../render.ts'
import { openReadOnlyStore, type PreparedRun, prepareRun } from './run-plan.ts'
import { runPortCommand } from './run-port.ts'
import { ambiguousCandidatesOf, preflightJson, preflightText } from './run-preflight.ts'
import { runPromoteCommand } from './run-promote.ts'
import { runProveCommand } from './run-prove.ts'
import { runReanchorCommand } from './run-reanchor.ts'
import { runReworkCommand } from './run-rework.ts'
import { runVerifyCommand } from './run-verify.ts'
import { EXIT_FAILURE, EXIT_OK } from './shared.ts'

export async function runCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  // Native porting execution (ticket #149) is its own surface over the same
  // command: it consumes an assigned job sheet instead of planning slices.
  if (parsed.positionals[0] === 'port') return runPortCommand(parsed, io)
  // Machine-generated proof (ticket #150) is its own surface over the same
  // command: it tests the latest successful porting worktree.
  if (parsed.positionals[0] === 'prove') return runProveCommand(parsed, io)
  // Independent acceptance verification (D46) is its own task over the same command.
  if (parsed.positionals[0] === 'verify') return runVerifyCommand(parsed, io)
  // Validation-only correction and proof migration tasks (ticket #214).
  if (parsed.positionals[0] === 'rework') return runReworkCommand(parsed, io)
  if (parsed.positionals[0] === 'reanchor') return runReanchorCommand(parsed, io)
  // Governed promotion (ticket #159) is its own surface over the same
  // command: it commits the proven worktree and fast-forwards the target.
  if (parsed.positionals[0] === 'promote') return runPromoteCommand(parsed, io)
  // Retry/resume of a failed, partial or cancelled swarm job (ticket #205).
  if (parsed.positionals[0] === 'retry') return runRetryCommand(parsed, io)
  const allowed = new Set([
    'runner',
    'model',
    'concurrency',
    'yes',
    'dry-run',
    'json',
    'help',
    'only',
    'item',
    'identity',
    'identity-credential',
    'credential',
    'credential-file',
  ])
  for (const name of parsed.flags.keys()) {
    if (!allowed.has(name)) throw new UsageError(`Unknown flag for run: --${name}`)
  }
  const workspace = loadWorkspace(io.cwd)
  const validationOnly = runValidationOnly(parsed, io, workspace)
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
    const model = stringFlag(parsed, 'model')
    const result = await executeSwarm(parsed, io, prepared, entry.name, model, validationOnly)
    return reportRun(parsed, io, prepared, result, model)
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

/** Parse --concurrency for a retry, defaulting to the standard worker cap. */
function retryConcurrency(parsed: ParsedArgs): number {
  const raw = stringFlag(parsed, 'concurrency')
  if (raw === undefined) return DEFAULT_CONCURRENCY
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1 || value > MAX_CONCURRENCY) {
    throw new UsageError(`--concurrency must be a whole number from 1 to ${MAX_CONCURRENCY}`)
  }
  return value
}

/**
 * `atlas run retry --job <id>`: resume a failed, partial, interrupted or
 * cancelled swarm job. The original job record stays untouched; a new job is
 * recorded with parentJobId pointing at it, retrying its failed and unstarted
 * slices while cached succeeded slices are served from the slice cache.
 */
async function runRetryCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const allowed = new Set([
    'job',
    'runner',
    'model',
    'concurrency',
    'yes',
    'dry-run',
    'json',
    'help',
    'identity',
    'identity-credential',
    'credential',
    'credential-file',
  ])
  for (const name of parsed.flags.keys()) {
    if (!allowed.has(name)) throw new UsageError(`Unknown flag for run retry: --${name}`)
  }
  if (parsed.positionals.length > 1) {
    throw new UsageError(`Unexpected argument: ${parsed.positionals[1]}`)
  }
  const jobId = stringFlag(parsed, 'job')
  if (jobId === undefined || jobId === '') {
    throw new UsageError(
      'atlas run retry needs --job <id>: pass the id of the failed, partial, interrupted or cancelled swarm job to resume',
    )
  }
  const dryRun = parsed.flags.get('dry-run') === true
  const runnerOverride = stringFlag(parsed, 'runner')
  const modelOverride = stringFlag(parsed, 'model')
  const workspace = loadWorkspace(io.cwd)
  const validationOnly = runValidationOnly(parsed, io, workspace)
  const planned = planSwarmRetry({
    workspace,
    env: io.env,
    parentJobId: jobId,
    dryRun,
    ...(runnerOverride === undefined ? {} : { runner: runnerOverride }),
    ...(modelOverride === undefined ? {} : { model: modelOverride }),
    concurrency: retryConcurrency(parsed),
  })
  io.stdout(parsed.json ? preflightJson(planned.prepared, dryRun) : preflightText(planned.prepared))
  if (dryRun) return EXIT_OK
  if (!(await confirmRetry(parsed, io, planned))) {
    if (io.interactive !== true || io.confirm === undefined) {
      throw new UsageError(
        'A retry needs confirmation: pass --yes to start, or --dry-run to print the preflight and stop',
      )
    }
    io.stdout('retry       not started')
    return EXIT_OK
  }
  const controller = new AbortController()
  const onSigint = (): void => {
    controller.abort()
  }
  process.once('SIGINT', onSigint)
  const printed = new Set<string>()
  try {
    const handle = startSwarmRetryRun(planned, {
      startedBy: 'cli',
      validationOnly,
      env: io.env,
      signal: controller.signal,
      onProgress: (progress) => {
        printProgress(parsed, io, progress, printed)
      },
    })
    const result = await handle.result
    return reportRun(parsed, io, planned.prepared, result, planned.model ?? undefined, {
      parentJobId: planned.original.id,
      jobId: handle.job.id,
    })
  } finally {
    process.removeListener('SIGINT', onSigint)
  }
}

/** --yes, or the owner's answer to the question; false when not confirmed. */
async function confirmRetry(
  parsed: ParsedArgs,
  io: CliIo,
  planned: ReturnType<typeof planSwarmRetry>,
): Promise<boolean> {
  if (parsed.flags.get('yes') === true) return true
  if (io.interactive === true && io.confirm !== undefined) {
    return await io.confirm(
      `Retry ${planned.retrySliceKeys.length} failed or unstarted slice(s) of job ${planned.original.id} now? [y/N] `,
    )
  }
  return false
}

/** How often a live swarm process checks its job record for a cancel signal. */
const CANCEL_POLL_MS = 100

/**
 * Start the swarm, print each settled slice, and answer with its result. The
 * job record is created running before the first slice starts, keeps its
 * per-slice state current through progress callbacks, lands its terminal
 * snapshot with the result, and is watched for a console cancel (or a server
 * restart interrupt) whose state this process turns into a cooperative stop.
 */
function runIdentityOf(
  parsed: ParsedArgs,
  io: CliIo,
  workspace: ReturnType<typeof loadWorkspace>,
): {
  identity: ResolvedIdentity
  validationOnly: boolean
} | null {
  const requestedId = stringFlag(parsed, 'identity')
  const hasInput = requestedId !== undefined || presentedCredential(parsed, io) !== undefined
  if (!hasInput) {
    return isValidationWorkspace(workspace.registryDir)
      ? {
          identity: { id: 'owner', kind: 'owner', workspaceClassification: 'validation' },
          validationOnly: true,
        }
      : null
  }
  const identity = authenticateCliIdentity({ registryDir: workspace.registryDir, parsed, io })
  if (identity.kind === 'validation' || identity.workspaceClassification === 'validation') {
    const authorization = authorizeAction({
      registryDir: workspace.registryDir,
      identity: identity.id,
      action: 'item.edit',
    })
    return { identity, validationOnly: authorization.validationOnly }
  }
  return { identity, validationOnly: false }
}

function runValidationOnly(
  parsed: ParsedArgs,
  io: CliIo,
  workspace: ReturnType<typeof loadWorkspace>,
): boolean {
  return runIdentityOf(parsed, io, workspace)?.validationOnly === true
}

async function executeSwarm(
  parsed: ParsedArgs,
  io: CliIo,
  prepared: PreparedRun,
  runnerName: string,
  model: string | undefined,
  validationOnly: boolean,
): Promise<RunResult> {
  const runId = newRunId()
  const eventLog = new EventLog(join(prepared.workspace.registryDir, 'events.jsonl'))
  const cache = new SliceCache(join(prepared.workspace.cacheDir, DB_FILE))
  const jobs = new JobStore(join(prepared.workspace.cacheDir, DB_FILE))
  try {
    const runFolder = join(prepared.workspace.cacheDir, 'runs', runId)
    mkdirSync(runFolder, { recursive: true })
    const live = startLiveSwarmJob({
      store: jobs,
      runId,
      task: prepared.task,
      slices: prepared.slices,
      runnerName,
      model,
      advisor: prepared.advisorScope,
      validationOnly,
    })
    const printed = new Set<string>()
    let handle: RunHandle
    try {
      handle = startRun({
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
        model,
        pair: {
          sourceName: repositoryByRole(prepared.workspace.config, 'source').name,
          targetName: repositoryByRole(prepared.workspace.config, 'target').name,
        },
        excludedMinedEntries: prepared.excludedMinedEntries,
        excludedMappingEntries: prepared.excludedMappingEntries,
        cacheBustDigests: prepared.cacheBustDigests,
        advisor: prepared.advisorScope,
        validationOnly,
        onProgress: (progress) => {
          live.progress(progress)
          printProgress(parsed, io, progress, printed)
        },
      })
    } catch (error) {
      live.fail(error)
      throw error
    }
    const onSigint = (): void => handle.cancel()
    process.once('SIGINT', onSigint)
    let externalStopHandled = false
    const cancelWatch = setInterval(() => {
      if (externalStopHandled) return
      const current = jobs.get(live.jobId)
      if (current === null) return
      const interrupted = current.state === 'failed' && current.error?.code === 'interrupted'
      if (current.state !== 'cancelled' && !interrupted) return
      externalStopHandled = true
      handle.cancel()
    }, CANCEL_POLL_MS)
    try {
      const result = await handle.result
      live.finish(result)
      return result
    } catch (error) {
      live.fail(error)
      throw error
    } finally {
      clearInterval(cancelWatch)
      process.removeListener('SIGINT', onSigint)
    }
  } finally {
    jobs.close()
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

/** The retry provenance a run result carries beside its run id, when it was a retry. */
interface RunRetryProvenance {
  parentJobId: string
  jobId: string
}

/** Print the result and, for a non-succeeded run, the error anatomy; exit code. */
function reportRun(
  parsed: ParsedArgs,
  io: CliIo,
  prepared: PreparedRun,
  result: RunResult,
  model: string | undefined,
  retry?: RunRetryProvenance,
): number {
  if (parsed.json) io.stdout(runJson(prepared, result, result.runId, model, retry))
  else io.stdout(runText(prepared, result, result.runId, model, retry))
  if (result.outcome !== 'succeeded' && result.error !== undefined) {
    const error = new AtlasError(result.error)
    io.stderr(parsed.json ? JSON.stringify(errorPayload(error), null, 2) : errorText(error))
  }
  return result.outcome === 'succeeded' ? EXIT_OK : EXIT_FAILURE
}

/**
 * How a slice's proposal is named (ticket #183 review): a fresh proposal
 * keeps its bare id under the current run, while a cached hit names the
 * full origin key, because proposal ids restart at P-001 every run. A
 * cached row with no recorded origin names no proposal at all.
 */
function proposalLabel(slice: SliceResult): string | undefined {
  if (slice.proposalId === undefined) return undefined
  return slice.originRunId === undefined
    ? slice.proposalId
    : proposalKey(slice.originRunId, slice.proposalId)
}

function runText(
  prepared: PreparedRun,
  result: RunResult,
  runId: string,
  model: string | undefined,
  retry?: RunRetryProvenance,
): string {
  const cached = result.slices.filter((slice) => slice.state === 'cached').length
  const proposals = result.slices.flatMap((slice) => {
    const label = proposalLabel(slice)
    return label === undefined ? [] : [label]
  })
  const lines = [
    `run         ${runId}  ${prepared.task}`,
    ...(retry === undefined
      ? []
      : [`retry       of job ${retry.parentJobId} (new job ${retry.jobId})`]),
    `runner      ${prepared.runnerLabel}`,
    ...(model === undefined ? [] : [`model       ${model}`]),
    `slices      ${result.slices.length} (${cached} cached)`,
    `tokens      ${result.tokensUsed.toLocaleString('en-US')} used, about ${prepared.plan.estimatedTokens.toLocaleString('en-US')} estimated`,
    `outcome     ${result.outcome}`,
  ]
  if (result.failed.length > 0) lines.push(`failed      ${result.failed.join(', ')}`)
  if (result.outcome === 'cancelled') lines.push('kept        completed slices and their proposals')
  if (prepared.task === 'mining') {
    lines.push(
      'next        review the mined proposals in Review: accepting an entry records a discovered feature and creates no port item, and starts no porting (units are derived on selection, then criteria drafting and the advisor gate)',
    )
  }
  if (prepared.task === 'mapping') {
    lines.push(
      'next        review the mapping proposals in Review: accepting one records per-tier conformance on its item (no parity, no Done); excepted tiers still need owner approval on the item proof detail, and extraction-unavailable tiers block Done until resolved',
    )
  }
  if (prepared.task === 'advisor') {
    lines.push(
      'next        review the advisor proposal in Review, then attach its notes to the item criteria for disposition: accepting it approves no criteria and starts no porting',
    )
  }
  if (prepared.task === 'criteria-draft') {
    lines.push(
      'next        review the criteria proposals in Review: accepting one saves its entries as an unapproved draft revision for the owner gate; it approves no criteria, converts no advisor notes and starts no porting',
    )
  }
  if (result.error !== undefined)
    lines.push(`error       ${result.error.code}: ${result.error.message}`)
  if (proposals.length > 0) lines.push(`proposals   ${proposals.join(', ')}`)
  // Unavailable-tier handling and ambiguous candidates stay visible in
  // the final report (ticket #148 review), never silent.
  for (const slice of result.slices) {
    for (const note of slice.unavailableTiers ?? []) {
      lines.push(
        `unavailable ${slice.key} ${note.tier} ${note.fromOutcome}->${note.toOutcome} (${note.reason ?? 'tier not present in source/target extraction'})`,
      )
    }
    for (const fabricated of slice.fabricatedTargetPointers ?? []) {
      lines.push(
        `unavailable ${slice.key} ${fabricated.tier} fabricated target pointer dropped: ${fabricated.targetPointer}`,
      )
    }
  }
  if (prepared.task === 'mapping') {
    for (const note of ambiguousCandidatesOf(prepared.slices)) {
      lines.push(
        `ambiguous   ${note.slice} ${note.sourceNodeId} -> ${note.targetId} (unconfirmed${note.ambiguousReason === undefined ? '' : `: ${note.ambiguousReason}`})`,
      )
    }
  }
  return lines.join('\n')
}

function runJson(
  prepared: PreparedRun,
  result: RunResult,
  runId: string,
  model: string | undefined,
  retry?: RunRetryProvenance,
): string {
  return JSON.stringify(
    {
      runId,
      task: prepared.task,
      ...(retry === undefined ? {} : { retryOf: retry.parentJobId, jobId: retry.jobId }),
      runner: prepared.runner.name,
      model: model ?? null,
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
      proposals: result.slices.flatMap((slice) => {
        const label = proposalLabel(slice)
        return label === undefined ? [] : [label]
      }),
      sliceResults: result.slices,
      ...(result.error === undefined ? {} : { error: result.error }),
      ...(prepared.task === 'mining'
        ? {
            note: 'Accepting a mined entry in Review records a discovered feature, creates no port item and starts no porting: a migration unit is derived when the owner selects it, then criteria drafting and the advisor gate follow',
          }
        : {}),
      ...(prepared.task === 'mapping'
        ? {
            ambiguousCandidates: ambiguousCandidatesOf(prepared.slices),
            unavailableTiers: result.slices.flatMap((slice) =>
              (slice.unavailableTiers ?? []).map((note) => ({ slice: slice.key, ...note })),
            ),
            fabricatedTargetPointers: result.slices.flatMap((slice) =>
              (slice.fabricatedTargetPointers ?? []).map((fabricated) => ({
                slice: slice.key,
                ...fabricated,
              })),
            ),
            note: 'Accepting a mapping proposal in Review records per-tier conformance on its item: no parity value is set, no exception is approved, and nothing is marked Done',
          }
        : {}),
      ...(prepared.task === 'advisor'
        ? {
            item: prepared.advisorScope?.itemId ?? null,
            module: prepared.advisorScope?.module ?? null,
            criteriaRevision: prepared.criteriaRevision ?? null,
            note: 'Review the advisor proposal in Review, then attach its notes to the item criteria for disposition: accepting it approves no criteria and starts no porting',
          }
        : {}),
      ...(prepared.task === 'criteria-draft'
        ? {
            item: prepared.itemId ?? null,
            note: 'Accepting a criteria-draft proposal in Review saves its entries as an unapproved criteria draft revision: it approves no criteria, converts no advisor notes, and starts no porting; criteria approval remains the owner gate on the proof detail',
          }
        : {}),
    },
    null,
    2,
  )
}
