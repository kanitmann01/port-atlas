import { readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { GraphStore } from '../core/graph/store.ts'
import { buildJobSheet } from '../core/queue/job-sheet.ts'
import {
  type AutoLinkCandidate,
  deriveAutoLinkCandidates,
  normalizedPortPath,
  tiersPresentForRepos,
} from '../core/registry/linking.ts'
import type { JobSheet, Node, PortItem } from '../shared/contracts.ts'
import { nodeRepoSchema } from '../shared/contracts.ts'
import { parseNodeId } from '../shared/ids.ts'
import { canonicalJson, type Json } from '../shared/json.ts'
import { moduleArea } from '../shared/module-area.ts'
import type { ProofTier } from '../shared/vocab.ts'
import type { CriteriaDraftScope } from './criteria-draft.ts'
import { sliceKey } from './rules.ts'

export { moduleArea } from '../shared/module-area.ts'

/** At most this many distinct files per slice; the rest are left out of its excerpts. */
export const MAX_FILES_PER_SLICE = 40
/** At most this many characters in one window of a file; a big file is sent as several windows. */
export const MAX_CHARS_PER_FILE = 4000
/** At most this many characters of excerpts in one slice. */
export const MAX_SLICE_CHARS = 30_000
/**
 * At most this many real node ids in one slice's node index (ticket #143).
 * File nodes come first, so a typical slice keeps its files and its first
 * symbols even when the cap cuts the tail; the omitted count says so.
 */
export const MAX_NODE_INDEX_ENTRIES = 200

/**
 * The recorded reason a mapping slice carries no target nodes for its
 * item (ticket #177): the current build has no persisted link and no
 * derived candidate naming a target file for the item, so there is no
 * real target node id for the runner to copy. The bundle names it, the
 * instruction forbids matched, mismatched or excepted claims against it,
 * and the mapping builder records such claims extraction-unavailable with
 * this reason (decision D35) instead of recording a silent empty as
 * missing or an approved match.
 */
export const TARGET_EVIDENCE_UNAVAILABLE_REASON =
  'no target nodes for this item in the current build'

export interface SliceFile {
  /** Relative to the export root: no repository or workspace path ever appears. */
  path: string
  /** One window of the file: a big file appears once per window, in window order. */
  text: string
}

/**
 * What a slice's excerpts kept and left out, for the dry run and the run report.
 * The cut counters keep the two bounds apart: `charsIncluded + charsCut` is the
 * slice's attainable capacity (the windowed characters of every candidate,
 * which an unlimited slice bound could send), while `charsWindowCut` is outside
 * it because those characters are in no window. Sequential windows tile a whole
 * file, so window cut is 0 today; the counter stays so the report shape and the
 * collapse merge keep measuring it exactly.
 *
 * The node index (ticket #143) is deliberately outside this excerpt
 * accounting: the report measures excerpt characters against
 * MAX_SLICE_CHARS, and the invariant above stays exact only while it does.
 * The index is a separate bounded section (MAX_NODE_INDEX_ENTRIES ids); its
 * characters count in sliceChars, which feeds the preflight token estimate,
 * so bundle-size reporting stays honest without bending the excerpt bound.
 */
export interface SliceReport {
  /** Files whose whole windowed excerpt fit in the slice. */
  filesIncluded: number
  /** Files the slice bound cut into or left out entirely. */
  filesCut: number
  charsIncluded: number
  /** Characters the slice bound left out: windowed characters of candidates not sent. */
  charsCut: number
  /** Characters in no window of their file: no slice bound could include them. */
  charsWindowCut: number
  /** Paths or node ids a slice wanted but the graph or the export does not have. */
  missingPaths: string[]
  /** Files whose citation is past their last line; the excerpt is clamped and said so. */
  pastEndCitations: string[]
  /** True when the slice bound (characters or file count) left something out. */
  truncated: boolean
  /**
   * Target node ids whose files the slice bound cut (ticket #148 review):
   * present on mapping slices, in slice target order (persisted first,
   * then unambiguous candidates, then ambiguous), so a cut auto-linked
   * target is visible in the report instead of silently absent.
   */
  cutTargetIds?: string[]
}

/**
 * The real graph node ids for one side of a slice (ticket #143): File nodes
 * for each included file first, then Symbol and Module nodes contained in
 * those files by file and line. `omitted` counts the ids the entry cap cut,
 * so a truncated index says so in the bundle instead of silently ending.
 */
export interface SliceNodeIndex {
  ids: string[]
  omitted: number
}

export interface PlannedSlice {
  key: string
  title: string
  /** The graph nodes this slice covers. */
  nodeIds: string[]
  /**
   * Bounded export excerpts in budget order: the cited file first, then contains
   * targets. A file larger than one window appears as several entries with the
   * same path, one per window sent.
   */
  files: SliceFile[]
  /**
   * The target side of a mapping slice (ticket #18): excerpts from the pinned
   * target export for the item's linked nodes. Absent on ontology and mining
   * slices, whose bundles carry the source side only.
   */
  targetFiles?: SliceFile[]
  /** Mapping slice source repository token, set by the mapping planner. */
  sourceRepository?: string
  /** Mapping slice target repository token, set by the mapping planner. */
  targetRepository?: string
  /** Full-file line counts for the source excerpts (grounding bounds). */
  sourceFileLineCounts?: Readonly<Record<string, number>>
  /** Full-file line counts for the target excerpts (grounding bounds). */
  targetFileLineCounts?: Readonly<Record<string, number>>
  /**
   * Real node ids present in this slice's source files, from the current
   * graph build (ticket #143). Mining and mapping slices carry it so the
   * runner copies ids verbatim instead of inventing file-path guesses;
   * ontology and advisor slices leave it absent.
   */
  nodeIndex?: SliceNodeIndex
  /** The target side's node index on a mapping slice; absent elsewhere. */
  targetNodeIndex?: SliceNodeIndex
  /**
   * Why this mapping slice carries no target evidence at all (ticket
   * #177), set only when its target node index is present and empty:
   * no persisted link and no derived candidate (counterpart, `ports_to`,
   * Tier 2 pairing or path pairing) named a target node for the item in
   * the current build. Absent when any real target node reached the
   * slice, and on non-mapping slices.
   */
  targetEvidenceUnavailable?: string
  /**
   * Deterministic auto-link candidates this mapping slice used beyond the
   * item's persisted links (ticket #148): counterpart props and outgoing
   * `ports_to` edges from the item's source nodes, each flagged ambiguous
   * when the facts do not single out the pair. Present on mapping slices
   * (empty when every derived target is already persisted), absent on
   * ontology and mining slices. Unconfirmed candidates: planning persists
   * nothing, and links are navigation and provenance only, never Done
   * derivation.
   */
  autoLinkedCandidates?: AutoLinkCandidate[]
  /**
   * Proof tiers the extraction produced nodes of, per side (ticket #148):
   * a tier absent from a side's list was never extracted there (for
   * example Tier 0 and Tier 1 on a library repository), so a mapping
   * proposal records it extraction-unavailable rather than matched,
   * missing or excepted (decision D35). The target list comes from the
   * configured target repository (ticket #148 review), so it is known
   * even before any target is linked; it is absent only on hand-built
   * slices that do not carry the field.
   */
  tierAvailability?: { source: ProofTier[]; target?: ProofTier[] }
  /**
   * The item scope a criteria-draft slice carries (ticket #203): its item id,
   * module areas, job sheet (the stored sheet when queued, otherwise a stable
   * preview) and tier pointers. Absent on the other tasks' slices.
   */
  criteriaDraft?: CriteriaDraftScope
  report: SliceReport
  /** Keys of slices served from this one: their bundles were identical. */
  aliases: string[]
}

export interface PlanSlicesInput {
  store: GraphStore
  /** The task the slices are for: their keys carry it, so caches never mix. */
  task: 'ontology' | 'mining' | 'mapping'
  /** The source repository's name as the workspace config and the graph tag it. */
  sourceRepository: string
  /** The pinned export of the source repository for the current build. */
  sourceExportDir: string
}

/** A file a slice wants, with the line the graph cites for it when it cites one. */
interface SlicePath {
  path: string
  line?: number
}

function emptyReport(): SliceReport {
  return {
    filesIncluded: 0,
    filesCut: 0,
    charsIncluded: 0,
    charsCut: 0,
    charsWindowCut: 0,
    missingPaths: [],
    pastEndCitations: [],
    truncated: false,
  }
}

/**
 * File path to the node the substrate made for it. A path can be a File node
 * or, when the tool only saw a module, a Module node; File wins when both exist
 * so the choice is deterministic. Other kinds (Symbols carry a file too) are
 * not what a `contains` edge names, so they do not make a path resolvable.
 */
function pathIndex(nodes: readonly Node[]): Map<string, Node> {
  const index = new Map<string, Node>()
  for (const node of nodes) {
    if (node.file === undefined) continue
    if (node.kind !== 'File' && node.kind !== 'Module') continue
    const current = index.get(node.file)
    if (current === undefined || (current.kind !== 'File' && node.kind === 'File')) {
      index.set(node.file, node)
    }
  }
  return index
}

/** Add a path once, keeping the smallest cited line when several nodes cite it. */
function addPath(paths: SlicePath[], path: string, line?: number): void {
  const existing = paths.find((entry) => entry.path === path)
  if (existing === undefined) {
    paths.push({ path, ...(line === undefined ? {} : { line }) })
  } else if (line !== undefined && (existing.line === undefined || line < existing.line)) {
    existing.line = line
  }
}

/**
 * The files a Screen covers: its own cited file first, then every `contains`
 * target resolved by path against the index, in target-id order. A target that
 * names no path, or a path the graph does not have, is reported, never dropped
 * silently.
 */
function screenPaths(
  store: GraphStore,
  screen: Node,
  index: ReadonlyMap<string, Node>,
): { paths: SlicePath[]; missing: string[] } {
  const paths: SlicePath[] = []
  if (screen.file !== undefined) addPath(paths, screen.file, screen.line)
  const missing: string[] = []
  const targets = store
    .getEdgesOf(screen.id, 'out')
    .filter((edge) => edge.relation === 'contains')
    .map((edge) => edge.target)
    .sort()
  const nodes = new Map(store.getNodes(targets).map((node) => [node.id, node]))
  for (const target of targets) {
    const node = nodes.get(target)
    const path = node?.file
    if (path === undefined) {
      missing.push(target)
    } else if (!index.has(path)) {
      missing.push(path)
    } else {
      addPath(paths, path, node?.line)
    }
  }
  return { paths, missing }
}

/**
 * The node index for one side of a slice (ticket #143): the real node ids of
 * the current build whose file is one of the slice's included files, from
 * the given repositories. File nodes come first (by file, then id), then
 * Symbol and Module nodes by file, line and id, so the cap keeps every file
 * and the earliest symbols of a typical slice. Ids are copied from the graph
 * verbatim: a file the graph has no node for contributes nothing, never a
 * guessed id.
 */
export function buildNodeIndex(
  nodes: readonly Node[],
  files: readonly SliceFile[],
  repos: ReadonlySet<string>,
): SliceNodeIndex {
  const included = new Set(files.map((file) => file.path))
  const pool = nodes.filter(
    (node) => node.file !== undefined && included.has(node.file) && repos.has(node.repo),
  )
  const byFileThenId = (a: Node, b: Node): number =>
    (a.file ?? '').localeCompare(b.file ?? '') || a.id.localeCompare(b.id)
  const fileNodes = pool.filter((node) => node.kind === 'File').sort(byFileThenId)
  const contained = pool
    .filter((node) => node.kind === 'Symbol' || node.kind === 'Module')
    .sort(
      (a, b) =>
        (a.file ?? '').localeCompare(b.file ?? '') ||
        (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER) ||
        a.id.localeCompare(b.id),
    )
  const ordered = [...new Set([...fileNodes, ...contained].map((node) => node.id))]
  return {
    ids: ordered.slice(0, MAX_NODE_INDEX_ENTRIES),
    omitted: Math.max(0, ordered.length - MAX_NODE_INDEX_ENTRIES),
  }
}

/** Characters one node index adds to a bundle: its ids as one text block. */
function nodeIndexChars(index: SliceNodeIndex | undefined): number {
  return index === undefined ? 0 : index.ids.join('\n').length
}

export interface PlanMappingSlicesInput {
  store: GraphStore
  /** The source repository's name as the workspace config and the graph tag it. */
  sourceRepository: string
  /**
   * The configured target repository's name (ticket #148 review): target
   * tier availability is computed for this repo even when an item has no
   * links or candidates yet, instead of staying unknown.
   */
  targetRepository: string
  /** The pinned exports of both repositories for the current build. */
  sourceExportDir: string
  targetExportDir: string
  /** The port items to map: one slice per item, in item id order. */
  items: readonly PortItem[]
}

/** The slice paths one set of node ids cites, in id order, with the missing named. */
function pathsOfNodes(
  store: GraphStore,
  nodeIds: readonly string[],
): { paths: SlicePath[]; missing: string[] } {
  const paths: SlicePath[] = []
  const missing: string[] = []
  const nodes = new Map(store.getNodes([...nodeIds]).map((node) => [node.id, node]))
  for (const id of [...nodeIds].sort()) {
    const node = nodes.get(id)
    if (node?.file === undefined) missing.push(id)
    else addPath(paths, node.file, node.line)
  }
  return { paths, missing }
}

/**
 * The slice paths one ordered set of node ids cites, in the given order
 * (ticket #148 review: persisted targets first, then unambiguous, then
 * ambiguous candidates), read from the hoisted node map, with the missing
 * named. Duplicate ids keep their first position.
 */
function pathsOfNodesInOrder(
  nodesById: ReadonlyMap<string, Node>,
  nodeIds: readonly string[],
): { paths: SlicePath[]; missing: string[] } {
  const paths: SlicePath[] = []
  const missing: string[] = []
  for (const id of [...new Set(nodeIds)]) {
    const node = nodesById.get(id)
    if (node?.file === undefined) missing.push(id)
    else addPath(paths, node.file, node.line)
  }
  return { paths, missing }
}

/** Target file extensions that are hand-written source (ticket #181). */
const SOURCE_TWIN_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts'])
/** Target file extensions that are compiled output of a same-stem source twin. */
const COMPILED_TWIN_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs'])

function fileExtension(file: string): string {
  const base = file.replace(/\\/g, '/').split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot).toLowerCase() : ''
}

