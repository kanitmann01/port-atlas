import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { ExecutableNotFoundError } from '../core/exec/exec.ts'
import type { BuildRecord, RepoCounts } from '../core/graph/store.ts'
import { GraphStore } from '../core/graph/store.ts'
import {
  adapterKindsOf,
  CONFIG_FILE,
  DB_FILE,
  type RepositoryConfig,
  type RepositoryRole,
  repositoryByRole,
  repositoryPath,
  type Workspace,
} from '../core/workspace/config.ts'
import type { BuildMetadata, Edge, Node, SubstrateName } from '../shared/contracts.ts'
import { buildMetadataSchema } from '../shared/contracts.ts'
import type { Repo } from '../shared/ids.ts'
import { createDecisionsExtractor } from './decisions/index.ts'
import type {
  Extractor,
  ExtractorIssue,
  ExtractorKind,
  ExtractorResult,
  GitCapability,
} from './extractor.ts'
import { createSourceFlowsExtractor, createTargetFlowsExtractor } from './flows/registered.ts'
import {
  ExportError,
  exportCommit,
  GitError,
  gitCapability,
  isGitRepository,
  resolveCommit,
} from './git.ts'
import {
  applyImports,
  type ImportRequest,
  type ImportRunSummary,
  importDanglingError,
} from './import.ts'
import { createSourceRegistryExtractor } from './registries/agent-desk/index.ts'
import { createSubstrateAdapter, SubstrateError } from './substrate/adapter.ts'
import { mapRawGraph, parseRawGraph } from './substrate/map.ts'
import { createTargetRegistryExtractor } from './target-registry/index.ts'
import { applyTier3Maps } from './tier3.ts'
import { applyTierMaps } from './tiers.ts'

/**
 * The registered extractors bound to one workspace's settings names: node
 * ids key by the configured pair, so a renamed workspace builds under its
 * own names. This is the single ordered registration point for registry and
 * document extractors.
 */
type RepoExtractorFactory = (repository: string) => Extractor

function withExtractorName(extractor: Extractor, name: string): Extractor {
  return { ...extractor, name }
}

function aliased(factory: RepoExtractorFactory, kind: string): RepoExtractorFactory {
  return (repository) => withExtractorName(factory(repository), kind)
}

/**
 * The selectable adapter kinds per slot (workspace settings
 * `adapters.<slot>`): each kind names a factory, and alias kinds register
 * the same implementation under that second name so the build summary
 * shows the selection. An unknown kind is a coded config error naming it.
 */
const SOURCE_REGISTRY_FACTORIES: Record<string, RepoExtractorFactory> = {
  'agent-desk-registry': (repository) => createSourceRegistryExtractor(repository),
  'source-registry-alias': aliased(
    (repository) => createSourceRegistryExtractor(repository),
    'source-registry-alias',
  ),
}
const TARGET_REGISTRY_FACTORIES: Record<string, RepoExtractorFactory> = {
  'target-registry': (repository) => createTargetRegistryExtractor(repository),
  'target-registry-alias': aliased(
    (repository) => createTargetRegistryExtractor(repository),
    'target-registry-alias',
  ),
}
const SOURCE_FLOWS_FACTORIES: Record<string, RepoExtractorFactory> = {
  'source-flows': (repository) => createSourceFlowsExtractor(repository),
  'source-flows-alias': aliased(
    (repository) => createSourceFlowsExtractor(repository),
    'source-flows-alias',
  ),
}
const TARGET_FLOWS_FACTORIES: Record<string, RepoExtractorFactory> = {
  'target-flows': (repository) => createTargetFlowsExtractor(repository),
  'target-flows-alias': aliased(
    (repository) => createTargetFlowsExtractor(repository),
    'target-flows-alias',
  ),
}
const DECISIONS_FACTORIES: Record<string, (source: string, target: string) => Extractor> = {
  decisions: (source, target) => createDecisionsExtractor(source, target),
  'decisions-alias': (source, target) =>
    withExtractorName(createDecisionsExtractor(source, target), 'decisions-alias'),
}

