import type { Edge, GateRecord, Node, NodeRepo, PortItem } from '../../shared/contracts.ts'
import { moduleArea } from '../../shared/module-area.ts'
import { absorptionOptionsForRegistry } from '../board/registry-blockers.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import type { EdgeDirection, NodePage } from '../graph/store.ts'
import { isValidationWorkspace } from '../identity/store.ts'
import { loadQueueRecord } from '../queue/store.ts'
import { isSkippedByEngineRules } from '../status/engine.ts'
import { loadFeatures } from './features.ts'
import { loadPortItems, savePortItem } from './items.ts'
import { deriveAutoLinkCandidates, persistedAutoLinks } from './linking.ts'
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
 * nodes. An exact unitKey match on a non-skipped item returns it
 * idempotently, even when locked; a skipped item carrying the unitKey is
 * no match, and a fresh unit is created with the same key (later lookups
 * prefer the non-skipped item). Legacy items are never deleted or
 * renumbered. Here and in the queue and features paths, "skipped" means
 * the parts of the engine rules decidable from the item alone (parity
 * replaced, or decision references): the not-planned-ticket rule needs
 * synced ticket facts, which derivation does not load (the same known
 * gap as the item-read derivation).
 *
 * A new unit also persists its unambiguous deterministic auto-links
 * (ticket #148, linking.ts): counterpart props and outgoing `ports_to`
 * edges from its owned source nodes to target nodes already in the loaded
 * build, as parsed links of parity `none` with no confirmation fields.
 * Ambiguous candidates are not persisted; mapping slice planning reports
 * them unconfirmed instead. Links stay navigation and provenance only.
 *
 * A new unit hangs under the seeded Tier 0 capability item for its
 * ancestor capability when one exists, whatever that parent's lock state
 * (setting the child's parentId does not mutate the parent; area likewise
 * comes from that ancestor section), else its area is the file's module
 * area (the first two directory segments). The ancestor is found by a
 * bounded climb over incoming `contains` and `triggers` edges (six hops,
 * 300 visited nodes, first sorted Capability), mirroring the Port map's
 * ancestor logic in server/resources/map.ts. Callers on the store (the
 * select route and CLI) load only the bounded selection subset via
 * {@link loadSelectionGraph}, never the whole source repository.
 */

/** The graph-store reads a bounded selection load needs, as one small surface. */
export interface SelectionGraphSource {
  getNodes(ids: readonly string[]): Node[]
  listNodes(filter: { repo: NodeRepo; file?: string; limit?: number; offset?: number }): NodePage
  getEdgesOf(nodeId: string, direction?: EdgeDirection): Edge[]
}

export interface LoadSelectionGraphInput {
  registryDir: string
  /** The configured source repository name (role `source` in settings). */
  sourceRepo: string
  selectedNodeIds?: readonly string[] | undefined
  featureIds?: readonly string[] | undefined
}

/**
 * Resolve a selection (direct node ids plus the nodes named by any selected
 * discovered features) to ordered unique node ids. Unknown feature ids and
 * an empty selection refuse exactly as derivation itself refuses.
 */
function resolveSelectedIds(
  registryDir: string,
  selectedNodeIds: readonly string[] | undefined,
  featureIds: readonly string[] | undefined,
): string[] {
  const selectedIds: string[] = []
  const seen = new Set<string>()
  const add = (id: string): void => {
    if (!seen.has(id)) {
      seen.add(id)
      selectedIds.push(id)
    }
  }
  for (const id of selectedNodeIds ?? []) add(id)
  const uniqueFeatureIds = [...new Set(featureIds ?? [])]
  if (uniqueFeatureIds.length > 0) {
    const features = loadFeatures(registryDir, {
      includeValidationOnly: isValidationWorkspace(registryDir),
    })
    const byId = new Map(features.map((feature) => [feature.id, feature]))
    const unknownFeatures = uniqueFeatureIds.filter((id) => !byId.has(id))
    if (unknownFeatures.length > 0) {
      throw deriveInvalid(
        `No discovered feature ${unknownFeatures.join(', ')}`,
        `the features record holds no entry for ${unknownFeatures.join(', ')}`,
        'Read the discovered feature ids from registry/features.json, then retry',
      )
    }
    for (const id of uniqueFeatureIds) {
      for (const nodeId of byId.get(id)?.sourceNodeIds ?? []) add(nodeId)
    }
  }
  if (selectedIds.length === 0) {
    throw deriveInvalid(
      'Nothing was selected to derive a migration unit from',
      'neither node ids nor feature ids named any source node',
      'Select at least one graph node or discovered feature, then retry',
    )
  }
  return selectedIds
}

/**
 * Load the bounded graph subset derivation needs for one selection, never
 * the whole source repository: the selected nodes by id, the containing
 * File node for any fileless selected node, every source node citing each
 * resolved file (an exact `file` filter, paged), the nodes those files'
 * File nodes contain (fileless owned nodes), and one level-by-level
 * ancestor climb over incoming contains/triggers edges (six hops, 300
 * visited nodes, mirroring the Port map). The returned nodes and edges are
 * sufficient for {@link deriveMigrationUnit} grouping, ownership and
 * ancestor resolution; unknown selected ids simply stay absent, and
 * derivation refuses them.
 */
export function loadSelectionGraph(
  source: SelectionGraphSource,
  input: LoadSelectionGraphInput,
): { nodes: Node[]; edges: Edge[] } {
  const selectedIds = resolveSelectedIds(input.registryDir, input.selectedNodeIds, input.featureIds)
  const nodesById = new Map<string, Node>()
  const edgesById = new Map<string, Edge>()
  const addNodes = (nodes: readonly Node[]): void => {
    for (const node of nodes) {
      if (!nodesById.has(node.id)) nodesById.set(node.id, node)
    }
  }
  const addEdges = (edges: readonly Edge[]): void => {
    for (const edge of edges) {
      if (!edgesById.has(edge.id)) edgesById.set(edge.id, edge)
    }
  }
  const selectedNodes = source.getNodes(selectedIds)
  addNodes(selectedNodes)

  // The container of a fileless selected node comes from its incoming
  // contains edges; load those File nodes so the file resolves.
  const containerIds: string[] = []
  for (const node of selectedNodes) {
    if (node.file !== undefined) continue
    const incoming = source
      .getEdgesOf(node.id, 'in')
      .filter((edge) => edge.relation === 'contains' && edge.target !== edge.source)
    addEdges(incoming)
    for (const edge of incoming) containerIds.push(edge.source)
  }
  if (containerIds.length > 0) addNodes(source.getNodes([...new Set(containerIds)]))

  const fileOf = (node: Node): string | null => {
    if (node.file !== undefined) return node.file
    const containers = [...edgesById.values()]
      .filter(
        (edge) =>
          edge.relation === 'contains' &&
          edge.target === node.id &&
          nodesById.get(edge.source)?.kind === 'File',
      )
      .map((edge) => edge.source)
      .sort()
    const first = containers[0]
    if (first === undefined) return null
    return nodesById.get(first)?.file ?? first
  }

  // Every node citing each resolved file, plus what its File nodes contain
  // (fileless owned nodes cite no file of their own).
  const files = new Set<string>()
  for (const node of selectedNodes) {
    if (ROLLUP_KINDS.has(node.kind)) continue
    const file = fileOf(node)
    if (file !== null) files.add(file)
  }
  const pageSize = 500
  for (const file of files) {
    const pageNodes: Node[] = []
    for (;;) {
      const page = source.listNodes({
        repo: input.sourceRepo as NodeRepo,
        file,
        limit: pageSize,
        offset: pageNodes.length,
      })
      pageNodes.push(...page.nodes)
      if (pageNodes.length >= page.total || page.nodes.length === 0) break
    }
    addNodes(pageNodes)
    const targetIds: string[] = []
    for (const node of pageNodes) {
      if (node.kind !== 'File') continue
      const outgoing = source
        .getEdgesOf(node.id, 'out')
        .filter((edge) => edge.relation === 'contains' && edge.target !== edge.source)
      addEdges(outgoing)
      for (const edge of outgoing) targetIds.push(edge.target)
    }
    if (targetIds.length > 0) addNodes(source.getNodes([...new Set(targetIds)]))
  }

  // Deterministic counterpart facts for auto-linking (ticket #148): the
  // outgoing `ports_to` edges and `counterpart` props of every source
  // node in the resolved files, with their target nodes loaded by id.
  // Cost: one outgoing indexed probe per source node in the resolved
  // files (the same nodes the loads above already fetched for this one
  // selection), on top of those loads; no whole-repository scan.
  const linkTargetIds = new Set<string>()
  for (const node of nodesById.values()) {
    if (node.repo !== input.sourceRepo || node.file === undefined || !files.has(node.file)) {
      continue
    }
    const outgoing = source
      .getEdgesOf(node.id, 'out')
      .filter((edge) => edge.relation === 'ports_to' && edge.target !== edge.source)
    addEdges(outgoing)
    for (const edge of outgoing) linkTargetIds.add(edge.target)
    const counterpart = node.props.counterpart
    if (typeof counterpart === 'string' && counterpart !== 'unknown') {
      linkTargetIds.add(counterpart)
    }
  }
  if (linkTargetIds.size > 0) addNodes(source.getNodes([...linkTargetIds].sort()))

  // One bounded ancestor climb from the owned starts, level by level over
  // incoming contains/triggers edges (the Port map's ancestor logic).
  const starts = new Set<string>()
  const selectedSet = new Set(selectedIds)
  for (const node of nodesById.values()) {
    if (node.repo !== input.sourceRepo || ROLLUP_KINDS.has(node.kind)) continue
    const file = fileOf(node)
    if (file !== null && files.has(file)) starts.add(node.id)
    else if (file === null && selectedSet.has(node.id)) starts.add(node.id)
  }
  const visited = new Set<string>(starts)
  let frontier = [...starts]
  for (let depth = 1; depth <= ANCESTOR_MAX_DEPTH; depth += 1) {
    if (frontier.length === 0) break
    const parents = new Set<string>()
    for (const member of frontier) {
      const incoming = source
        .getEdgesOf(member, 'in')
        .filter(
          (edge) =>
            (edge.relation === 'contains' || edge.relation === 'triggers') &&
            edge.target !== edge.source,
        )
      addEdges(incoming)
      for (const edge of incoming) {
        if (!visited.has(edge.source)) parents.add(edge.source)
      }
    }
    if (parents.size === 0) break
    if (visited.size + parents.size > ANCESTOR_VISITED_BOUND) break
    const parentNodes = source.getNodes([...parents].sort())
    addNodes(parentNodes)
    for (const node of parentNodes) visited.add(node.id)
    frontier = parentNodes.map((node) => node.id)
    if (parentNodes.some((node) => node.kind === 'Capability')) break
  }

  return { nodes: [...nodesById.values()], edges: [...edgesById.values()] }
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
  /**
   * The current build's nodes the selection resolved to (the store callers
   * load the bounded subset via loadSelectionGraph; tests pass fixtures).
   */
  nodes: readonly Node[]
  /** The current build's edges, for file resolution and the ancestor climb. */
  edges: readonly Edge[]
  /** Graph node ids the owner selected, when selecting by node. */
  selectedNodeIds?: readonly string[] | undefined
  /** Discovered feature ids the owner selected, when selecting by feature. */
  featureIds?: readonly string[] | undefined
  /** True when a validation-classified workspace simulation derives the item. */
  validationOnly?: boolean | undefined
  gateRecord?: GateRecord | undefined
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
  const selectedIds = resolveSelectedIds(input.registryDir, input.selectedNodeIds, input.featureIds)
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
    // Ownership follows the resolved file per node, so a fileless node
    // contained by the file's File node is owned too, not only nodes that
    // cite the file directly.
    return input.nodes
      .filter(
        (node) =>
          node.repo === input.sourceRepo &&
          !ROLLUP_KINDS.has(node.kind) &&
          resolveFile(node)?.file === group.file,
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
  const absorptionOptions = absorptionOptionsForRegistry(input.registryDir, existing)
  // An exact unitKey match returns idempotently, but only a non-skipped
  // item counts: a skipped item carrying the key released its unit, so a
  // fresh item is derived with the same key and later lookups prefer the
  // non-skipped one (first by id here today).
  const byUnitKey = existing
    .filter(
      (item) =>
        item.unitKey === group.unitKey && !isSkippedByEngineRules(item, [], absorptionOptions),
    )
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]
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
      !isSkippedByEngineRules(item, [], absorptionOptions) &&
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
      !isSkippedByEngineRules(item, [], absorptionOptions) &&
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
    // The seeded parent attaches whatever its lock state: setting the
    // child's parentId does not mutate the parent, so criteria, proof or a
    // queue entry on it never suppresses the link. A skipped parent is
    // released scope and stays unlinked.
    const parents = existing
      .filter(
        (item) =>
          item.sourceNodeIds.length === 1 &&
          item.sourceNodeIds[0] === ancestor.id &&
          item.unitKey === undefined &&
          !isSkippedByEngineRules(item, [], absorptionOptions),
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
  // Deterministic auto-links (ticket #148): only unambiguous pairs persist
  // (parsed, parity none, unconfirmed); ambiguous candidates stay for
  // mapping slice planning to report.
  const links = persistedAutoLinks(
    deriveAutoLinkCandidates({
      sourceNodeIds: owned,
      nodes: input.nodes,
      nodesById,
      edges: input.edges,
    }),
  )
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
    links,
    tickets: [],
    ...(input.validationOnly === true ? { validationOnly: true } : {}),
    ...(input.gateRecord === undefined ? {} : { gateRecord: input.gateRecord }),
  })
  return { kind: 'unit', itemId: id, unitKey: group.unitKey, sourceNodeIds: owned }
}
