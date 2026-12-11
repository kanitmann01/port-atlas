import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { ExecutableNotFoundError } from '../core/exec/exec.ts'
import { DanglingEdgesError } from '../core/graph/errors.ts'
import type { BuildRecord, RepoCounts } from '../core/graph/store.ts'
import { GraphStore } from '../core/graph/store.ts'
import {
  CONFIG_FILE,
  DB_FILE,
  type RepositoryConfig,
  type RepositoryRole,
  relativeToWorkspace,
  repositoryByRole,
  repositoryPath,
  type Workspace,
} from '../core/workspace/config.ts'
import type { BuildImport, BuildMetadata, Edge, Node, SubstrateName } from '../shared/contracts.ts'
import { buildMetadataSchema } from '../shared/contracts.ts'
import type { Repo } from '../shared/ids.ts'
import type { Provenance } from '../shared/vocab.ts'
import { decisionsExtractor } from './decisions/index.ts'
import type {
  Extractor,
  ExtractorIssue,
  ExtractorKind,
  ExtractorResult,
  GitCapability,
} from './extractor.ts'
import {
  ExportError,
  exportCommit,
  GitError,
  gitCapability,
  isGitRepository,
  resolveCommit,
} from './git.ts'
import { agentDeskRegistry } from './registries/agent-desk/index.ts'
import { createSubstrateAdapter, type SubstrateAdapter, SubstrateError } from './substrate/adapter.ts'
import { mapRawGraph, parseRawGraph } from './substrate/map.ts'
import { targetRegistry } from './target-registry/index.ts'

/**
 * The single ordered registration point for registry and document extractors.
 * Tickets #8 and #9 append their extractors here.
 */
export const REGISTERED_EXTRACTORS: readonly Extractor[] = [
  agentDeskRegistry,
  targetRegistry,
  decisionsExtractor,
]

/** One graph file to import beside the pinned extraction of a repository. */
export interface ImportRequest {
  /** The configured repository the graph belongs to. */
  repository: string
  /** The graph file, resolved against the workspace root when relative. */
  path: string
  /** The commit the import was made at; it must exist in the repository. */
  commit: string
}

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

/** One import as the build reports it. */
export interface ImportRunSummary {
  repository: string
  /** The graph file as the build record names it. */
  path: string
  sha256: string
  /** The commit the import was made at, resolved to a full id. */
  commit: string
  /** Rows that came only from this import and are in the build. */
  nodes: number
  edges: number
  /** Of those, how many are model-produced proposals. */
  proposedNodes: number
  proposedEdges: number
  /** n-ary records skipped: they have no binary edge form. */
  hyperedges: number
  /** The first few skipped hyperedge ids. */
  hyperedgeIds: string[]
  /** Records of the import file that a same-id record displaced or repeated. */
  skippedNodes: number
  skippedEdges: number
  /** The first few skipped node or edge ids. */
  skippedIds: string[]
  /** How the import's records met the build's own, and who won each id. */
  merge: { nodes: ImportMergeCounts; edges: ImportMergeCounts }
  /** The first few ids a base record displaced, and the import replaced. */
  displacedIds: string[]
  replacedIds: string[]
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

interface ImportFile {
  path: string
  sha256: string
  raw: ReturnType<typeof parseRawGraph>
}

/** Read one import file: its bytes, digest and the parsed raw graph. */
function readImportFile(
  request: ImportRequest,
  workspace: Workspace,
  preserved: string,
): ImportFile {
  const importPath = resolve(workspace.root, request.path)
  let content: Buffer
  try {
    content = readFileSync(importPath)
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.importInvalid,
      message: `The import graph for ${request.repository} cannot be read`,
      why: `${importPath}: ${error instanceof Error ? error.message : String(error)}`,
      fix: 'Check the --import path, then run atlas build again',
      preserved,
    })
  }
  const sha256 = createHash('sha256').update(content).digest('hex')
  let json: unknown
  try {
    json = JSON.parse(content.toString('utf8'))
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.importInvalid,
      message: `The import graph for ${request.repository} is not valid JSON`,
      why: `${importPath}: ${error instanceof Error ? error.message : String(error)}`,
      fix: 'Point --import at the graph.json the substrate tool wrote',
      preserved,
    })
  }
  try {
    return { path: importPath, sha256, raw: parseRawGraph(json, importPath) }
  } catch (error) {
    if (!(error instanceof AtlasError)) throw error
    throw new AtlasError({
      code: ATLAS_CODES.importInvalid,
      message: `The import graph for ${request.repository} is not readable`,
      why: `${importPath}: ${error.why ?? error.message}`,
      fix: 'Point --import at the graph.json the substrate tool wrote',
      preserved,
    })
  }
}

