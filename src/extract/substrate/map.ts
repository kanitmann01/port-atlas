import { basename } from 'node:path'
import { z } from 'zod'
import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import type { Edge, Node } from '../../shared/contracts.ts'
import { nodeRepoSchema } from '../../shared/contracts.ts'
import type { Json, JsonObject } from '../../shared/json.ts'
import { jsonSchema } from '../../shared/json.ts'
import type { Provenance } from '../../shared/vocab.ts'

const rawNodeSchema = z.looseObject({ id: z.string().min(1) })
const rawEdgeSchema = z.looseObject({ source: z.string().min(1), target: z.string().min(1) })
const rawGraphSchema = z.looseObject({
  nodes: z.array(rawNodeSchema),
  // graphify extract writes `edges`; graphify merge-graphs writes networkx `links`.
  edges: z.array(rawEdgeSchema).optional(),
  links: z.array(rawEdgeSchema).optional(),
  // n-ary records of the richer pass; they have no binary edge form.
  hyperedges: z.array(z.unknown()).optional(),
})

export type RawNode = z.infer<typeof rawNodeSchema>
export type RawEdge = z.infer<typeof rawEdgeSchema>

export interface RawGraph {
  nodes: RawNode[]
  edges: RawEdge[]
  /** The n-ary hyperedges the file held; they are not mapped to edges. */
  hyperedges: Array<{ id: string }>
  /** The commit the tool says it built the graph at, when it says so. */
  builtAtCommit: string | null
}

/** Validate the substrate tool's graph JSON and normalise edges and links. */
export function parseRawGraph(value: unknown, source: string): RawGraph {
  const parsed = rawGraphSchema.safeParse(value)
  if (!parsed.success) {
    throw new AtlasError({
      code: ATLAS_CODES.graphInvalid,
      message: `The substrate graph at ${source} is not readable`,
      why: parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
      fix: 'Delete the cache folder and run atlas build again',
      preserved: 'nothing was changed: the graph was only read',
    })
  }
  const hyperedges = (parsed.data.hyperedges ?? []).map((entry, index) => {
    const id =
      typeof entry === 'object' && entry !== null && 'id' in entry
        ? (entry as { id: unknown }).id
        : undefined
    return { id: typeof id === 'string' && id !== '' ? id : `hyperedge-${index + 1}` }
  })
  const builtAtCommit =
    typeof parsed.data.built_at_commit === 'string' && parsed.data.built_at_commit !== ''
      ? parsed.data.built_at_commit
      : null
  return {
    nodes: parsed.data.nodes,
    edges: [...(parsed.data.edges ?? []), ...(parsed.data.links ?? [])],
    hyperedges,
    builtAtCommit,
  }
}

export interface MapOptions {
  /** Repository names the substrate graphs may carry as tags. */
  repos: readonly string[]
  extractor: string
  /**
   * Import mode: every node belongs to this repository (the import is per
   * repository), and provenance and kind follow the substrate's richer
   * attributes instead of assuming a code-only pass.
   */
  importRepo?: string
}

export interface MappedGraph {
  nodes: Node[]
  edges: Edge[]
  /** Edges left out because one endpoint was not a mapped node. */
  droppedEdges: number
  /** The first few dropped edges, naming the endpoints that were missing. */
  dropped: DroppedEdge[]
  /** Nodes left out because no repository matched their tag or their id was taken. */
  skippedNodes: number
  /** Edges left out because the same id was already mapped. */
  skippedEdges: number
  /** The first few node or edge ids a same-id record displaced or repeated. */
  skippedIds: string[]
  /** File nodes with no usable source path, which kept the tool's key. */
  fileNodesWithoutPath: number
  /** Nodes whose own tag names a repository other than the one being imported. */
  foreignTags: Array<{ id: string; tag: string }>
}

/** An edge the mapping left out, kept for the error that reports it. */
export interface DroppedEdge {
  source: string
  target: string
  relation: string | null
  /** Raw endpoint ids that are not nodes of the graph.
   * A self-edge whose one endpoint is missing names it once. */
  missing: string[]
}

const MAX_REPORTED_DROPPED = 10

function tagOf(raw: RawNode): string | null {
  const separator = raw.id.indexOf('::')
  if (separator > 0) return raw.id.slice(0, separator)
  return typeof raw.repo === 'string' ? raw.repo : null
}

function localIdOf(raw: RawNode): string {
  const separator = raw.id.indexOf('::')
  if (typeof raw.local_id === 'string' && raw.local_id !== '') return raw.local_id
  return separator > 0 ? raw.id.slice(separator + 2) : raw.id
}

/** Keep ids inside the contract grammar: the key is any run of non-whitespace. */
function sanitizeLocal(local: string, fallback: string): string {
  const cleaned = local.replace(/\s+/g, '_')
  return cleaned === '' ? fallback.replace(/\s+/g, '_') : cleaned
}