/**
 * Target ids a mapping slice shows the runner (ticket #181): a derived
 * candidate naming a compiled twin (`.js` beside its `.ts` source, same
 * normalized stem) is left out when a source twin is among the slice
 * targets, because a claim against compiled output proves no source
 * position and the twin pair is ambiguous either way. Exclusion is
 * planning-only: the candidate stays recorded on the slice as ambiguous
 * for transparency, persisted links are never removed here (planning
 * persists nothing and second-guesses no recorded link), and a compiled
 * target with no source twin (a JS-only target) stays visible and maps.
 */
function visibleTargetIds(
  orderedTargetIds: readonly string[],
  persistedIds: ReadonlySet<string>,
  nodesById: ReadonlyMap<string, Node>,
): string[] {
  const sourceStems = new Set<string>()
  for (const id of orderedTargetIds) {
    const file = nodesById.get(id)?.file
    if (file !== undefined && SOURCE_TWIN_EXTENSIONS.has(fileExtension(file))) {
      sourceStems.add(normalizedPortPath(file))
    }
  }
  if (sourceStems.size === 0) return [...orderedTargetIds]
  return orderedTargetIds.filter((id) => {
    if (persistedIds.has(id)) return true
    const file = nodesById.get(id)?.file
    return !(
      file !== undefined &&
      COMPILED_TWIN_EXTENSIONS.has(fileExtension(file)) &&
      sourceStems.has(normalizedPortPath(file))
    )
  })
}

