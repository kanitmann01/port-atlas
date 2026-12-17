import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { combineDiscovery } from '../../core/discovery/combine.ts'
import { selectCapability } from '../../core/discovery/select.ts'
import { appendDiscoveryRecord } from '../../core/discovery/store.ts'
import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { GraphStore } from '../../core/graph/store.ts'
import { DB_FILE, loadWorkspace, repositoryByRole } from '../../core/workspace/config.ts'
import { exportDirOf, pinnedCommit } from '../../extract/build.ts'
import { extractStructuralCandidates } from '../../extract/discovery/structural.ts'
import type { NodeRepo } from '../../shared/contracts.ts'
import type { DiscoveryRecord } from '../../shared/discovery.ts'
import { createRunner } from '../../swarm/adapters.ts'
import { selectRunner } from '../../swarm/detect.ts'
import { runDiscoveryGrouping } from '../../swarm/discovery.ts'
import { type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import { authenticateCliIdentity } from '../identity-credentials.ts'
import type { CliIo } from '../render.ts'
import { EXIT_OK } from './shared.ts'

const ALLOWED_FLAGS = [
  'runner',
  'model',
  'no-ai',
  'select',
  'identity',
  'identity-credential',
  'credential',
  'credential-file',
] as const

function newDiscoveryRunId(): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  return `discovery-${stamp}-${randomBytes(3).toString('hex')}`
}

function loadSourceNodes(
  store: GraphStore,
  repo: string,
): ReturnType<GraphStore['listNodes']>['nodes'] {
  const nodes: ReturnType<GraphStore['listNodes']>['nodes'] = []
  let offset = 0
  const limit = 500
  for (;;) {
    const page = store.listNodes({ repo: repo as NodeRepo, limit, offset })
    nodes.push(...page.nodes)
    offset += page.nodes.length
    if (page.nodes.length === 0 || offset >= page.total) break
  }
  return nodes
}

function printRecord(record: DiscoveryRecord, io: CliIo): void {
  io.stdout(
    `discovery ${record.runId} ${record.method} ${record.sourceRepo}@${record.sourceCommit.slice(0, 7)} digest ${record.inputDigest.slice(0, 12)}`,
  )
  for (const tier of record.tierOutcomes) {
    const rationale = tier.rationale === undefined ? '' : ` (${tier.rationale})`
    io.stdout(`tier ${tier.tier} ${tier.outcome}${rationale}`)
  }
  for (const contradiction of record.contradictions ?? []) {
    io.stdout(`record contradiction ${contradiction.id}: ${contradiction.summary} (unresolved)`)
  }
  for (const gap of record.extractionGaps ?? []) {
    io.stdout(`extraction gap ${gap.ref}: ${gap.reason}`)
  }
  for (const capability of record.capabilities) {
    io.stdout(
      `capability ${capability.id} "${capability.name}" confidence ${capability.confidence} units ${capability.units.length} entry points ${capability.entryPoints.length}`,
    )
    for (const entryPoint of capability.entryPoints) io.stdout(`  entry ${entryPoint}`)
    for (const contradiction of capability.contradictions) {
      io.stdout(`  contradiction ${contradiction.id}: ${contradiction.summary} (unresolved)`)
    }
    for (const dependency of capability.unresolvedDependencies) {
      io.stdout(`  unresolved ${dependency.kind} ${dependency.ref}: ${dependency.reason}`)
    }
  }
}

function printSelection(selection: ReturnType<typeof selectCapability>, io: CliIo): void {
  io.stdout(
    `selection ${selection.capabilityId} "${selection.capabilityName}" record ${selection.runId} ${selection.sourceRepo}@${selection.sourceCommit.slice(0, 7)} units ${selection.units.length} files ${selection.requiredFiles.length}`,
  )
  for (const file of selection.requiredFiles) io.stdout(`  required ${file}`)
  for (const dependency of selection.directDependencies) io.stdout(`  depends ${dependency}`)
  for (const dependency of selection.sharedDependencies) io.stdout(`  shared ${dependency}`)
  for (const exclusion of selection.exclusions)
    io.stdout(`  excluded ${exclusion.ref}: ${exclusion.reason}`)
  for (const blocker of selection.blockers) io.stdout(`  blocker ${blocker}`)
  io.stdout(`scope ${selection.blocksCompleteScope ? 'blocked' : 'complete'}`)
}

