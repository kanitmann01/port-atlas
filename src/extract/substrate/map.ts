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
})

export type RawNode = z.infer<typeof rawNodeSchema>
export type RawEdge = z.infer<typeof rawEdgeSchema>

export interface RawGraph {
  nodes: RawNode[]
  edges: RawEdge[]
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
  return {
    nodes: parsed.data.nodes,
    edges: [...(parsed.data.edges ?? []), ...(parsed.data.links ?? [])],
  }
}

export interface MapOptions {
  /** Repository names the substrate graphs may carry as tags. */
  repos: readonly string[]
  extractor: string
}

export interface MappedGraph {
  nodes: Node[]
  edges: Edge[]
  /** Edges left out because one endpoint was not a mapped node. */
  droppedEdges: number
  /** Nodes left out because no repository matched their tag or their id was taken. */
  skippedNodes: number
  /** File nodes with no usable source path, which kept the tool's key. */
  fileNodesWithoutPath: number
}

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
  const takenIds = new Set<string>()
  let skippedNodes = 0
  let fileNodesWithoutPath = 0

  for (const entry of raw.nodes) {
    const tag = tagOf(entry)
    const parsedRepo = tag === null ? null : nodeRepoSchema.safeParse(tag)
    if (
      tag === null ||
      parsedRepo === null ||
      !parsedRepo.success ||
      !options.repos.includes(tag)
    ) {
      skippedNodes += 1
      continue
    }
    const kind = kindOf(entry)
    const file = typeof entry.source_file === 'string' ? entry.source_file : ''
    let local = sanitizeLocal(localIdOf(entry), entry.id)
    if (kind === 'File') {
      // A file's key is its path, so index.ts and index.css never share an id.
      if (file.trim() !== '') local = sanitizeLocal(file, entry.id)
      else fileNodesWithoutPath += 1
    }
    const label = typeof entry.label === 'string' && entry.label !== '' ? entry.label : local
    const id = `${tag}:${kind}/${local}`
    // Two raw nodes can clean up to one id; the first wins and the rest are counted.
    if (takenIds.has(id)) {
      skippedNodes += 1
      continue
    }
    takenIds.add(id)
    const node: Node = {
      id,
      repo: parsedRepo.data,
      kind,
      label,
      props: propsOf(entry, ['id', 'label']),
      provenance: 'parsed',
      extractor: options.extractor,
    }
    if (file !== '') node.file = file
    const line = lineOf(entry)
    if (line !== undefined) node.line = line
    byRawId.set(entry.id, node)
    nodes.push(node)
  }

  const edges: Edge[] = []
  const seen = new Set<string>()
  let droppedEdges = 0
  for (const entry of raw.edges) {
    const source = byRawId.get(entry.source)
    const target = byRawId.get(entry.target)
    if (source === undefined || target === undefined) {
      droppedEdges += 1
      continue
    }
    const toolRelation = typeof entry.relation === 'string' ? entry.relation : 'references'
    const relation = sanitizeRelation(toolRelation)
    const id = `${source.id}|${relation}|${target.id}`
    if (seen.has(id)) continue
    seen.add(id)
    const props = propsOf(entry, ['source', 'target', 'relation'])
    if (relation !== toolRelation) props.toolRelation = toolRelation
    const edge: Edge = {
      id,
      source: source.id,
      target: target.id,
      relation,
      props,
      provenance: provenanceOf(entry.confidence),
    }
    if (typeof entry.source_file === 'string' && entry.source_file !== '') {
      edge.evidence = [entry.source_file]
    }
    edges.push(edge)
  }

  nodes.sort((a, b) => a.id.localeCompare(b.id))
  edges.sort((a, b) => a.id.localeCompare(b.id))
  return { nodes, edges, droppedEdges, skippedNodes, fileNodesWithoutPath }
}