/**
 * Plan the cross-mapping task's slices (ticket #18): one per port item. The
 * source side carries the item's old nodes from the pinned source export; the
 * target side carries its linked new nodes from the pinned target export.
 * Target future-goals documents are never read here: only files the graph
 * cites for the item's own nodes enter a slice. Both exports are read-only.
 *
 * Target ids are the union of the item's persisted links and its derived
 * auto-link candidates (ticket #148, see linking.ts for the semantics):
 * planning persists nothing at derivation-unaware seams (legacy and mined
 * items included), so an item with no links still gets its deterministic
 * counterparts into the slice, and the candidates it used are reported on
 * the slice as unconfirmed. Target order is persisted links first, then
 * unambiguous candidates, then ambiguous ones, so the excerpt bound cuts
 * ambiguous targets before any other, and cut targets are named in the
 * report (ticket #148 review). A derived compiled twin whose same-stem
 * source twin is also a slice target is not shown to the runner at all
 * (ticket #181, see visibleTargetIds): it stays on the slice's recorded
 * candidates as ambiguous, but its file and nodes never enter the target
 * excerpts or index a claim could cite.
 *
 * Cost, stated plainly: one whole-build node read (already made for the
 * node indexes), hoisted node-map and per-repository tier-presence maps
 * built once before the item loop and reused for every item, plus one
 * indexed outgoing-edge probe (the store's edges_by_source index) per
 * distinct source node and per distinct File node of a cited source
 * file. No whole-graph edge scan is added, and no per-item full-build
 * node scan remains.
 */