function factoryFor<T>(factories: Record<string, T>, kind: string, slot: string): T {
  const factory = factories[kind]
  if (factory !== undefined) return factory
  throw new AtlasError({
    code: ATLAS_CODES.configInvalid,
    message: `Unknown ${slot} adapter kind "${kind}"`,
    why: `known ${slot} kinds: ${Object.keys(factories).join(', ')}`,
    fix: `Set adapters.${slot} to a known kind in ${CONFIG_FILE}, or remove it to use the default`,
    preserved: 'nothing was changed: the workspace was only read',
  })
}

export function registeredExtractorsFor(workspace: Workspace): readonly Extractor[] {
  const source = repositoryByRole(workspace.config, 'source')
  const target = repositoryByRole(workspace.config, 'target')
  const kinds = adapterKindsOf(workspace.config)
  return [
    factoryFor(SOURCE_REGISTRY_FACTORIES, kinds.sourceRegistry, 'sourceRegistry')(source.name),
    factoryFor(TARGET_REGISTRY_FACTORIES, kinds.targetRegistry, 'targetRegistry')(target.name),
    factoryFor(SOURCE_FLOWS_FACTORIES, kinds.sourceFlows, 'sourceFlows')(source.name),
    factoryFor(TARGET_FLOWS_FACTORIES, kinds.targetFlows, 'targetFlows')(target.name),
    factoryFor(DECISIONS_FACTORIES, kinds.decisions, 'decisions')(source.name, target.name),
  ]
}

// The import step lives in its own module; these stay the build's public names.
export type { ImportRequest, ImportRunSummary } from './import.ts'

export interface BuildOptions {
  workspace: Workspace
  /** Pin the source repository at this commit instead of HEAD. */
  sourceCommit?: string | undefined
  /** Pin the target repository at this commit instead of HEAD. */
  targetCommit?: string | undefined
  /** Existing graph files to merge beside the code-only extraction. */
  imports?: readonly ImportRequest[] | undefined
  /** Extractors to run after the substrate; defaults to the registered list. */
  extractors?: readonly Extractor[] | undefined
  env?: NodeJS.ProcessEnv | undefined
  /** Stop a hung external tool after this many milliseconds; unset means no limit. */
  toolTimeoutMs?: number | undefined
  /** Optional progress reporter; the default reports nothing. */
  onProgress?: BuildProgressReporter | undefined
  /**
   * Stop the build between steps: when aborted, the build refuses with
   * ATLAS_BUILD_CANCELLED at the next step boundary and the previous build
   * stays current, as with any failed build.
   */
  signal?: AbortSignal | undefined
}

/** One step of build progress: a named phase against a real total. */
export interface BuildProgress {
  phase: string
  done: number
  total: number
}

export type BuildProgressReporter = (progress: BuildProgress) => void

/** The build's counted steps: two pins, two extracts, one merge, one load. */
export const BUILD_PROGRESS_TOTAL = 6

export interface RepositoryBuildSummary {
  name: string
  role: RepositoryRole
  commit: string
  outcome: 'built'
}

export interface ExtractorRunSummary {
  name: string
  repo: Repo
  kind: ExtractorKind
  summary: Record<string, number>
}

/** One issue from an extractor, with the extractor that reported it. */
export interface ExtractorWarning extends ExtractorIssue {
  extractor: string
}

/** An edge an extractor emitted, kept with its extractor for the dangling rule. */
interface ExtractorEdge {
  extractor: string
  edge: Edge
}

export interface BuildSummary {
  buildId: string
  metadata: BuildMetadata
  repositories: RepositoryBuildSummary[]
  nodes: number
  edges: number
  byRepo: Record<string, RepoCounts>
  /** Builds of the same pins that this build replaced. */
  replacedBuilds: number
  extractors: ExtractorRunSummary[]
  /** One entry per imported graph file; empty without --import. */
  imports: ImportRunSummary[]
  /** Issues from extractors; they never fail the build. */
  warnings: ExtractorWarning[]
  durationMs: number
}

interface Pin {
  repository: RepositoryConfig
  path: string
  commit: string
}

/** The commit a repository was pinned at, from a build's metadata. */
export function pinnedCommit(metadata: BuildMetadata, repositoryName: string): string | null {
  const repos = metadata.repos as Record<string, { commit: string } | undefined>
  return repos[repositoryName]?.commit ?? null
}