function kindOf(raw: RawNode): string {
  if (raw._callable === true) return 'Symbol'
  const file = typeof raw.source_file === 'string' ? raw.source_file : undefined
  const label = typeof raw.label === 'string' ? raw.label : undefined
  if (file !== undefined && label !== undefined && basename(file) === label) return 'File'
  return 'Module'
}

/**
 * The kind of an imported record. Code facts keep the structural kinds the
 * code-only mapping uses; model-produced records say what they are through the
 * documented `file_type`, never a feature kind.
 */
function importKindOf(raw: RawNode): string {
  if (raw._origin === 'ast') return kindOf(raw)
  switch (raw.file_type) {
    case 'concept':
      return 'Concept'
    case 'rationale':
      return 'Rationale'
    case 'document':
      return 'Doc'
    case 'image':
      return 'Image'
    case 'paper':
      return 'Paper'
    default:
      // A description of a code file (or an untyped record) is still about a file.
      return kindOf(raw)
  }
}

function lineOf(raw: RawNode): number | undefined {
  const location = typeof raw.source_location === 'string' ? raw.source_location : ''
  const match = location.match(/L(\d+)/)
  if (match?.[1] === undefined) return undefined
  const line = Number.parseInt(match[1], 10)
  return line > 0 ? line : undefined
}

function propsOf(raw: Record<string, unknown>, skip: readonly string[]): JsonObject {
  const props: JsonObject = {}
  for (const [key, value] of Object.entries(raw)) {
    if (skip.includes(key) || value === undefined) continue
    const parsed = jsonSchema.safeParse(value)
    if (parsed.success) props[key] = parsed.data as Json
  }
  return props
}

/** Relations are snake_case identifiers; anything else is normalised. */
export function sanitizeRelation(relation: string): string {
  let cleaned = relation
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
  if (cleaned === '') return 'references'
  if (!/^[a-z]/.test(cleaned)) cleaned = `rel_${cleaned}`
  return cleaned
}

function provenanceOf(confidence: unknown): Provenance {
  if (typeof confidence === 'string') {
    const upper = confidence.toUpperCase()
    if (upper === 'INFERRED' || upper === 'AMBIGUOUS') return 'proposed'
  }
  return 'parsed'
}

/**
 * Provenance for a record imported from the substrate's richer pass. The AST
 * pass stamps `_origin: "ast"` on what it reads from code; anything without
 * that marker (model-written summaries, concepts, cluster material) is a
 * proposal, and an edge the tool marks INFERRED or AMBIGUOUS is too. When a
 * record cannot be shown to be a code fact, it is proposed.
 *
 * `_origin` is graphify's internal marker for its AST pass, not part of its
 * published extraction spec (docs/decisions.md, D3); the fallback is
 * deliberately conservative, so an unpublished change to the marker can only
 * move records from parsed to proposed, never the other way.
 */
export function importProvenance(
  record: Record<string, unknown>,
  recordType: 'node' | 'edge',
): Provenance {
  if (record._origin !== 'ast') return 'proposed'
  if (recordType === 'edge' && provenanceOf(record.confidence) === 'proposed') return 'proposed'
  return 'parsed'
}

/**
 * Map a merged substrate graph into the shared contracts. Every node id is
 * `<repo>:<Kind>/<key>`: a File's key is its path relative to the export root
 * with runs of whitespace replaced by underscores (the grammar allows no
 * whitespace in a key), a Symbol's or Module's is the tool's local id. The
 * same local id in two repositories stays two nodes. Edges whose endpoints are
 * not mapped nodes are dropped and counted rather than loaded dangling.
 */
