import type { Edge, Node, NodeRepo, PortItem } from '../../shared/contracts.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import type { EdgeDirection, NodePage } from '../graph/store.ts'
import { loadQueueRecord } from '../queue/store.ts'
import { isSkippedByEngineRules } from '../status/engine.ts'
import { loadFeatures } from './features.ts'
import { loadPortItems, savePortItem } from './items.ts'
import { nextItemNumber } from './seed.ts'

/**
 * Executable migration unit derivation (ticket #146): the owner selects
 * graph nodes or discovered features, and this service derives the one
 * migration unit (a port item) for a single source file, deterministically.
 * Mining acceptance no longer creates items (see mining.ts and
 * features.ts); a unit exists only once a selection names its file.
 *
 * Grouping: each selected node resolves to its source file (`node.file`,
 * else the File node that contains it, else a singleton for that node).
 * Rollup kinds (Capability, Flow, FlowStep, Doc, Decision, Spec, Ticket,
 * Statement) are never owned: they describe scope, they are not code to
 * move. One resolved file derives a unit owning every source-repository
 * node in that file outside the rollup kinds, sorted by id, keyed
 * `file:<sourceRepo>:<file>` (a singleton keys `node:<id>`). Several files
 * derive nothing: the caller gets the per-file candidates and narrows the
 * selection. A cross-file discovered feature never pulls unselected files
 * into a unit.
 *
 * Refusals write nothing and throw coded errors: unknown selected ids or
 * no candidate nodes (`ATLAS_ITEM_DERIVE_INVALID`); any owned node already
 * in a non-skipped item (`ATLAS_ITEM_DERIVE_CONFLICT`), and any overlap
 * with an ownership-locked item (proof, criteria, links, tickets or a
 * queue entry), which is never mutated. Skipped items release their
 * nodes. An exact unitKey match returns the existing item idempotently,
 * even when it is locked. Legacy items are never deleted or renumbered.
 *
 * A new unit hangs under the untouched seeded Tier 0 capability item for
 * its ancestor capability when one exists (area likewise comes from that
 * ancestor section), else its area is the file's module area (the first
 * two directory segments, mirroring swarm planning). The ancestor is found
 * by a bounded climb over incoming `contains` and `triggers` edges (six
 * hops, 300 visited nodes, first sorted Capability), mirroring the Port
 * map's ancestor logic in server/resources/map.ts.
 */

/** The graph-store reads derivation needs, as one small surface. */
export interface RepoGraphSource {
  listNodes(filter: { repo: NodeRepo; limit?: number; offset?: number }): NodePage
  getEdgesOf(nodeId: string, direction?: EdgeDirection): Edge[]
}

/**
 * Every node of one repository in the current build, paged through the
 * graph store, plus every edge touching them (deduplicated). Derivation
 * needs the whole source side to group a selection per file and to climb
 * to its capability ancestor; on a very large build this pages all source
 * nodes, the accepted cost for now (ticket #146).
 */
export function graphForRepo(
  source: RepoGraphSource,
  repo: string,
): { nodes: Node[]; edges: Edge[] } {
  const nodes: Node[] = []
  const pageSize = 500
  for (;;) {
    const page = source.listNodes({
      repo: repo as NodeRepo,
      limit: pageSize,
      offset: nodes.length,
    })
    nodes.push(...page.nodes)
    if (nodes.length >= page.total || page.nodes.length === 0) break
  }
  const edgesById = new Map<string, Edge>()
  for (const node of nodes) {
    for (const edge of source.getEdgesOf(node.id, 'both')) edgesById.set(edge.id, edge)
  }
  return { nodes, edges: [...edgesById.values()] }
}

/** Node kinds that describe scope and never count as owned source nodes. */
const ROLLUP_KINDS = new Set([
  'Capability',
  'Flow',
  'FlowStep',
  'Doc',
  'Decision',
  'Spec',
  'Ticket',
  'Statement',
])

const ANCESTOR_MAX_DEPTH = 6
const ANCESTOR_VISITED_BOUND = 300

export interface DeriveMigrationUnitInput {
  registryDir: string
  /** The configured source repository name (role `source` in settings). */
  sourceRepo: string
  /** The current build's nodes (the caller pages them from the graph store). */
  nodes: readonly Node[]
  /** The current build's edges, for file resolution and the ancestor climb. */
  edges: readonly Edge[]
  /** Graph node ids the owner selected, when selecting by node. */
  selectedNodeIds?: readonly string[] | undefined
  /** Discovered feature ids the owner selected, when selecting by feature. */
  featureIds?: readonly string[] | undefined
}