export async function discoverCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  for (const name of parsed.flags.keys()) {
    if (name === 'json' || name === 'help') continue
    if (!(ALLOWED_FLAGS as readonly string[]).includes(name)) {
      throw new UsageError(`Unknown flag for discover: --${name}`)
    }
  }
  if (parsed.positionals.length > 0) {
    throw new UsageError(`Unexpected argument: ${parsed.positionals[0]}`)
  }
  const workspace = loadWorkspace(io.cwd)
  const selectId = stringFlag(parsed, 'select')
  if (selectId !== undefined) {
    if (selectId === '') {
      throw new UsageError('--select needs a discovered capability id', {
        why: 'an empty capability id cannot select anything',
        fix: 'Run atlas discover first, then pass --select <capability id>',
      })
    }
    const sourceRepo = repositoryByRole(workspace.config, 'source').name
    const dbPath = join(workspace.cacheDir, DB_FILE)
    let pinnedSourceCommit: string | undefined
    if (existsSync(dbPath)) {
      const reader = new GraphStore(dbPath, { readonly: true })
      try {
        const build = reader.currentBuild()
        const commit = build === null ? null : pinnedCommit(build.metadata, sourceRepo)
        if (commit !== null) pinnedSourceCommit = commit
      } finally {
        reader.close()
      }
    }
    const selection = selectCapability({
      registryDir: workspace.registryDir,
      capabilityId: selectId,
      sourceRepo,
      ...(pinnedSourceCommit === undefined ? {} : { pinnedSourceCommit }),
    })
    if (parsed.json) io.stdout(JSON.stringify(selection, null, 2))
    else printSelection(selection, io)
    return EXIT_OK
  }

  if (parsed.flags.get('no-ai') === true) {
    // Deterministic structural-only pass; no runner is started.
  }

  // Tracked production write identity binding (D38): the owner or an
  // authenticated non-validation identity may write discovery state.
  // Validation identities have no validation-only discovery overlay here.
  const identity = authenticateCliIdentity({ registryDir: workspace.registryDir, parsed, io })
  if (identity.kind === 'validation') {
    if (identity.workspaceClassification !== 'validation') {
      throw new AtlasError({
        code: ATLAS_CODES.validationWorkspaceRequired,
        message: `Validation identity ${identity.id} cannot run capability discovery in a production workspace`,
        why: `this workspace is classified ${identity.workspaceClassification}; validation identities run only in a validation-classified workspace`,
        fix: 'Classify the workspace validation with atlas identity classify --workspace validation for simulated workflows, or act with an owner identity',
        preserved: 'nothing was changed: no discovery record was written',
      })
    }
    throw new AtlasError({
      code: ATLAS_CODES.validationWriteUnsupported,
      message: `Validation identity ${identity.id} cannot run capability discovery`,
      why: 'registry/discovery.json is tracked production state without a validation-only overlay, so simulation is refused instead of leaking after reclassification',
      fix: 'Act with the owner identity for discovery writes, or simulate through a route that stores validation-only provenance',
      preserved: 'nothing was changed: no discovery record was written',
    })
  }

  const source = repositoryByRole(workspace.config, 'source')
  const target = repositoryByRole(workspace.config, 'target')
  const dbPath = join(workspace.cacheDir, DB_FILE)
  if (!existsSync(dbPath)) {
    throw new AtlasError({
      code: ATLAS_CODES.noBuild,
      message: 'No graph build to discover capabilities from',
      why: 'There is no current graph build, so there is no pinned source export to read',
      fix: 'Build the graph first, then run atlas discover',
      preserved: 'nothing was changed: no discovery record was written',
    })
  }
  const store = new GraphStore(dbPath, { readonly: true })
  let record: DiscoveryRecord
  let groupingAttempts: number | undefined
  try {
    const build = store.currentBuild()
    if (build === null) {
      throw new AtlasError({
        code: ATLAS_CODES.noBuild,
        message: 'No graph build to discover capabilities from',
        why: 'The workspace graph store holds no current build',
        fix: 'Build the graph first, then run atlas discover',
        preserved: 'nothing was changed: no discovery record was written',
      })
    }
    const sourceCommit = pinnedCommit(build.metadata, source.name)
    if (sourceCommit === null) {
      throw new AtlasError({
        code: ATLAS_CODES.noBuild,
        message: `The current build has no pinned commit for ${source.name}`,
        why: 'Build metadata does not name a source commit',
        fix: 'Rebuild the graph, then run atlas discover',
        preserved: 'nothing was changed: no discovery record was written',
      })
    }
    const exportDir = exportDirOf(workspace, source.name, sourceCommit)
    if (!existsSync(exportDir)) {
      throw new AtlasError({
        code: ATLAS_CODES.exportFailed,
        message: `The pinned export of ${source.name} at ${sourceCommit.slice(0, 7)} is missing`,
        why: `${exportDir} does not exist in the workspace cache`,
        fix: 'Rebuild the graph so the pinned export is written, then run atlas discover',
        preserved: 'nothing was changed: no discovery record was written',
      })
    }
    const graphNodes = loadSourceNodes(store, source.name)
    const runId = newDiscoveryRunId()
    const structural = extractStructuralCandidates({
      sourceRepo: source.name,
      sourceCommit,
      exportDir,
      graphNodes,
    })
    const noAi = parsed.flags.get('no-ai') === true
    let grouping: Awaited<ReturnType<typeof runDiscoveryGrouping>> | undefined
    if (!noAi && structural.candidates.length > 0) {
      const runner = selectRunner({
        override: stringFlag(parsed, 'runner'),
        preferred: workspace.config.runner,
        env: io.env,
      })
      const runFolder = join(workspace.cacheDir, 'runs', runId)
      const model = stringFlag(parsed, 'model')
      grouping = await runDiscoveryGrouping({
        runId,
        structural,
        pair: { sourceName: source.name, targetName: target.name },
        createRunner: () => createRunner(runner.name, { env: io.env }),
        runFolder,
        ...(model === undefined ? {} : { model }),
      })
      groupingAttempts = grouping.attempts
    }
    record = combineDiscovery({
      structural,
      ...(grouping === undefined ? {} : { grouping: grouping.answer }),
      runId,
      generatedAt: new Date().toISOString(),
    })
    appendDiscoveryRecord(workspace.registryDir, record)
  } finally {
    store.close()
  }
  if (parsed.json) {
    io.stdout(
      JSON.stringify(
        {
          ...record,
          ...(groupingAttempts === undefined ? {} : { groupingAttempts }),
          runFolder:
            groupingAttempts === undefined ? null : join(workspace.cacheDir, 'runs', record.runId),
        },
        null,
        2,
      ),
    )
  } else {
    printRecord(record, io)
    if (groupingAttempts !== undefined) {
      io.stdout(
        `grouping AI attempt${groupingAttempts === 1 ? '' : 's'} ${groupingAttempts}; bundle and transcript in .atlas/runs/${record.runId}`,
      )
    }
  }
  return EXIT_OK
}