export function planMappingSlices(input: PlanMappingSlicesInput): PlannedSlice[] {
  const repo = nodeRepoSchema.parse(input.sourceRepository)
  const targetRepo = nodeRepoSchema.parse(input.targetRepository)
  // One read of the current build feeds every slice's node index (ticket #143),
  // the same store access planOntologySlices uses for its source nodes.
  const allNodes = input.store.listNodes().nodes
  // Hoisted once per run (ticket #148 review): the id-to-node map, the
  // File node per (repo, file), and tier presence per repository are
  // built here and reused by every item, never rescanned per item.
  const nodesById = new Map<string, Node>()
  const fileNodeByRepoPath = new Map<string, Node>()
  for (const node of allNodes) {
    if (!nodesById.has(node.id)) nodesById.set(node.id, node)
    if (node.kind === 'File' && node.file !== undefined) {
      const key = `${node.repo} ${node.file}`
      const existing = fileNodeByRepoPath.get(key)
      if (existing === undefined || node.id < existing.id) fileNodeByRepoPath.set(key, node)
    }
  }
  const tiersByRepo = new Map<string, ProofTier[]>()
  const tiersForRepo = (name: string): ProofTier[] => {
    const cached = tiersByRepo.get(name)
    if (cached !== undefined) return cached
    const present = tiersPresentForRepos(allNodes, new Set([name]))
    tiersByRepo.set(name, present)
    return present
  }
  const sourceTiers = tiersForRepo(repo)
  const targetTiers = tiersForRepo(targetRepo)
  return [...input.items]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((item) => {
      const persistedIds = item.links.map((link) => link.targetId)
      const probeIds = new Set(item.sourceNodeIds)
      for (const sourceId of probeIds) {
        const sourceNode = nodesById.get(sourceId)
        if (sourceNode?.file === undefined) continue
        const fileNode = fileNodeByRepoPath.get(`${sourceNode.repo} ${sourceNode.file}`)
        if (fileNode !== undefined) probeIds.add(fileNode.id)
      }
      const portsToEdges = [...probeIds].flatMap((sourceId) =>
        input.store.getEdgesOf(sourceId, 'out').filter((edge) => edge.relation === 'ports_to'),
      )
      const autoLinkedCandidates = deriveAutoLinkCandidates({
        sourceNodeIds: item.sourceNodeIds,
        nodes: allNodes,
        nodesById,
        edges: portsToEdges,
        persistedTargetIds: persistedIds,
      })
      const orderedTargetIds = [
        ...new Set([
          ...[...persistedIds].sort(),
          ...autoLinkedCandidates
            .filter((candidate) => !candidate.ambiguous)
            .map((candidate) => candidate.targetId),
          ...autoLinkedCandidates
            .filter((candidate) => candidate.ambiguous)
            .map((candidate) => candidate.targetId),
        ]),
      ]
      const shownTargetIds = visibleTargetIds(orderedTargetIds, new Set(persistedIds), nodesById)
      const sourceGathered = pathsOfNodes(input.store, item.sourceNodeIds)
      const targetGathered = pathsOfNodesInOrder(nodesById, shownTargetIds)
      const source = readExcerpts(input.sourceExportDir, sourceGathered.paths)
      const target = readExcerpts(input.targetExportDir, targetGathered.paths)
      const cutTargetIds = shownTargetIds.filter((id) => {
        const file = nodesById.get(id)?.file
        return file !== undefined && (target.cutChars.get(file)?.slice ?? 0) > 0
      })
      const report: SliceReport = {
        filesIncluded: source.report.filesIncluded + target.report.filesIncluded,
        filesCut: source.report.filesCut + target.report.filesCut,
        charsIncluded: source.report.charsIncluded + target.report.charsIncluded,
        charsCut: source.report.charsCut + target.report.charsCut,
        charsWindowCut: source.report.charsWindowCut + target.report.charsWindowCut,
        missingPaths: [
          ...new Set([
            ...source.report.missingPaths,
            ...sourceGathered.missing,
            ...target.report.missingPaths,
            ...targetGathered.missing,
          ]),
        ],
        pastEndCitations: [
          ...new Set([...source.report.pastEndCitations, ...target.report.pastEndCitations]),
        ],
        truncated: source.report.truncated || target.report.truncated,
        cutTargetIds,
      }
      const inferredTargetRepos = shownTargetIds.flatMap((id) => {
        const parsed = parseNodeId(id)
        return parsed === null || parsed.repo === 'item' ? [] : [parsed.repo]
      })
      const targetRepos = new Set([targetRepo, ...inferredTargetRepos])
      const sliceNodeIndex = buildNodeIndex(allNodes, source.files, new Set([repo]))
      const sliceTargetNodeIndex = buildNodeIndex(allNodes, target.files, targetRepos)
      return {
        key: sliceKey({ task: 'mapping', repo, kind: 'Item', name: item.id }),
        title: item.title,
        nodeIds: [...new Set([...item.sourceNodeIds, ...shownTargetIds])].sort(),
        files: source.files,
        targetFiles: target.files,
        sourceRepository: repo,
        targetRepository: targetRepo,
        sourceFileLineCounts: Object.fromEntries(source.lineCounts),
        targetFileLineCounts: Object.fromEntries(target.lineCounts),
        nodeIndex: sliceNodeIndex,
        targetNodeIndex: sliceTargetNodeIndex,
        ...(sliceTargetNodeIndex.ids.length === 0 && sliceTargetNodeIndex.omitted === 0
          ? { targetEvidenceUnavailable: TARGET_EVIDENCE_UNAVAILABLE_REASON }
          : {}),
        autoLinkedCandidates,
        tierAvailability: {
          source: sourceTiers,
          target: targetTiers,
        },
        report,
        aliases: [],
      } satisfies PlannedSlice
    })
}