/** One per-file candidate when a selection spans several files. */
export interface MigrationUnitCandidate {
  unitKey: string
  file: string
  nodeCount: number
}

export type DeriveMigrationUnitResult =
  | { kind: 'unit'; itemId: string; unitKey: string; sourceNodeIds: string[] }
  | { kind: 'candidates'; units: MigrationUnitCandidate[] }

function deriveInvalid(message: string, why: string, fix: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.itemDeriveInvalid,
    message,
    why,
    fix,
    preserved: 'nothing was changed: no item was written',
  })
}

function deriveConflict(message: string, why: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.itemDeriveConflict,
    message,
    why,
    fix: 'Select a file no existing item owns, or release the owning item first (skip it with a decision reference), then retry',
    preserved: 'nothing was changed: no item was written',
  })
}

/** The module area of a file: its directory cut to the first two segments. */
function moduleArea(file: string): string {
  const parts = file.split('/').filter((part) => part !== '' && part !== '.')
  const directory = parts.slice(0, -1)
  if (directory.length === 0) return '(root)'
  return directory.slice(0, 2).join('/')
}

/** The file basename a derived unit is titled by: no invented names. */
function fileTitle(file: string): string {
  const parts = file.split('/').filter((part) => part !== '')
  return parts[parts.length - 1] ?? file
}

/** A resolved selection group: one file, or one singleton node. */
interface Group {
  unitKey: string
  file: string
  singletonId: string | null
  fileNodeId: string | null
}

function isLocked(item: PortItem, queuedIds: ReadonlySet<string>): boolean {
  return (
    item.proof !== undefined ||
    item.criteria !== undefined ||
    item.links.length > 0 ||
    item.tickets.length > 0 ||
    queuedIds.has(item.id)
  )
}

/**
 * The nearest Capability ancestor of the starting nodes, by a level-by-
 * level climb over incoming contains and triggers edges: six hops at most,
 * 300 visited nodes at most, first sorted Capability at the winning depth.
 */
function ancestorCapability(
  starts: readonly string[],
  nodesById: ReadonlyMap<string, Node>,
  parentsOf: ReadonlyMap<string, string[]>,
): Node | null {
  const visited = new Set<string>(starts)
  let frontier = [...starts]
  for (let depth = 1; depth <= ANCESTOR_MAX_DEPTH; depth += 1) {
    const next = new Set<string>()
    for (const member of frontier) {
      for (const parent of parentsOf.get(member) ?? []) {
        if (!visited.has(parent)) next.add(parent)
      }
    }
    if (next.size === 0) return null
    if (visited.size + next.size > ANCESTOR_VISITED_BOUND) return null
    for (const member of next) visited.add(member)
    const capabilities = [...next]
      .filter((member) => nodesById.get(member)?.kind === 'Capability')
      .sort()
    const first = capabilities[0]
    if (first !== undefined) return nodesById.get(first) ?? null
    frontier = [...next]
  }
  return null
}

/**
 * Derive the migration unit for an owner selection, or report the per-file
 * candidates when the selection spans several files. Writes at most one
 * item; every refusal writes nothing.
 */