export function mapRawGraph(raw: RawGraph, options: MapOptions): MappedGraph {
  const nodes: Node[] = []
  const byRawId = new Map<string, Node>()
  const byId = new Map<string, Node>()
  const indexById = new Map<string, number>()
  const importMode = options.importRepo !== undefined
  let skippedNodes = 0
  let fileNodesWithoutPath = 0

  const skippedIds: string[] = []
  const foreignTags: Array<{ id: string; tag: string }> = []
  for (const entry of raw.nodes) {
    const tag = importMode ? options.importRepo : tagOf(entry)
    const parsedRepo = tag === null || tag === undefined ? null : nodeRepoSchema.safeParse(tag)
    if (
      tag === null ||
      tag === undefined ||
      parsedRepo === null ||
      !parsedRepo.success ||
      !options.repos.includes(tag)
    ) {
      skippedNodes += 1
      continue
    }
    if (importMode) {
      const ownTag = tagOf(entry)
      if (ownTag !== null && ownTag !== tag && foreignTags.length < MAX_REPORTED_DROPPED) {
        foreignTags.push({ id: entry.id, tag: ownTag })
      }
    }
    const kind = importMode ? importKindOf(entry) : kindOf(entry)
    const file = typeof entry.source_file === 'string' ? entry.source_file : ''
    let local = sanitizeLocal(localIdOf(entry), entry.id)
    if (kind === 'File') {
      // A file's key is its path, so index.ts and index.css never share an id.
      if (file.trim() !== '') local = sanitizeLocal(file, entry.id)
      else fileNodesWithoutPath += 1
    }
    const provenance = importMode ? importProvenance(entry, 'node') : 'parsed'
    const node = mappedNode(entry, {
      tag,
      kind,
      local,
      provenance,
      extractor: options.extractor,
    })
    // Two raw nodes can clean up to one id; a parsed record wins over a
    // proposal and the first wins a tie, and every loser is counted.
    const existingIndex = indexById.get(node.id)
    if (existingIndex !== undefined) {
      skippedNodes += 1
      if (skippedIds.length < MAX_REPORTED_DROPPED) skippedIds.push(node.id)
      const existing = nodes[existingIndex]
      if (existing !== undefined && existing.provenance !== 'parsed' && provenance === 'parsed') {
        nodes[existingIndex] = node
        byId.set(node.id, node)
      }
      // An edge to the losing raw id still points at the node that kept the id.
      const kept = byId.get(node.id)
      if (kept !== undefined) byRawId.set(entry.id, kept)
      continue
    }
    indexById.set(node.id, nodes.length)
    byRawId.set(entry.id, node)
    byId.set(node.id, node)
    nodes.push(node)
  }

  const edges: Edge[] = []
  const indexByEdgeId = new Map<string, number>()
  const dropped: DroppedEdge[] = []
  let droppedEdges = 0
  let skippedEdges = 0
  for (const entry of raw.edges) {
    const source = byRawId.get(entry.source)
    const target = byRawId.get(entry.target)
    if (source === undefined || target === undefined) {
      droppedEdges += 1
      if (dropped.length < MAX_REPORTED_DROPPED) {
        const missing: string[] = []
        if (source === undefined) missing.push(entry.source)
        if (target === undefined && entry.target !== entry.source) missing.push(entry.target)
        dropped.push({
          source: entry.source,
          target: entry.target,
          relation: typeof entry.relation === 'string' ? entry.relation : null,
          missing,
        })
      }
      continue
    }
    const toolRelation = typeof entry.relation === 'string' ? entry.relation : 'references'
    const relation = sanitizeRelation(toolRelation)
    const props = propsOf(entry, ['source', 'target', 'relation'])
    if (relation !== toolRelation) props.toolRelation = toolRelation
    const edge: Edge = {
      id: `${source.id}|${relation}|${target.id}`,
      source: source.id,
      target: target.id,
      relation,
      props,
      provenance: importMode ? importProvenance(entry, 'edge') : provenanceOf(entry.confidence),
    }
    if (typeof entry.source_file === 'string' && entry.source_file !== '') {
      edge.evidence = [entry.source_file]
    }
    const existingIndex = indexByEdgeId.get(edge.id)
    if (existingIndex !== undefined) {
      skippedEdges += 1
      if (skippedIds.length < MAX_REPORTED_DROPPED) skippedIds.push(edge.id)
      const existing = edges[existingIndex]
      if (
        existing !== undefined &&
        existing.provenance !== 'parsed' &&
        edge.provenance === 'parsed'
      ) {
        edges[existingIndex] = edge
      }
      continue
    }
    indexByEdgeId.set(edge.id, edges.length)
    edges.push(edge)
  }

  nodes.sort((a, b) => a.id.localeCompare(b.id))
  edges.sort((a, b) => a.id.localeCompare(b.id))
  return {
    nodes,
    edges,
    droppedEdges,
    dropped,
    skippedNodes,
    skippedEdges,
    skippedIds,
    fileNodesWithoutPath,
    foreignTags,
  }
}

interface NodeParts {
  tag: string
  kind: string
  local: string
  provenance: Provenance
  extractor: string
}

/** One mapped node: contract fields from the raw record's attributes. */
function mappedNode(entry: RawNode, parts: NodeParts): Node {
  const node: Node = {
    id: `${parts.tag}:${parts.kind}/${parts.local}`,
    repo: parts.tag as Node['repo'],
    kind: parts.kind,
    label: typeof entry.label === 'string' && entry.label !== '' ? entry.label : parts.local,
    props: propsOf(entry, ['id', 'label']),
    provenance: parts.provenance,
    extractor: parts.extractor,
  }
  const file = typeof entry.source_file === 'string' ? entry.source_file : ''
  if (file !== '') node.file = file
  const line = lineOf(entry)
  if (line !== undefined) node.line = line
  return node
}
