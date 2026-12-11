import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { DanglingEdgesError } from '../core/graph/errors.ts'
import {
  type RepositoryConfig,
  relativeToWorkspace,
  repositoryPath,
  type Workspace,
} from '../core/workspace/config.ts'
import type { BuildImport, Edge, Node } from '../shared/contracts.ts'
import type { Provenance } from '../shared/vocab.ts'
import { GitError, resolveCommit } from './git.ts'
import type { SubstrateAdapter } from './substrate/adapter.ts'
import { type MappedGraph, mapRawGraph, parseRawGraph, type RawGraph } from './substrate/map.ts'

/** One graph file to import beside the pinned extraction of a repository. */
export interface ImportRequest {
  /** The configured repository the graph belongs to. */
  repository: string
  /** The graph file, resolved against the workspace root when relative. */
  path: string
  /** The commit the import was made at; it must exist in the repository. */
  commit: string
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

/** One import as the build reports it. */
export interface ImportRunSummary {
  repository: string
  /** The graph file as the build record names it. */
  path: string
  sha256: string
  /** The commit the import was made at, resolved to a full id. */
  commit: string
  /** The commit of the repository pin this import was added to. */
  addedToCommit: string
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

export interface MergeResult<T> {
  records: T[]
  /** Ids of the records that came only from the import. */
  importedIds: Set<string>
  counts: ImportMergeCounts
  /** The first few ids behind counts.displaced, for the warning. */
  displacedIds: string[]
  /** The first few ids behind counts.replaced, for the warning. */
  replacedIds: string[]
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

/** The commit a repository was pinned at, by repository name. */
export interface PinnedRepository {
  name: string
  commit: string
}

export interface ApplyImportsInput {
  requests: readonly ImportRequest[]
  workspace: Workspace
  adapter: SubstrateAdapter
  /** The build's pins: the commit each import is added to. */
  pins: readonly PinnedRepository[]
  env: NodeJS.ProcessEnv | undefined
  preserved: string
  baseNodes: readonly Node[]
  baseEdges: readonly Edge[]
}

/** How many ids a warning names. */
const MAX_REPORTED_MERGE_IDS = 5

interface MergeEntry<T> {
  record: T
  imported: boolean
}

/** Fold the build's own records into one entry per id, parsed facts first. */
function mergeBase<T extends { id: string; provenance: Provenance }>(
  base: readonly T[],
  byId: Map<string, MergeEntry<T>>,
): void {
  for (const record of base) {
    const existing = byId.get(record.id)
    if (existing === undefined) {
      byId.set(record.id, { record, imported: false })
    } else if (existing.record.provenance !== 'parsed' && record.provenance === 'parsed') {
      existing.record = record
    }
  }
}

/** Fold one import record in, counting whether it was kept, replaced or displaced. */
function mergeIncoming<T extends { id: string; provenance: Provenance }>(
  record: T,
  byId: Map<string, MergeEntry<T>>,
  counts: ImportMergeCounts,
  displacedIds: string[],
  replacedIds: string[],
): void {
  const existing = byId.get(record.id)
  if (existing === undefined) {
    byId.set(record.id, { record, imported: true })
    counts.kept += 1
    return
  }
  counts.merged += 1
  if (existing.record.provenance !== 'parsed' && record.provenance === 'parsed') {
    // The id already existed in the base, so its row stays code-only.
    existing.record = record
    counts.replaced += 1
    if (replacedIds.length < MAX_REPORTED_MERGE_IDS) replacedIds.push(record.id)
  } else {
    counts.displaced += 1
    if (displacedIds.length < MAX_REPORTED_MERGE_IDS) displacedIds.push(record.id)
  }
}

/**
 * Merge imported records into the build's own, one record per id. A parsed
 * fact wins over a proposal whichever side it is on; otherwise the record
 * already present wins, so a model-produced import never overwrites anything
 * and a shared id stays code-only. A row counts as imported only when no base
 * record had its id. Every import record set aside is counted, and so is every
 * base record displaced.
 */
export function mergeImported<T extends { id: string; provenance: Provenance }>(
  base: readonly T[],
  incoming: readonly T[],
): MergeResult<T> {
  const byId = new Map<string, MergeEntry<T>>()
  mergeBase(base, byId)
  const counts: ImportMergeCounts = { kept: 0, merged: 0, replaced: 0, displaced: 0 }
  const displacedIds: string[] = []
  const replacedIds: string[] = []
  for (const record of incoming) {
    mergeIncoming(record, byId, counts, displacedIds, replacedIds)
  }
  const records: T[] = []
  const importedIds = new Set<string>()
  for (const [id, entry] of byId) {
    records.push(entry.record)
    if (entry.imported) importedIds.add(id)
  }
  return { records, importedIds, counts, displacedIds, replacedIds }
}

interface ImportFile {
  path: string
  sha256: string
  raw: RawGraph
}

/** Read one import file: its bytes, digest and parsed raw graph. */
function readImportFile(
  request: ImportRequest,
  workspace: Workspace,
  preserved: string,
): ImportFile {
  const path = resolve(workspace.root, request.path)
  let content: Buffer
  try {
    content = readFileSync(path)
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.importInvalid,
      message: `The import graph for ${request.repository} cannot be read`,
      why: `${path}: ${error instanceof Error ? error.message : String(error)}`,
      fix: 'Check the --import path, then run atlas build again',
      preserved,
    })
  }
  const sha256 = createHash('sha256').update(content).digest('hex')
  let json: unknown
  try {
    // A leading byte order mark is not JSON, and editors on Windows add it.
    json = JSON.parse(content.toString('utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.importInvalid,
      message: `The import graph for ${request.repository} is not valid JSON`,
      why: `${path}: ${error instanceof Error ? error.message : String(error)}`,
      fix: 'Point --import at the graph.json the substrate tool wrote',
      preserved,
    })
  }
  try {
    return { path, sha256, raw: parseRawGraph(json, path) }
  } catch (error) {
    if (!(error instanceof AtlasError)) throw error
    throw new AtlasError({
      code: ATLAS_CODES.importInvalid,
      message: `The import graph for ${request.repository} is not readable`,
      why: `${path}: ${error.why ?? error.message}`,
      fix: 'Point --import at the graph.json the substrate tool wrote',
      preserved,
    })
  }
}

/** Resolve the commit an import was made at in its repository, read-only. */
async function resolveImportCommit(
  request: ImportRequest,
  repositoryPathValue: string,
  env: NodeJS.ProcessEnv | undefined,
  preserved: string,
): Promise<string> {
  try {
    return await resolveCommit(repositoryPathValue, request.commit, { env })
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

/** Map the import file with the repository forced, refusing a dangling edge. */
function mapImport(
  input: ApplyImportsInput,
  request: ImportRequest,
  file: ImportFile,
): MappedGraph {
  const mapped = mapRawGraph(file.raw, {
    repos: input.workspace.config.repositories.map((repository) => repository.name),
    extractor: `${input.adapter.extractor}-import`,
    importRepo: request.repository,
  })
  if (mapped.foreignTags.length > 0) {
    const tags = [...new Set(mapped.foreignTags.map((entry) => entry.tag))]
    const ids = mapped.foreignTags.map((entry) => entry.id)
    throw new AtlasError({
      code: ATLAS_CODES.importInvalid,
      message: `The import for ${request.repository} holds nodes tagged ${tags.join(', ')}`,
      why:
        `${file.path} tags ${ids.slice(0, 3).join(', ')}${ids.length > 3 ? ` and ${ids.length - 3} more` : ''} ` +
        `as ${tags.join(', ')}, but --import names ${request.repository}`,
      fix: 'Import each repository graph under its own name, or drop the tags from the file',
      preserved: input.preserved,
    })
  }
  if (mapped.dropped.length === 0) return mapped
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

/**
 * The import's coded error for a dangling edge the import wrote, or null when
 * the error is not a dangling edge or every dangling edge came from the base
 * graph. The import step already checks its own edges, so this is the store's
 * second line of defence.
 */
export function importDanglingError(
  error: unknown,
  importedEdgeIds: ReadonlySet<string>,
  preserved: string,
): AtlasError | null {
  if (!(error instanceof DanglingEdgesError)) return null
  const first = error.dangling.find((edge) => importedEdgeIds.has(edge.edgeId))
  if (first === undefined) return null
  return new AtlasError({
    code: ATLAS_CODES.importDangling,
    message: `The imported edge ${first.edgeId} points at a missing node`,
    why: `Missing: ${first.missing.join(', ')}`,
    fix: 'Rebuild the import graph, or point --import at a complete graph.json',
    preserved,
  })
}

/** The reportable summary of one import after its merge. */
function summarize(
  request: ImportRequest,
  workspace: Workspace,
  file: ImportFile,
  commit: string,
  addedToCommit: string,
  mapped: MappedGraph,
  nodeMerge: MergeResult<Node>,
  edgeMerge: MergeResult<Edge>,
): ImportRunSummary {
  const relativePath = relativeToWorkspace(workspace.root, file.path)
  return {
    repository: request.repository,
    path: relativePath,
    sha256: file.sha256,
    commit,
    addedToCommit,
    nodes: nodeMerge.importedIds.size,
    edges: edgeMerge.importedIds.size,
    proposedNodes: mapped.nodes.filter(
      (node) => nodeMerge.importedIds.has(node.id) && node.provenance === 'proposed',
    ).length,
    proposedEdges: mapped.edges.filter(
      (edge) => edgeMerge.importedIds.has(edge.id) && edge.provenance === 'proposed',
    ).length,
    hyperedges: file.raw.hyperedges.length,
    hyperedgeIds: file.raw.hyperedges.slice(0, 3).map((hyperedge) => hyperedge.id),
    skippedNodes: mapped.skippedNodes,
    skippedEdges: mapped.skippedEdges,
    skippedIds: mapped.skippedIds,
    merge: { nodes: nodeMerge.counts, edges: edgeMerge.counts },
    displacedIds: [...nodeMerge.displacedIds, ...edgeMerge.displacedIds].slice(0, 5),
    replacedIds: [...nodeMerge.replacedIds, ...edgeMerge.replacedIds].slice(0, 5),
  }
}

/** One import applied to the records so far. */
interface AppliedImport {
  nodes: Node[]
  edges: Edge[]
  importedNodeIds: Set<string>
  importedEdgeIds: Set<string>
  summary: ImportRunSummary
  metadata: BuildImport
}

/** Whether an artifact's commit and a resolved commit name the same revision. */
function sameCommit(declared: string, resolved: string): boolean {
  const a = declared.toLowerCase()
  const b = resolved.toLowerCase()
  return a.startsWith(b) || b.startsWith(a)
}

/**
 * Refuse an import whose artifact names a commit other than the one the flag
 * resolved: trusting the flag alone would record a provenance the file denies.
 */
function checkImportCommit(
  request: ImportRequest,
  file: ImportFile,
  commit: string,
  preserved: string,
): void {
  const declared = file.raw.builtAtCommit
  if (declared === null || sameCommit(declared, commit)) return
  throw new AtlasError({
    code: ATLAS_CODES.importCommitMismatch,
    message: `The import graph for ${request.repository} was built at another commit`,
    why: `${file.path} names ${declared}, but --import-commit resolved ${request.commit} to ${commit}`,
    fix: `Pass --import-commit ${request.repository}=${declared}, or rebuild the graph at the commit you name`,
    preserved,
  })
}

/** The configured repository and its pin that an import names, or a coded error. */
function importTarget(
  input: ApplyImportsInput,
  request: ImportRequest,
): { repository: RepositoryConfig; commit: string } {
  const repository = input.workspace.config.repositories.find(
    (entry) => entry.name === request.repository,
  )
  const pin = input.pins.find((entry) => entry.name === request.repository)
  if (repository === undefined || pin === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.configInvalid,
      message: `The import names ${request.repository}, which is not one of this workspace's repositories`,
      why: `Configured repositories: ${input.workspace.config.repositories.map((entry) => entry.name).join(', ')}`,
      fix: 'Run atlas init with both repositories, or fix the --import flag',
      preserved: input.preserved,
    })
  }
  return { repository, commit: pin.commit }
}

/** Read, map and merge one import into the records so far. */
async function applyOneImport(
  input: ApplyImportsInput,
  request: ImportRequest,
  nodes: Node[],
  edges: Edge[],
): Promise<AppliedImport> {
  const target = importTarget(input, request)
  const file = readImportFile(request, input.workspace, input.preserved)
  const commit = await resolveImportCommit(
    request,
    repositoryPath(input.workspace, target.repository),
    input.env,
    input.preserved,
  )
  checkImportCommit(request, file, commit, input.preserved)
  const mapped = mapImport(input, request, file)
  const nodeMerge = mergeImported(nodes, mapped.nodes)
  const edgeMerge = mergeImported(edges, mapped.edges)
  return {
    nodes: nodeMerge.records,
    edges: edgeMerge.records,
    importedNodeIds: nodeMerge.importedIds,
    importedEdgeIds: edgeMerge.importedIds,
    summary: summarize(
      request,
      input.workspace,
      file,
      commit,
      target.commit,
      mapped,
      nodeMerge,
      edgeMerge,
    ),
    metadata: {
      repository: request.repository,
      path: relativeToWorkspace(input.workspace.root, file.path),
      sha256: file.sha256,
      commit,
    },
  }
}

/** Apply every requested import, one after another, to the build's records. */
export async function applyImports(input: ApplyImportsInput): Promise<ImportOutcome> {
  let nodes: Node[] = [...input.baseNodes]
  let edges: Edge[] = [...input.baseEdges]
  const importedNodeIds = new Set<string>()
  const importedEdgeIds = new Set<string>()
  const summaries: ImportRunSummary[] = []
  const metadata: BuildImport[] = []
  for (const request of input.requests) {
    const applied = await applyOneImport(input, request, nodes, edges)
    nodes = applied.nodes
    edges = applied.edges
    for (const id of applied.importedNodeIds) importedNodeIds.add(id)
    for (const id of applied.importedEdgeIds) importedEdgeIds.add(id)
    summaries.push(applied.summary)
    metadata.push(applied.metadata)
  }
  return { nodes, edges, importedNodeIds, importedEdgeIds, summaries, metadata }
}