/** Plain sentence for an error's `preserved` line. */
export function preservedBuildText(build: BuildRecord | null): string {
  if (build === null) return 'nothing: there was no previous build'
  const pins = Object.entries(build.metadata.repos)
    .flatMap(([name, entry]) =>
      entry === undefined ? [] : [`${name}@${entry.commit.slice(0, 7)}`],
    )
    .join(', ')
  const detail = pins === '' ? '' : ` (${pins})`
  return `the previous build ${build.id.slice(0, 8)}${detail} is still current`
}

function samePins(a: BuildMetadata, b: BuildMetadata): boolean {
  const names = new Set([...Object.keys(a.repos), ...Object.keys(b.repos)])
  for (const name of names) {
    if (pinnedCommit(a, name) !== pinnedCommit(b, name)) return false
  }
  return names.size > 0
}

function substrateInstallHint(name: SubstrateName): string {
  if (name === 'graphify') {
    return 'Install it with "uv tool install graphifyy" (or "pipx install graphifyy"), or switch to the MIT alternative by setting adapters.substrate to graphify-ts in atlas.config.json'
  }
  return 'Install it with "npm install -g graphify-ts", or switch to the Python tool by setting adapters.substrate to graphify in atlas.config.json'
}

async function pinRepository(
  workspace: Workspace,
  repository: RepositoryConfig,
  requested: string | undefined,
  preserved: string,
  env: NodeJS.ProcessEnv | undefined,
): Promise<Pin> {
  const path = repositoryPath(workspace, repository)
  if (!existsSync(path)) {
    throw new AtlasError({
      code: ATLAS_CODES.repoMissing,
      message: `The ${repository.role} repository ${repository.name} is missing`,
      why: `${path} does not exist`,
      fix: `Restore the repository, or fix its path in ${workspace.configPath}`,
      preserved,
    })
  }
  let isRepository: boolean
  try {
    isRepository = await isGitRepository(path, { env })
  } catch (error) {
    if (error instanceof ExecutableNotFoundError) {
      throw new AtlasError({
        code: ATLAS_CODES.gitMissing,
        message: 'git is not installed or not on PATH',
        why: 'The build reads the repositories with read-only git commands (rev-parse, archive)',
        fix: 'Install git from https://git-scm.com and make sure it is on PATH',
        preserved,
      })
    }
    throw error
  }
  if (!isRepository) {
    throw new AtlasError({
      code: ATLAS_CODES.repoNotGit,
      message: `${repository.name} is not a git repository`,
      why: `${path} exists but git cannot read a repository there`,
      fix: 'Point the workspace at a git checkout, or run atlas init again',
      preserved,
    })
  }
  const rev = requested ?? 'HEAD'
  try {
    return { repository, path, commit: await resolveCommit(path, rev, { env }) }
  } catch (error) {
    if (error instanceof GitError) {
      throw new AtlasError({
        code: ATLAS_CODES.commitUnknown,
        message: `Unknown commit "${rev}" in ${repository.name}`,
        why: error.stderr !== '' ? error.stderr : error.message,
        fix: `Pass a commit that exists in ${repository.name}, or omit the commit flag to pin HEAD`,
        preserved,
      })
    }
    throw error
  }
}

/** Where one pinned commit is exported: `repos/<repository>/<commit>` under the cache. */
export function exportDirOf(workspace: Workspace, repositoryName: string, commit: string): string {
  return join(workspace.cacheDir, 'repos', repositoryName, commit)
}

/** Where the substrate writes its output and the merged graph. */
function graphDirOf(workspace: Workspace): string {
  return join(workspace.cacheDir, 'graph')
}

/** One repository's extraction output; the folder name is the merge tag of its nodes. */
function extractionDirOf(workspace: Workspace, repositoryName: string): string {
  return join(graphDirOf(workspace), repositoryName)
}

/**
 * Open the workspace database, creating the cache folder first: a deleted
 * cache means a rebuild, not a crash. Any failure is a coded error with a fix.
 */