export function deriveMigrationUnit(input: DeriveMigrationUnitInput): DeriveMigrationUnitResult {
  const nodesById = new Map<string, Node>()
  for (const node of input.nodes) {
    if (!nodesById.has(node.id)) nodesById.set(node.id, node)
  }

  // Resolve the selection: direct node ids, plus the nodes named by any
  // selected discovered features. Unknown ids refuse before anything else.
  const selectedIds: string[] = []
  const seenSelected = new Set<string>()
  const addSelected = (id: string): void => {
    if (!seenSelected.has(id)) {
      seenSelected.add(id)
      selectedIds.push(id)
    }
  }
  for (const id of input.selectedNodeIds ?? []) addSelected(id)
  const featureIds = [...new Set(input.featureIds ?? [])]
  if (featureIds.length > 0) {
    const features = loadFeatures(input.registryDir)
    const byId = new Map(features.map((feature) => [feature.id, feature]))
    const unknownFeatures = featureIds.filter((id) => !byId.has(id))
    if (unknownFeatures.length > 0) {
      throw deriveInvalid(
        `No discovered feature ${unknownFeatures.join(', ')}`,
        `the features record holds no entry for ${unknownFeatures.join(', ')}`,
        'Read the discovered feature ids from registry/features.json, then retry',
      )
    }
    for (const id of featureIds) {
      for (const nodeId of byId.get(id)?.sourceNodeIds ?? []) addSelected(nodeId)
    }
  }
  if (selectedIds.length === 0) {
    throw deriveInvalid(
      'Nothing was selected to derive a migration unit from',
      'neither node ids nor feature ids named any source node',
      'Select at least one graph node or discovered feature, then retry',
    )
  }
  const unknownNodes = selectedIds.filter((id) => !nodesById.has(id))
  if (unknownNodes.length > 0) {
    throw deriveInvalid(
      `Unknown source node ${unknownNodes.join(', ')}`,
      `the current build holds no node with id ${unknownNodes.join(', ')}`,
      'Select nodes from the current build, then retry',
    )
  }

  // Incoming contains edges from File nodes, for file resolution, and
  // incoming contains/triggers edges, for the ancestor climb.
  const fileContainers = new Map<string, string[]>()
  const parentsOf = new Map<string, string[]>()
  for (const edge of input.edges) {
    if (edge.relation === 'contains' && edge.target === edge.source) continue
    if (edge.relation === 'contains' || edge.relation === 'triggers') {
      const parents = parentsOf.get(edge.target) ?? []
      parents.push(edge.source)
      parentsOf.set(edge.target, parents)
    }
    if (edge.relation !== 'contains') continue
    const source = nodesById.get(edge.source)
    if (source?.kind === 'File') {
      const containers = fileContainers.get(edge.target) ?? []
      containers.push(edge.source)
      fileContainers.set(edge.target, containers)
    }
  }
  for (const list of fileContainers.values()) list.sort()
  for (const list of parentsOf.values()) list.sort()

  const resolveFile = (node: Node): { file: string; fileNodeId: string | null } | null => {
    if (node.file !== undefined) return { file: node.file, fileNodeId: null }
    const containerId = fileContainers.get(node.id)?.[0]
    if (containerId !== undefined) {
      const container = nodesById.get(containerId)
      return { file: container?.file ?? containerId, fileNodeId: containerId }
    }
    return null
  }

  // Group the candidate (non-rollup) selected nodes per resolved file.
  const groups = new Map<string, Group>()
  for (const id of selectedIds) {
    const node = nodesById.get(id) as Node
    if (ROLLUP_KINDS.has(node.kind)) continue
    const resolved = resolveFile(node)
    const group: Group =
      resolved === null
        ? {
            unitKey: `node:${node.id}`,
            file: node.id,
            singletonId: node.id,
            fileNodeId: null,
          }
        : {
            unitKey: `file:${input.sourceRepo}:${resolved.file}`,
            file: resolved.file,
            singletonId: null,
            fileNodeId: resolved.fileNodeId,
          }
    if (!groups.has(group.unitKey)) groups.set(group.unitKey, group)
  }
  if (groups.size === 0) {
    throw deriveInvalid(
      'The selection names no source nodes to derive a unit from',
      'every selected node is a rollup kind (Capability, Flow, FlowStep, Doc, Decision, Spec, Ticket or Statement), which is never owned',
      'Select code nodes (for example a File or a Symbol), then retry',
    )
  }

  const ownedFor = (group: Group): string[] => {
    if (group.singletonId !== null) return [group.singletonId]
    return input.nodes
      .filter(
        (node) =>
          node.repo === input.sourceRepo &&
          node.file === group.file &&
          !ROLLUP_KINDS.has(node.kind),
      )
      .map((node) => node.id)
      .sort()
  }

  if (groups.size > 1) {
    const units = [...groups.values()]
      .map((group) => ({
        unitKey: group.unitKey,
        file: group.file,
        nodeCount: new Set(ownedFor(group)).size,
      }))
      .sort((a, b) => (a.unitKey < b.unitKey ? -1 : a.unitKey > b.unitKey ? 1 : 0))
    return { kind: 'candidates', units }
  }

  const group = [...groups.values()][0] as Group
  const owned = [...new Set(ownedFor(group))].sort()
  if (owned.length === 0) {
    throw deriveInvalid(
      `No source nodes in ${group.file} to derive a unit from`,
      `no ${input.sourceRepo} node outside the rollup kinds cites ${group.file}`,
      'Select code nodes in a source file, then retry',
    )
  }

  const existing = loadPortItems(input.registryDir)
  const byUnitKey = existing.find((item) => item.unitKey === group.unitKey)
  if (byUnitKey !== undefined) {
    return {
      kind: 'unit',
      itemId: byUnitKey.id,
      unitKey: group.unitKey,
      sourceNodeIds: [...byUnitKey.sourceNodeIds],
    }
  }

  const ownedSet = new Set(owned)
  const queuedIds = new Set(loadQueueRecord(input.registryDir).entries.map((entry) => entry.itemId))
  const lockedOverlaps = existing.filter(
    (item) =>
      !isSkippedByEngineRules(item, []) &&
      isLocked(item, queuedIds) &&
      item.sourceNodeIds.some((nodeId) => ownedSet.has(nodeId)),
  )
  if (lockedOverlaps.length > 0) {
    const names = lockedOverlaps
      .map(
        (item) => `${item.id} owns ${item.sourceNodeIds.filter((n) => ownedSet.has(n)).join(', ')}`,
      )
      .join('; ')
    throw deriveConflict(
      `Cannot derive ${group.unitKey}: it overlaps locked item${lockedOverlaps.length === 1 ? '' : 's'} ${lockedOverlaps.map((item) => item.id).join(', ')}`,
      names,
    )
  }
  const partialOverlaps = existing.filter(
    (item) =>
      !isSkippedByEngineRules(item, []) &&
      item.sourceNodeIds.some((nodeId) => ownedSet.has(nodeId)),
  )
  if (partialOverlaps.length > 0) {
    const names = partialOverlaps
      .map(
        (item) => `${item.id} owns ${item.sourceNodeIds.filter((n) => ownedSet.has(n)).join(', ')}`,
      )
      .join('; ')
    throw deriveConflict(
      `Cannot derive ${group.unitKey}: its nodes already belong to item${partialOverlaps.length === 1 ? '' : 's'} ${partialOverlaps.map((item) => item.id).join(', ')}`,
      names,
    )
  }

  // Ancestor capability (for the area and the seeded parent), climbed from
  // the owned nodes and the containing file node when there is one.
  const starts = [...owned]
  if (group.fileNodeId !== null && !starts.includes(group.fileNodeId)) starts.push(group.fileNodeId)
  const ancestor = ancestorCapability(starts, nodesById, parentsOf)
  const section =
    ancestor !== null && typeof ancestor.props.section === 'string'
      ? ancestor.props.section.trim()
      : ''
  const area =
    ancestor !== null
      ? section === ''
        ? ancestor.label
        : section
      : group.singletonId === null
        ? moduleArea(group.file)
        : '(root)'

  let parentId: string | undefined
  if (ancestor !== null) {
    const queued = queuedIds
    const parents = existing
      .filter(
        (item) =>
          item.sourceNodeIds.length === 1 &&
          item.sourceNodeIds[0] === ancestor.id &&
          item.unitKey === undefined &&
          !isSkippedByEngineRules(item, []) &&
          !isLocked(item, queued),
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    parentId = parents[0]?.id
  }

  const firstNode = nodesById.get(owned[0] as string) as Node
  const pointer =
    firstNode.file === undefined
      ? firstNode.id
      : firstNode.line === undefined
        ? `${input.sourceRepo}:${firstNode.file}`
        : `${input.sourceRepo}:${firstNode.file}:${firstNode.line}`
  const id = `F-${String(nextItemNumber(existing)).padStart(3, '0')}`
  const title = group.singletonId === null ? fileTitle(group.file) : firstNode.label
  savePortItem(input.registryDir, {
    schemaVersion: 1,
    id,
    unitKey: group.unitKey,
    title,
    area,
    ...(parentId === undefined ? {} : { parentId }),
    parity: 'none',
    sourceNodeIds: owned,
    tierPointers: [{ tier: 'tier2', pointer, sourceNodeId: owned[0] as string }],
    evidence: [pointer],
    links: [],
    tickets: [],
  })
  return { kind: 'unit', itemId: id, unitKey: group.unitKey, sourceNodeIds: owned }
}