export interface PlanCriteriaDraftSlicesInput {
  store: GraphStore
  /** The source repository's name as the workspace config and the graph tag it. */
  sourceRepository: string
  /** The configured target repository's name, for tier availability. */
  targetRepository: string
  /** The pinned source export for the current build. */
  sourceExportDir: string
  /** The port items to draft criteria for: one slice per item, in id order. */
  items: readonly PortItem[]
  /** Stored job sheets by item id, when the item is queued (optional). */
  jobSheets?: ReadonlyMap<string, JobSheet> | undefined
}

/**
 * A preview job sheet uses a fixed timestamp so repeating a criteria-draft run
 * over an item that is not queued yet keeps the same input digest and reuses
 * the cache instead of churning proposals on every clock tick.
 */
const CRITERIA_PREVIEW_JOB_SHEET_TIME = '1970-01-01T00:00:00.000Z'

/**
 * Plan the criteria-draft task's slices (ticket #203): one per port item,
 * scoped to the item's source files read as bounded excerpts from the pinned
 * read-only source export, with the item's job sheet and tier map context
 * carried on the slice. Node ids are copied from the current build's node
 * index so evidence can be grounded; missing nodes or files are reported, never
 * dropped silently. Planning reads only and persists nothing.
 */
export function planCriteriaDraftSlices(input: PlanCriteriaDraftSlicesInput): PlannedSlice[] {
  const repo = nodeRepoSchema.parse(input.sourceRepository)
  const targetRepo = nodeRepoSchema.parse(input.targetRepository)
  const allNodes = input.store.listNodes().nodes
  const sourceTiers = tiersPresentForRepos(allNodes, new Set([repo]))
  const targetTiers = tiersPresentForRepos(allNodes, new Set([targetRepo]))
  return [...input.items]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((item) => {
      const gathered = pathsOfNodes(input.store, item.sourceNodeIds)
      const read = readExcerpts(input.sourceExportDir, gathered.paths)
      const modules = [...new Set(gathered.paths.map((entry) => moduleArea(entry.path)))].sort()
      const report: SliceReport = {
        ...read.report,
        missingPaths: [...new Set([...read.report.missingPaths, ...gathered.missing])],
      }
      const nodeIndex = buildNodeIndex(allNodes, read.files, new Set([repo]))
      const jobSheet =
        input.jobSheets?.get(item.id) ??
        buildJobSheet(item, {
          revision: 1,
          generatedAt: CRITERIA_PREVIEW_JOB_SHEET_TIME,
        })
      const criteriaDraft: CriteriaDraftScope = {
        itemId: item.id,
        title: item.title,
        sourceRepository: repo,
        modules,
        jobSheet,
        tierPointers: (item.tierPointers ?? []).map((pointer) => ({ ...pointer })),
      }
      return {
        key: sliceKey({ task: 'criteria-draft', repo, kind: 'Item', name: item.id }),
        title: item.title,
        nodeIds: [...item.sourceNodeIds].sort(),
        files: read.files,
        nodeIndex,
        tierAvailability: { source: sourceTiers, target: targetTiers },
        criteriaDraft,
        report,
        aliases: [],
      } satisfies PlannedSlice
    })
}

export interface AdvisorItemScopeInput {
  store: GraphStore
  /** The pinned export of the source repository for the current build. */
  sourceExportDir: string
  /** The port item whose one source module the advisor may read. */
  item: PortItem
}

/**
 * What an item's source scope resolved to: the distinct module areas of the
 * files its source nodes cite, the bounded excerpts of those files, and the
 * report the preflight reads. An advisor pass reads one module only, so the
 * caller refuses a scope whose areas are not exactly one.
 */
export interface AdvisorItemScope {
  /** Distinct module areas of the item's cited files, sorted. */
  modules: string[]
  /** The one module area, or empty when no area resolved. */
  module: string
  nodeIds: string[]
  files: SliceFile[]
  report: SliceReport
}