/** Resolve the commit an import was made at in its repository, read-only. */
async function resolveImportCommit(
  request: ImportRequest,
  pin: Pin,
  env: NodeJS.ProcessEnv | undefined,
  preserved: string,
): Promise<string> {
  try {
    return await resolveCommit(pin.path, request.commit, { env })
  } catch (error) {
    if (error instanceof GitError) {
      throw new AtlasError({
        code: ATLAS_CODES.commitUnknown,
        message: `Unknown import commit "${request.commit}" in ${request.repository}`,
        why: error.stderr !== '' ? error.stderr : error.message,
        fix: `Pass a commit that exists in ${request.repository}, or drop --import-commit`,
        preserved,
      })
    }
    throw error
  }
}

/** How an import's records met the build's own, per record type. */
export interface ImportMergeCounts {
  /** Import records that became new rows. */
  kept: number
  /** Import records whose id a base record already had. */
  merged: number
  /** Of merged, the ones the import won: a parsed fact replaced a base proposal. */
  replaced: number
  /** Of merged, the ones a base record displaced. */
  displaced: number
}

export interface MergeResult<T> {
  records: T[]
  /** Ids of the records that came only from the import. */
  importedIds: Set<string>
  /** Base ids two different records claimed; a build reports them as an error. */
  duplicateBaseIds: string[]
  counts: ImportMergeCounts
  /** The first few ids behind counts.displaced, for the warning. */
  displacedIds: string[]
  /** The first few ids behind counts.replaced, for the warning. */
  replacedIds: string[]
}

/** How many ids a warning names. */
const MAX_REPORTED_MERGE_IDS = 5

/**
 * Merge imported records into the build's own, one record per id. A parsed
 * fact wins over a proposal whichever side it is on; otherwise the record
 * already present wins, so a model-produced import never overwrites anything
 * and a shared id stays code-only. A row counts as imported only when no base
 * record had its id. Base ids are kept unique like the store used to require:
 * a tie is reported in duplicateBaseIds instead of silently dropped. Every
 * import record set aside is counted, and so is every base record displaced.
 */
export function mergeImported<T extends { id: string; provenance: Provenance }>(
  base: readonly T[],
  incoming: readonly T[],
): MergeResult<T> {
  interface Entry {
    record: T
    imported: boolean
  }
  const byId = new Map<string, Entry>()
  const duplicateBaseIds: string[] = []
  for (const record of base) {
    const existing = byId.get(record.id)
    if (existing === undefined) {
      byId.set(record.id, { record, imported: false })
    } else if (existing.record.provenance !== 'parsed' && record.provenance === 'parsed') {
      existing.record = record
    } else if (existing.record.provenance === record.provenance) {
      // Provenance cannot decide: report the tie rather than drop a record silently.
      duplicateBaseIds.push(record.id)
    }
  }
  const counts: ImportMergeCounts = { kept: 0, merged: 0, replaced: 0, displaced: 0 }
  const displacedIds: string[] = []
  const replacedIds: string[] = []
  for (const record of incoming) {
    const existing = byId.get(record.id)
    if (existing === undefined) {
      byId.set(record.id, { record, imported: true })
      counts.kept += 1
      continue
    }
    counts.merged += 1
    if (existing.record.provenance !== 'parsed' && record.provenance === 'parsed') {
      existing.record = record
      // The id already existed in the base, so the row stays code-only.
      existing.imported = false
      counts.replaced += 1
      if (replacedIds.length < MAX_REPORTED_MERGE_IDS) replacedIds.push(record.id)
    } else {
      counts.displaced += 1
      if (displacedIds.length < MAX_REPORTED_MERGE_IDS) displacedIds.push(record.id)
    }
  }
  const records: T[] = []
  const importedIds = new Set<string>()
  for (const [id, entry] of byId) {
    records.push(entry.record)
    if (entry.imported) importedIds.add(id)
  }
  return { records, importedIds, duplicateBaseIds, counts, displacedIds, replacedIds }
}