export function openWorkspaceStore(workspace: Workspace, preserved?: string): GraphStore {
  mkdirSync(workspace.cacheDir, { recursive: true })
  try {
    return new GraphStore(join(workspace.cacheDir, DB_FILE))
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.storeUnreadable,
      message: 'The graph database cannot be opened',
      why: error instanceof Error ? error.message : String(error),
      fix: 'Delete the cache folder and run atlas build again',
      preserved:
        preserved ?? 'nothing was changed: the existing cache is left in place until you delete it',
    })
  }
}

/**
 * Build the knowledge graph: pin both repositories, export each pin with
 * git archive, extract the exports with the substrate adapter, merge, map into
 * the shared contracts and load the result through the graph store. Only a
 * complete build becomes current; a failure leaves the previous one in place.
 * Optional import graph files are merged in beside the code-only extraction.
 */
export async function buildGraph(options: BuildOptions): Promise<BuildSummary> {
  const started = Date.now()
  const { workspace } = options
  const source = repositoryByRole(workspace.config, 'source')
  const target = repositoryByRole(workspace.config, 'target')
  const adapter = createSubstrateAdapter(workspace.config.adapters.substrate, { env: options.env })
  let store: GraphStore | undefined
  const importRequests = options.imports ?? []

  try {
    store = openWorkspaceStore(workspace)
    const preserved = preservedBuildText(store.currentBuild())
    const throwIfCancelled = (): void => {
      if (options.signal?.aborted !== true) return
      throw new AtlasError({
        code: ATLAS_CODES.buildCancelled,
        message: 'The build was cancelled',
        why: 'The build was stopped before it finished',
        fix: 'Start the build again when you are ready',
        preserved,
      })
    }
    // Reading, mapping and merging an import is a counted step of its own; a
    // build without one keeps the six steps and their numbers.
    const progressTotal = BUILD_PROGRESS_TOTAL + (importRequests.length > 0 ? 1 : 0)
    const report = (phase: string, done: number): void => {
      options.onProgress?.({ phase, done, total: progressTotal })
    }
    if (importRequests.length > 0 && adapter.name !== 'graphify') {
      throw new AtlasError({
        code: ATLAS_CODES.importUnsupported,
        message: `The ${adapter.name} substrate has no documented richer graph output to import`,
        why: "An import is the substrate tool's own richer pass, and graphify-ts documents only its code-only generate output",
        fix: 'Set adapters.substrate to graphify in atlas.config.json, or build without --import',
        preserved,
      })
    }
    const pins: Pin[] = []
    report('Pinning repositories', 0)
    for (const repository of [source, target]) {
      throwIfCancelled()
      const requested = repository.role === 'source' ? options.sourceCommit : options.targetCommit
      pins.push(await pinRepository(workspace, repository, requested, preserved, options.env))
      report('Pinning repositories', pins.length)
    }

    let version: string
    try {
      version = await adapter.version()
    } catch (error) {
      if (error instanceof ExecutableNotFoundError) {
        throw new AtlasError({
          code: ATLAS_CODES.substrateMissing,
          message: `The substrate tool "${error.executable}" is not installed`,
          why: `${error.executable} was not found on PATH (PATHEXT included)`,
          fix: substrateInstallHint(adapter.name),
          preserved,
        })
      }
      throw error
    }

    const graphs: string[] = []
    let extracted = 2
    for (const pin of pins) {
      throwIfCancelled()
      const exportDir = exportDirOf(workspace, pin.repository.name, pin.commit)
      const outDir = extractionDirOf(workspace, pin.repository.name)
      try {
        await exportCommit(pin.path, pin.commit, exportDir, { env: options.env })
      } catch (error) {
        throw new AtlasError({
          code: ATLAS_CODES.exportFailed,
          message: `Exporting ${pin.repository.name} at ${pin.commit.slice(0, 7)} failed`,
          why:
            error instanceof GitError || error instanceof ExportError
              ? error.message
              : String(error),
          fix: 'Check that git can read the repository, then run atlas build again',
          preserved,
        })
      }
      report(`Extracting ${pin.repository.name}`, extracted)
      try {
        graphs.push(await adapter.extract({ exportDir, outDir }))
      } catch (error) {
        throw substrateFailure(adapter.name, error, preserved)
      }
      extracted += 1
      report(`Extracting ${pin.repository.name}`, extracted)
    }

    throwIfCancelled()
    report('Merging the two graphs', extracted)
    const mergedPath = join(graphDirOf(workspace), 'merged.json')
    let mergedFile: string
    try {
      mergedFile = await adapter.merge({ graphs, outPath: mergedPath })
    } catch (error) {
      throw substrateFailure(adapter.name, error, preserved)
    }
    report('Merging the two graphs', extracted + 1)

    let mergedJson: unknown
    try {
      mergedJson = JSON.parse(readFileSync(mergedFile, 'utf8'))
    } catch (error) {
      throw new AtlasError({
        code: ATLAS_CODES.graphInvalid,
        message: 'The merged graph is not valid JSON',
        why: error instanceof Error ? error.message : String(error),
        fix: 'Delete the cache folder and run atlas build again',
        preserved,
      })
    }
    const raw = withPreserved(() => parseRawGraph(mergedJson, mergedFile), preserved)
    const mapped = mapRawGraph(raw, {
      repos: workspace.config.repositories.map((repository) => repository.name),
      extractor: adapter.name,
    })
    if (mapped.nodes.length === 0) {
      throw new AtlasError({
        code: ATLAS_CODES.graphInvalid,
        message: 'The substrate produced no nodes',
        why: `The merged graph at ${mergedFile} has no node tagged with a configured repository`,
        fix: 'Check that the export contains code, then run atlas build again',
        preserved,
      })
    }

    const warnings: ExtractorWarning[] = []
    if (mapped.fileNodesWithoutPath > 0) {
      const count = mapped.fileNodesWithoutPath
      warnings.push({
        extractor: adapter.name,
        path: mergedFile,
        message: `${count} File node${count === 1 ? '' : 's'} had no source path and kept the tool key`,
      })
    }

    // Every extractor sees the whole build: each export by repository name,
    // and read-only git plumbing bound to each live repository.
    const exportsByRepository: Record<string, string> = {}
    const gitByRepository: Record<string, GitCapability> = {}
    for (const pin of pins) {
      exportsByRepository[pin.repository.name] = exportDirOf(
        workspace,
        pin.repository.name,
        pin.commit,
      )
      gitByRepository[pin.repository.name] = gitCapability(pin.path, {
        env: options.env,
        ...(options.toolTimeoutMs === undefined ? {} : { timeoutMs: options.toolTimeoutMs }),
      })
    }

    const extractorRuns: ExtractorRunSummary[] = []
    const extractorNodes: Node[] = []
    const extractorEdges: ExtractorEdge[] = []
    for (const extractor of options.extractors ?? registeredExtractorsFor(workspace)) {
      const pin = pins.find((candidate) => candidate.repository.name === extractor.repo)
      if (pin === undefined) {
        throw new AtlasError({
          code: ATLAS_CODES.configInvalid,
          message: `Extractor ${extractor.name} reads ${extractor.repo}, which is not in this workspace`,
          why: `Configured repositories: ${pins.map((candidate) => candidate.repository.name).join(', ')}`,
          fix: 'Run atlas init with both repositories, or remove the extractor',
          preserved,
        })
      }
      let result: ExtractorResult
      try {
        result = await extractor.run({
          exportDir: exportDirOf(workspace, pin.repository.name, pin.commit),
          commit: pin.commit,
          exports: exportsByRepository,
          git: gitByRepository,
        })
      } catch (error) {
        throw new AtlasError({
          code: ATLAS_CODES.extractorFailed,
          message: `Extractor ${extractor.name} failed on ${extractor.repo}`,
          why: error instanceof Error ? error.message : String(error),
          fix: 'Fix the extractor or its input, then run atlas build again',
          preserved,
        })
      }
      extractorNodes.push(...result.nodes)
      for (const edge of result.edges) extractorEdges.push({ extractor: extractor.name, edge })
      for (const issue of result.issues) warnings.push({ extractor: extractor.name, ...issue })
      extractorRuns.push({
        name: extractor.name,
        repo: extractor.repo,
        kind: extractor.kind,
        summary: result.summary,
      })
    }

    // An extractor edge whose endpoint is not a node of the combined graph is
    // dropped, counted per extractor and warned about: an extractor may cite a
    // file the substrate never produced, and that is a warning, not a failure.
    const combinedNodeIds = new Set([...mapped.nodes, ...extractorNodes].map((node) => node.id))
    const dropped = new Map<string, { ids: string[]; firstSource: string }>()
    const keptEdges: Edge[] = []
    for (const { extractor, edge } of extractorEdges) {
      if (combinedNodeIds.has(edge.source) && combinedNodeIds.has(edge.target)) {
        keptEdges.push(edge)
        continue
      }
      const entry = dropped.get(extractor) ?? { ids: [], firstSource: edge.source }
      entry.ids.push(edge.id)
      dropped.set(extractor, entry)
    }
    for (const [extractor, { ids, firstSource }] of dropped) {
      warnings.push({
        extractor,
        path: firstSource,
        message: `Dropped ${ids.length} edge${ids.length === 1 ? '' : 's'} whose endpoints are not nodes of this build (first: ${ids.slice(0, 3).join(', ')})`,
      })
    }

    // Tier 0 to 3 maps are put into the live build here, over the combined
    // substrate and extractor graph, as part of the registered pipeline: a
    // caller that supplies its own extractors gets exactly what it asked
    // for and no tier pass on top.
    let finalNodes: Node[] = [...mapped.nodes, ...extractorNodes]
    let finalEdges: Edge[] = [...mapped.edges, ...keptEdges]
    if (options.extractors === undefined) {
      const tiered = applyTierMaps({
        nodes: finalNodes,
        edges: finalEdges,
        sourceRepo: source.name,
        targetRepo: target.name,
      })
      // Tier 3 reads the pinned export text of each substrate function file:
      // the substrate graph carries no intra-function facts of its own.
      const tier3Sources = new Map<string, string>()
      for (const pin of pins) {
        const exportDir = exportDirOf(workspace, pin.repository.name, pin.commit)
        const files = new Set(
          finalNodes
            .filter(
              (node) =>
                node.repo === pin.repository.name &&
                (node.kind === 'Symbol' || node.kind === 'Module') &&
                node.label.endsWith('()') &&
                node.file !== undefined,
            )
            .map((node) => node.file as string),
        )
        for (const file of files) {
          try {
            tier3Sources.set(
              `${pin.repository.name}:${file}`,
              readFileSync(join(exportDir, ...file.split('/')), 'utf8'),
            )
          } catch {
            // A file the export does not hold contributes no Tier 3 facts.
          }
        }
      }
      const dataPoints = applyTier3Maps({
        nodes: tiered.nodes,
        edges: tiered.edges,
        sourceRepo: source.name,
        targetRepo: target.name,
        sources: tier3Sources,
      })
      finalNodes = dataPoints.nodes
      finalEdges = dataPoints.edges
      extractorRuns.push(
        {
          name: 'tier-maps',
          repo: source.name,
          kind: 'registry',
          summary: {
            ...tiered.summary,
            ...dataPoints.summary,
            sourceCapabilities: tiered.nodes.filter(
              (node) => node.kind === 'Capability' && node.repo === source.name,
            ).length,
          },
        },
        {
          name: 'tier-maps',
          repo: target.name,
          kind: 'registry',
          summary: {
            ...tiered.summary,
            ...dataPoints.summary,
            targetCapabilities: tiered.nodes.filter(
              (node) => node.kind === 'Capability' && node.repo === target.name,
            ).length,
          },
        },
      )
    }

    // The import adds to the code-only extraction; a parsed fact that both
    // sides produce stays one code-only record.
    if (importRequests.length > 0) report('Importing the graph', BUILD_PROGRESS_TOTAL - 1)
    const importOutcome = await applyImports({
      requests: importRequests,
      workspace,
      adapter,
      pins: pins.map((pin) => ({ name: pin.repository.name, commit: pin.commit })),
      env: options.env,
      preserved,
      baseNodes: finalNodes,
      baseEdges: finalEdges,
    })
    if (importRequests.length > 0) report('Importing the graph', BUILD_PROGRESS_TOTAL)
    const mergedNodes = importOutcome.nodes
    const mergedEdges = importOutcome.edges
    const importedNodeIds = importOutcome.importedNodeIds
    const importedEdgeIds = importOutcome.importedEdgeIds
    const importSummaries = importOutcome.summaries
    const importMetadata = importOutcome.metadata

    let metadata: BuildMetadata
    try {
      metadata = buildMetadataSchema.parse({
        builtAt: new Date().toISOString(),
        substrate: adapter.name,
        substrateVersion: version,
        repos: Object.fromEntries(
          pins.map((pin) => [
            pin.repository.name,
            { commit: pin.commit, exportedAt: new Date().toISOString(), outcome: 'built' },
          ]),
        ),
        ...(importMetadata.length === 0 ? {} : { imports: importMetadata }),
      })
    } catch (error) {
      throw new AtlasError({
        code: ATLAS_CODES.configInvalid,
        message: 'The build record is not valid',
        why: error instanceof Error ? error.message : String(error),
        fix: `Check the repositories in ${CONFIG_FILE}, then run atlas init again`,
        preserved,
      })
    }
    throwIfCancelled()
    let build: BuildRecord
    try {
      build = store.createBuild(metadata)
    } catch (error) {
      throw new AtlasError({
        code: ATLAS_CODES.loadFailed,
        message: 'Writing the build record failed',
        why: error instanceof Error ? error.message : String(error),
        fix: 'Delete the cache folder and run atlas build again',
        preserved,
      })
    }
    try {
      report('Loading the graph', progressTotal - 1)
      // Substrate, extractor and import output load together, through the
      // same contract and endpoint integrity checks.
      store.writeGraph(build.id, mergedNodes, mergedEdges, {
        importedNodeIds,
        importedEdgeIds,
      })
      store.setCurrentBuild(build.id)
      report('Loading the graph', progressTotal)
    } catch (error) {
      store.deleteBuild(build.id)
      // Only a dangling edge the import wrote gets the import's code; a base
      // edge keeps the store's own error and message.
      const importError = importDanglingError(error, importedEdgeIds, preserved)
      if (importError !== null) throw importError
      throw new AtlasError({
        code: ATLAS_CODES.loadFailed,
        message: 'Loading the graph into the database failed',
        why: error instanceof Error ? error.message : String(error),
        fix: 'Delete the cache folder and run atlas build again',
        preserved,
      })
    }

    let replacedBuilds = 0
    for (const earlier of store.listBuilds()) {
      if (earlier.id === build.id || !samePins(earlier.metadata, metadata)) continue
      store.deleteBuild(earlier.id)
      replacedBuilds += 1
    }

    const stats = store.stats()
    return {
      buildId: build.id,
      metadata,
      repositories: pins.map((pin) => ({
        name: pin.repository.name,
        role: pin.repository.role,
        commit: pin.commit,
        outcome: 'built',
      })),
      nodes: stats.nodes.total,
      edges: stats.edges.total,
      byRepo: store.countsByRepo(),
      replacedBuilds,
      extractors: extractorRuns,
      imports: importSummaries,
      warnings,
      durationMs: Date.now() - started,
    }
  } finally {
    store?.close()
  }
}

/** Give a coded error the build's preserved line, which knows the context. */
function withPreserved<T>(run: () => T, preserved: string): T {
  try {
    return run()
  } catch (error) {
    if (error instanceof AtlasError) {
      throw new AtlasError({
        code: error.code,
        message: error.message,
        ...(error.why === undefined ? {} : { why: error.why }),
        ...(error.fix === undefined ? {} : { fix: error.fix }),
        preserved,
      })
    }
    throw error
  }
}

function substrateFailure(tool: string, error: unknown, preserved: string): AtlasError {
  if (error instanceof ExecutableNotFoundError) {
    return new AtlasError({
      code: ATLAS_CODES.substrateMissing,
      message: `The substrate tool "${error.executable}" is not installed`,
      why: `${error.executable} was not found on PATH (PATHEXT included)`,
      fix: substrateInstallHint(tool === 'graphify' ? 'graphify' : 'graphify-ts'),
      preserved,
    })
  }
  const why = error instanceof SubstrateError ? error.stderr || error.message : String(error)
  return new AtlasError({
    code: ATLAS_CODES.substrateFailed,
    message: `The substrate tool ${tool} failed`,
    why,
    fix: 'Check the tool works on the export, then run atlas build again',
    preserved,
  })
}