/**
 * Resolve one item's source scope the way mapping slices resolve theirs: the
 * files its source nodes cite, read as bounded excerpts from the pinned
 * source export. Node ids the graph or the export does not have are reported
 * as missing, never dropped silently.
 */
export function advisorScopeForItem(input: AdvisorItemScopeInput): AdvisorItemScope {
  const gathered = pathsOfNodes(input.store, input.item.sourceNodeIds)
  const read = readExcerpts(input.sourceExportDir, gathered.paths)
  const modules = [...new Set(gathered.paths.map((entry) => moduleArea(entry.path)))].sort()
  const report: SliceReport = {
    ...read.report,
    missingPaths: [...new Set([...read.report.missingPaths, ...gathered.missing])],
  }
  return {
    modules,
    module: modules.length === 1 ? (modules[0] ?? '') : '',
    nodeIds: [...input.item.sourceNodeIds].sort(),
    files: read.files,
    report,
  }
}

/** How many lines a text has; a trailing newline does not start another line. */
function lineCountOf(text: string): number {
  if (text === '') return 0
  const parts = text.split('\n')
  return parts.length - (parts[parts.length - 1] === '' ? 1 : 0)
}

/** A character range of a file: one window sent for it. */
interface TextWindow {
  start: number
  end: number
}

/** Append sequential windows of at most `maxChars` covering `[start, end)`. */
function tileRange(windows: TextWindow[], start: number, end: number, maxChars: number): void {
  for (let at = start; at < end; at += maxChars) {
    windows.push({ start: at, end: Math.min(at + maxChars, end) })
  }
}

/**
 * The windows a file is sent in, in sending order. A file that fits one window
 * is a single window. A bigger file with a cited line sends its citation window
 * first (centred on the line, about half before and half after, clamped to the
 * file end when the citation is past the last line), then sequential windows
 * over the ranges before and after it, in file order. Without a citation the
 * windows are sequential from the file start. Windows never overlap, so no
 * character is sent twice and the windowed total is the file length.
 */
function windowsOf(
  text: string,
  line: number | undefined,
  maxChars: number,
): { windows: TextWindow[]; pastEnd: boolean } {
  const lineCount = lineCountOf(text)
  const pastEnd = line !== undefined && line > lineCount
  if (text.length === 0) return { windows: [{ start: 0, end: 0 }], pastEnd }
  if (text.length <= maxChars) return { windows: [{ start: 0, end: text.length }], pastEnd }
  if (line === undefined) {
    const windows: TextWindow[] = []
    tileRange(windows, 0, text.length, maxChars)
    return { windows, pastEnd }
  }
  const clamped = Math.max(1, Math.min(line, Math.max(1, lineCount)))
  const parts = text.split('\n')
  let lineStart = 0
  for (let index = 0; index < clamped - 1 && index < parts.length; index += 1) {
    lineStart += (parts[index]?.length ?? 0) + 1
  }
  const start = Math.max(0, Math.min(lineStart - Math.floor(maxChars / 2), text.length - maxChars))
  const windows: TextWindow[] = [{ start, end: start + maxChars }]
  tileRange(windows, 0, start, maxChars)
  tileRange(windows, start + maxChars, text.length, maxChars)
  return { windows, pastEnd }
}

/** One candidate file's characters left out, by path: over both bounds. */
interface CutChars {
  /** Windowed characters the slice bound left out. */
  slice: number
  /** Characters in no window of the file, which no slice bound could include. */
  window: number
}

/**
 * Write the cut counters a slice's candidate files imply into its report:
 * filesCut counts candidates the slice bound cut into or left out, charsCut the
 * excerpt characters it left out, and charsWindowCut the characters past the
 * per-file window. Recomputing from the merged map keeps a collapsed slice's
 * counters exact.
 */
function applyCutChars(report: SliceReport, cutChars: ReadonlyMap<string, CutChars>): void {
  let filesCut = 0
  let charsCut = 0
  let charsWindowCut = 0
  for (const entry of cutChars.values()) {
    if (entry.slice > 0) filesCut += 1
    charsCut += entry.slice
    charsWindowCut += entry.window
  }
  report.filesCut = filesCut
  report.charsCut = charsCut
  report.charsWindowCut = charsWindowCut
  report.truncated = filesCut > 0
}

/**
 * Read excerpts from the export in the given order, bounded, never escaping
 * it. Windows are sent in candidate order (citation window first within a
 * file), so the slice character bound can cut a file partway through its
 * windows: the crossing window is sent partially and every unsent windowed
 * character is counted slice cut. The file bound counts distinct files, not
 * windows. Every candidate file is measured even when the budget is spent, so
 * the report can say what was cut and why, and the per-file cut entries come
 * back for collapseIdentical to merge exactly.
 */