/** What one run of the import step contributes to a build. */
export interface ImportOutcome {
  nodes: Node[]
  edges: Edge[]
  importedNodeIds: Set<string>
  importedEdgeIds: Set<string>
  summaries: ImportRunSummary[]
  metadata: BuildImport[]
}

/** Fail as the store used to when two base records claim one id. */
function assertUniqueBaseIds(ids: readonly string[], what: string, preserved: string): void {
  if (ids.length === 0) return
  throw new AtlasError({
    code: ATLAS_CODES.loadFailed,
    message: `The graph has duplicate ${what} ids`,
    why: ids.slice(0, 5).join(', ') + (ids.length > 5 ? ` (and ${ids.length - 5} more)` : ''),
    fix: 'Fix the extractor that emits them, then run atlas build again',
    preserved,
  })
}

/** Read, map and merge every requested import into the build's records. */
async function applyImports(input: {
  requests: readonly ImportRequest[]
  pins: readonly Pin[]
  workspace: Workspace
  adapter: SubstrateAdapter
  env: NodeJS.ProcessEnv | undefined
  preserved: string
  baseNodes: readonly Node[]
  baseEdges: readonly Edge[]
}): Promise<ImportOutcome> {
  let nodes: Node[] = [...input.baseNodes]
  let edges: Edge[] = [...input.baseEdges]
  const importedNodeIds = new Set<string>()
  const importedEdgeIds = new Set<string>()
  const summaries: ImportRunSummary[] = []
  const metadata: BuildImport[] = []
  for (const request of input.requests) {
    const pin = input.pins.find((candidate) => candidate.repository.name === request.repository)
    if (pin === undefined) {
      throw new AtlasError({
        code: ATLAS_CODES.configInvalid,
        message: `The import names ${request.repository}, which is not one of this workspace's repositories`,
        why: `Configured repositories: ${input.pins.map((candidate) => candidate.repository.name).join(', ')}`,
        fix: 'Run atlas init with both repositories, or fix the --import flag',
        preserved: input.preserved,
      })
    }
    const file = readImportFile(request, input.workspace, input.preserved)
    const commit = await resolveImportCommit(request, pin, input.env, input.preserved)
    const mapped = mapRawGraph(file.raw, {
      repos: input.workspace.config.repositories.map((repository) => repository.name),
      extractor: `${input.adapter.extractor}-import`,
      importRepo: request.repository,
    })
    if (mapped.dropped.length > 0) {
      const first = mapped.dropped[0]
      const edge =
        first === undefined
          ? 'an edge'
          : `${first.source} -> ${first.target}${first.relation === null ? '' : ` (${first.relation})`}`
      const missing = first === undefined ? [] : first.missing
      throw new AtlasError({
        code: ATLAS_CODES.importDangling,
        message: `The imported edge ${edge} points at a missing node`,
        why:
          `${missing.join(', ')} is not a node of ${file.path}` +
          (mapped.droppedEdges > 1 ? ` (and ${mapped.droppedEdges - 1} more dangling edges)` : ''),
        fix: 'Rebuild the import graph, or point --import at a complete graph.json',
        preserved: input.preserved,
      })
    }
    const nodeMerge = mergeImported(nodes, mapped.nodes)
    assertUniqueBaseIds(nodeMerge.duplicateBaseIds, 'node', input.preserved)
    nodes = nodeMerge.records
    const edgeMerge = mergeImported(edges, mapped.edges)
    assertUniqueBaseIds(edgeMerge.duplicateBaseIds, 'edge', input.preserved)
    edges = edgeMerge.records
    for (const id of nodeMerge.importedIds) importedNodeIds.add(id)
    for (const id of edgeMerge.importedIds) importedEdgeIds.add(id)
    const keptNodes = mapped.nodes.filter((node) => nodeMerge.importedIds.has(node.id))
    const keptEdges = mapped.edges.filter((edge) => edgeMerge.importedIds.has(edge.id))
    const relativePath = relativeToWorkspace(input.workspace.root, file.path)
    summaries.push({
      repository: request.repository,
      path: relativePath,
      sha256: file.sha256,
      commit,
      nodes: keptNodes.length,
      edges: keptEdges.length,
      proposedNodes: keptNodes.filter((node) => node.provenance === 'proposed').length,
      proposedEdges: keptEdges.filter((edge) => edge.provenance === 'proposed').length,
      hyperedges: file.raw.hyperedges.length,
      hyperedgeIds: file.raw.hyperedges.slice(0, 3).map((hyperedge) => hyperedge.id),
      skippedNodes: mapped.skippedNodes,
      skippedEdges: mapped.skippedEdges,
      skippedIds: mapped.skippedIds,
      merge: { nodes: nodeMerge.counts, edges: edgeMerge.counts },
      displacedIds: [...nodeMerge.displacedIds, ...edgeMerge.displacedIds].slice(0, 5),
      replacedIds: [...nodeMerge.replacedIds, ...edgeMerge.replacedIds].slice(0, 5),
    })
    metadata.push({
      repository: request.repository,
      path: relativePath,
      sha256: file.sha256,
      commit,
    })
  }
  return { nodes, edges, importedNodeIds, importedEdgeIds, summaries, metadata }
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
    const report = (phase: string, done: number): void => {
      options.onProgress?.({ phase, done, total: BUILD_PROGRESS_TOTAL })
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
    for (const extractor of options.extractors ?? REGISTERED_EXTRACTORS) {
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

    // The import adds to the code-only extraction; a parsed fact that both
    // sides produce stays one code-only record.
    const importOutcome = await applyImports({
      requests: importRequests,
      pins,
      workspace,
      adapter,
      env: options.env,
      preserved,
      baseNodes: [...mapped.nodes, ...extractorNodes],
      baseEdges: [...mapped.edges, ...keptEdges],
    })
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
      report('Loading the graph', BUILD_PROGRESS_TOTAL - 1)
      // Substrate, extractor and import output load together, through the
      // same contract and endpoint integrity checks.
      store.writeGraph(build.id, mergedNodes, mergedEdges, {
        importedNodeIds,
        importedEdgeIds,
      })
      store.setCurrentBuild(build.id)
      report('Loading the graph', BUILD_PROGRESS_TOTAL)
    } catch (error) {
      store.deleteBuild(build.id)
      if (importRequests.length > 0 && error instanceof DanglingEdgesError) {
        const first = error.dangling[0]
        throw new AtlasError({
          code: ATLAS_CODES.importDangling,
          message:
            first === undefined
              ? 'An imported edge points at a missing node'
              : `The imported edge ${first.edgeId} points at a missing node`,
          why: first === undefined ? error.message : `Missing: ${first.missing.join(', ')}`,
          fix: 'Rebuild the import graph, or point --import at a complete graph.json',
          preserved,
        })
      }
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