function readExcerpts(
  exportDir: string,
  paths: readonly SlicePath[],
): {
  files: SliceFile[]
  report: SliceReport
  cutChars: Map<string, CutChars>
  lineCounts: Map<string, number>
} {
  const root = resolve(exportDir)
  const files: SliceFile[] = []
  const report = emptyReport()
  const cutChars = new Map<string, CutChars>()
  const lineCounts = new Map<string, number>()
  let budget = MAX_SLICE_CHARS
  let filesStarted = 0
  for (const entry of paths) {
    const full = resolve(join(root, entry.path))
    const inside = relative(root, full)
    if (inside.startsWith('..') || isAbsolute(inside) || inside.split(sep).includes('..')) {
      report.missingPaths.push(entry.path)
      continue
    }
    let text: string
    try {
      text = readFileSync(full, 'utf8')
    } catch {
      report.missingPaths.push(entry.path)
      continue
    }
    const { windows, pastEnd } = windowsOf(text, entry.line, MAX_CHARS_PER_FILE)
    if (pastEnd) report.pastEndCitations.push(entry.path)
    const planned = windows.reduce((sum, window) => sum + (window.end - window.start), 0)
    const windowCut = text.length - planned
    let sentChars = 0
    const available = filesStarted < MAX_FILES_PER_SLICE && budget > 0
    lineCounts.set(entry.path.split(sep).join('/'), lineCountOf(text))
    if (available) {
      const path = entry.path.split(sep).join('/')
      let started = false
      for (const window of windows) {
        if (budget <= 0) break
        const length = window.end - window.start
        const sent = text.slice(window.start, window.start + Math.min(length, budget))
        if (!started) {
          started = true
          filesStarted += 1
        }
        budget -= sent.length
        sentChars += sent.length
        report.charsIncluded += sent.length
        files.push({ path, text: sent })
      }
      if (sentChars === planned) report.filesIncluded += 1
    }
    cutChars.set(entry.path, { slice: planned - sentChars, window: windowCut })
  }
  applyCutChars(report, cutChars)
  return { files, report, cutChars, lineCounts }
}

function screenName(node: Node): string {
  const local = node.id.slice(node.id.indexOf(':') + 1)
  return local.startsWith(`${node.kind}/`) ? local.slice(node.kind.length + 1) : local
}

/**
 * The root screen is the shell: its module reaches every sub-screen's files
 * and owns none of its own (measured at the pin: 101 paths reached, 0 unique),
 * so it gets no slice of its own.
 */
const ROOT_SCREEN = 'root'

/**
 * The text a slice's input digest covers: its excerpts and node indexes,
 * canonically, so a changed graph index never reuses a cached answer.
 */
export function sliceContent(slice: {
  files: readonly SliceFile[]
  targetFiles?: readonly SliceFile[]
  sourceRepository?: string
  targetRepository?: string
  sourceFileLineCounts?: Readonly<Record<string, number>>
  targetFileLineCounts?: Readonly<Record<string, number>>
  nodeIndex?: SliceNodeIndex
  targetNodeIndex?: SliceNodeIndex
  targetEvidenceUnavailable?: string
  autoLinkedCandidates?: readonly AutoLinkCandidate[]
  tierAvailability?: { source: ProofTier[]; target?: ProofTier[] }
  criteriaDraft?: CriteriaDraftScope
}): string {
  return canonicalJson({
    files: slice.files,
    ...(slice.targetFiles === undefined ? {} : { targetFiles: slice.targetFiles }),
    ...(slice.sourceRepository === undefined ? {} : { sourceRepository: slice.sourceRepository }),
    ...(slice.targetRepository === undefined ? {} : { targetRepository: slice.targetRepository }),
    ...(slice.sourceFileLineCounts === undefined
      ? {}
      : { sourceFileLineCounts: slice.sourceFileLineCounts }),
    ...(slice.targetFileLineCounts === undefined
      ? {}
      : { targetFileLineCounts: slice.targetFileLineCounts }),
    ...(slice.nodeIndex === undefined ? {} : { nodeIndex: slice.nodeIndex }),
    ...(slice.targetNodeIndex === undefined ? {} : { targetNodeIndex: slice.targetNodeIndex }),
    ...(slice.targetEvidenceUnavailable === undefined
      ? {}
      : { targetEvidenceUnavailable: slice.targetEvidenceUnavailable }),
    ...(slice.autoLinkedCandidates === undefined
      ? {}
      : { autoLinkedCandidates: slice.autoLinkedCandidates }),
    ...(slice.tierAvailability === undefined ? {} : { tierAvailability: slice.tierAvailability }),
    ...(slice.criteriaDraft === undefined ? {} : { criteriaDraft: slice.criteriaDraft }),
  } as unknown as Json)
}

/**
 * Characters a slice carries into its bundle: excerpt characters plus node
 * index characters (ticket #143) and, on a criteria-draft slice, its item
 * scope (job sheet and tier pointers). This feeds the preflight token
 * estimate, so the index counts here even though SliceReport stays
 * excerpt-only.
 */
export function sliceChars(slice: {
  files: readonly SliceFile[]
  nodeIndex?: SliceNodeIndex
  targetNodeIndex?: SliceNodeIndex
  criteriaDraft?: CriteriaDraftScope
}): number {
  const excerpts = slice.files.reduce((sum, file) => sum + file.text.length, 0)
  const scopeChars =
    slice.criteriaDraft === undefined
      ? 0
      : canonicalJson(slice.criteriaDraft as unknown as Json).length
  return (
    excerpts + nodeIndexChars(slice.nodeIndex) + nodeIndexChars(slice.targetNodeIndex) + scopeChars
  )
}

/** The slices --only selects: an exact key, an alias, or a key's tail (`Screen/main`). */
export function selectOnly(slices: readonly PlannedSlice[], only: string): PlannedSlice[] {
  const matches = (key: string): boolean => key === only || key.endsWith(`:${only}`)
  return slices.filter((slice) => matches(slice.key) || slice.aliases.some(matches))
}

/**
 * Slices whose bundle content is identical are served from the first one (in
 * key order): the alias keys are recorded on it and its node cover grows, so
 * one CLI call answers for all of them. Cut counters describe the candidate
 * files, not the sent bundle, so they are merged per path: a candidate two
 * aliases share counts once, and a candidate only an alias wanted counts too.
 */
function collapseIdentical(
  slices: PlannedSlice[],
  cutCharsOf: ReadonlyMap<PlannedSlice, Map<string, CutChars>>,
): PlannedSlice[] {
  const byContent = new Map<string, PlannedSlice>()
  const collapsed: PlannedSlice[] = []
  for (const slice of slices) {
    // An empty bundle is not collapsed: its slice report (missing paths) differs per slice.
    if (slice.files.length === 0) {
      collapsed.push(slice)
      continue
    }
    const kept = byContent.get(sliceContent(slice))
    if (kept === undefined) {
      byContent.set(sliceContent(slice), slice)
      collapsed.push(slice)
      continue
    }
    kept.aliases.push(slice.key)
    kept.nodeIds = [...new Set([...kept.nodeIds, ...slice.nodeIds])].sort()
    for (const path of slice.report.missingPaths) {
      if (!kept.report.missingPaths.includes(path)) kept.report.missingPaths.push(path)
    }
    for (const path of slice.report.pastEndCitations) {
      if (!kept.report.pastEndCitations.includes(path)) kept.report.pastEndCitations.push(path)
    }
    const keptCut = cutCharsOf.get(kept)
    const sliceCut = cutCharsOf.get(slice)
    if (keptCut === undefined || sliceCut === undefined) continue
    for (const [path, entry] of sliceCut) {
      const prior = keptCut.get(path)
      keptCut.set(path, {
        slice: Math.max(prior?.slice ?? 0, entry.slice),
        window: Math.max(prior?.window ?? 0, entry.window),
      })
    }
    applyCutChars(kept.report, keptCut)
  }
  return collapsed
}

/**
 * Read one slice's excerpts, record its per-file cut entries for the collapse
 * merge, and note any paths or node ids the graph or the export does not have.
 */
function makeSlice(
  exportDir: string,
  cutCharsOf: Map<PlannedSlice, Map<string, CutChars>>,
  fields: { key: string; title: string; nodeIds: string[] },
  paths: readonly SlicePath[],
  missing: readonly string[] = [],
  indexNodes?: readonly Node[],
): PlannedSlice {
  const { files, report, cutChars } = readExcerpts(exportDir, paths)
  report.missingPaths.push(...missing)
  const slice: PlannedSlice = {
    ...fields,
    files,
    // Mining slices carry the node index of their files (ticket #143); the
    // repos are the nodeIds' own tokens, read off the index pool itself.
    ...(indexNodes === undefined
      ? {}
      : {
          nodeIndex: buildNodeIndex(
            indexNodes,
            files,
            new Set(indexNodes.map((node) => node.repo)),
          ),
        }),
    report,
    aliases: [],
  }
  cutCharsOf.set(slice, cutChars)
  return slice
}

/**
 * Plan the ontology task's slices: one per `Screen` node of the source
 * repository when the graph has them, otherwise one per module area. Works on
 * a graph of substrate nodes alone, and picks up Screen nodes as soon as the
 * registry adapter is registered. Mining (ticket #14) reads the same pinned
 * slices; only the task name in their keys differs.
 */
export function planOntologySlices(input: PlanSlicesInput): PlannedSlice[] {
  const repo = nodeRepoSchema.parse(input.sourceRepository)
  const nodes = input.store.listNodes({ repo }).nodes
  const screens = nodes.filter((node) => node.kind === 'Screen' && screenName(node) !== ROOT_SCREEN)
  if (screens.length > 0) {
    const index = pathIndex(nodes)
    const cutCharsOf = new Map<PlannedSlice, Map<string, CutChars>>()
    return collapseIdentical(
      screens
        .map((node) => {
          const gathered = screenPaths(input.store, node, index)
          return makeSlice(
            input.sourceExportDir,
            cutCharsOf,
            {
              key: sliceKey({ task: input.task, repo, kind: 'Screen', name: screenName(node) }),
              title: node.label,
              nodeIds: [node.id],
            },
            gathered.paths,
            gathered.missing,
            input.task === 'mining' ? nodes : undefined,
          )
        })
        .sort((a, b) => a.key.localeCompare(b.key)),
      cutCharsOf,
    )
  }

  const byArea = new Map<string, Node[]>()
  for (const node of nodes) {
    const area = node.file === undefined ? `by-kind/${node.kind}` : moduleArea(node.file)
    const group = byArea.get(area) ?? []
    group.push(node)
    byArea.set(area, group)
  }
  const cutCharsOf = new Map<PlannedSlice, Map<string, CutChars>>()
  return collapseIdentical(
    [...byArea.entries()]
      .map(([area, group]) => {
        const entries: SlicePath[] = []
        for (const node of [...group].sort((a, b) => a.id.localeCompare(b.id))) {
          if (node.file !== undefined) addPath(entries, node.file, node.line)
        }
        return makeSlice(
          input.sourceExportDir,
          cutCharsOf,
          {
            key: sliceKey({ task: input.task, repo, kind: 'Area', name: area }),
            title: area,
            nodeIds: group.map((node) => node.id).sort(),
          },
          entries,
          [],
          input.task === 'mining' ? nodes : undefined,
        )
      })
      .sort((a, b) => a.key.localeCompare(b.key)),
    cutCharsOf,
  )
}
