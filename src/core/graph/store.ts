import { randomUUID } from 'node:crypto'
import type { BuildMetadata, Edge, Node, NodeRepo } from '../../shared/contracts.ts'
import { buildMetadataSchema, edgeSchema, nodeSchema } from '../../shared/contracts.ts'
import type { Provenance, Relation } from '../../shared/vocab.ts'
import type { SqliteDb } from './db.ts'
import { openDatabase, openReadOnlyDatabase } from './db.ts'
import type { DanglingEdge } from './errors.ts'
import { DanglingEdgesError, GraphStoreError } from './errors.ts'
import { migrate } from './migrations.ts'
import type { EdgeRow, NodeRow } from './rows.ts'
import { rowToEdge, rowToNode } from './rows.ts'

export interface BuildRecord {
  id: string
  metadata: BuildMetadata
}

export interface NodeFilter {
  repo?: NodeRepo
  kind?: string
  provenance?: Provenance
  /** Only rows that came from an import (true) or only code-only rows (false). */
  imported?: boolean
  /** Exact match on the node's cited file path. */
  file?: string
  /** Case-insensitive substring match on id, label or file. */
  q?: string
  limit?: number
  offset?: number
}

export interface NodePage {
  nodes: Node[]
  total: number
}

export type EdgeDirection = 'in' | 'out' | 'both'

export interface NeighborhoodOptions {
  /** How many hops to follow; 0 returns the node alone. Default 1. */
  depth?: number
  /** Only follow these relations when given and non-empty. */
  relations?: readonly Relation[]
}

export interface GraphStats {
  nodes: {
    total: number
    byRepo: Record<string, number>
    byKind: Record<string, number>
    byProvenance: Record<string, number>
  }
  edges: {
    total: number
    byRelation: Record<string, number>
    byProvenance: Record<string, number>
  }
}

/** Node and edge counts for one repository's share of the current build. */
export interface RepoCounts {
  nodes: number
  edges: number
}

/** `app_state` key holding the current build's id; query modules read it too. */
export const CURRENT_BUILD_KEY = 'current_build_id'

/** How many of a repository's rows came only from an import. */
export interface RepoImportCounts {
  importedNodes: number
  importedEdges: number
}

/** Which rows of a write came only from an import; everything else is code-only. */
export interface WriteGraphOptions {
  importedNodeIds?: ReadonlySet<string>
  importedEdgeIds?: ReadonlySet<string>
}
const MAX_REPORTED_DANGLING = 10
const SQL_CHUNK = 500

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}

function assertIndex(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer`)
  }
}

export interface GraphStoreOptions {
  /**
   * Open an existing database without migrating or writing: a command that
   * only reads (a dry run) leaves the file exactly as it is.
   */
  readonly?: boolean
}

/**
 * SQLite-backed graph store. Reads operate on the current build, so callers
 * set one build as current and query it without repeating its id.
 */
export class GraphStore {
  private readonly db: SqliteDb

  constructor(path: string, options: GraphStoreOptions = {}) {
    this.db = options.readonly === true ? openReadOnlyDatabase(path) : openDatabase(path)
    if (options.readonly === true) return
    try {
      migrate(this.db)
    } catch (error) {
      // A corrupt database must not leave the handle open (Windows locks it).
      this.db.close()
      throw error
    }
  }

  close(): void {
    this.db.close()
  }

  /** The open database handle, for read-only query modules such as queries.ts. */
  get database(): SqliteDb {
    return this.db
  }

  createBuild(meta: BuildMetadata): BuildRecord {
    const metadata = buildMetadataSchema.parse(meta)
    const id = randomUUID()
    this.db
      .prepare('INSERT INTO builds (id, metadata, created_at) VALUES (?, ?, ?)')
      .run(id, JSON.stringify(metadata), new Date().toISOString())
    return { id, metadata }
  }

  setCurrentBuild(buildId: string): void {
    const row = this.db.prepare('SELECT 1 AS ok FROM builds WHERE id = ?').get(buildId)
    if (row === undefined) throw new GraphStoreError(`Unknown build: ${buildId}`)
    this.db
      .prepare(
        `INSERT INTO app_state (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(CURRENT_BUILD_KEY, buildId)
  }

  currentBuild(): BuildRecord | null {
    const row = this.db
      .prepare(
        `SELECT b.id AS id, b.metadata AS metadata
         FROM app_state a JOIN builds b ON b.id = a.value
         WHERE a.key = ?`,
      )
      .get(CURRENT_BUILD_KEY) as { id: string; metadata: string } | undefined
    if (row === undefined) return null
    return { id: row.id, metadata: JSON.parse(row.metadata) as BuildMetadata }
  }

  /** Every stored build, oldest first. */
  listBuilds(): BuildRecord[] {
    const rows = this.db.prepare('SELECT id, metadata FROM builds ORDER BY rowid ASC').all() as {
      id: string
      metadata: string
    }[]
    return rows.map((row) => ({ id: row.id, metadata: JSON.parse(row.metadata) as BuildMetadata }))
  }

  /**
   * Delete a build and its graph. The current build cannot be deleted: set a
   * newer build as current first, so reads never point at a missing build.
   */
  deleteBuild(buildId: string): void {
    const current = this.db
      .prepare('SELECT 1 AS ok FROM app_state WHERE key = ? AND value = ?')
      .get(CURRENT_BUILD_KEY, buildId)
    if (current !== undefined)
      throw new GraphStoreError(`Cannot delete the current build: ${buildId}`)
    const result = this.db.prepare('DELETE FROM builds WHERE id = ?').run(buildId)
    if (result.changes === 0) throw new GraphStoreError(`Unknown build: ${buildId}`)
  }

  /**
   * Append a graph to a build in one transaction. Referential integrity is
   * checked first: every edge endpoint must be a node of the build, either
   * already stored or in this call. Nothing is written when it fails. Rows
   * named in `options` are marked as imported, so status can count them
   * beside the code-only ones.
   */
  writeGraph(
    buildId: string,
    nodes: readonly Node[],
    edges: readonly Edge[],
    options: WriteGraphOptions = {},
  ): void {
    const parsedNodes = nodes.map((node) => nodeSchema.parse(node))
    const parsedEdges = edges.map((edge) => edgeSchema.parse(edge))
    if (this.db.prepare('SELECT 1 AS ok FROM builds WHERE id = ?').get(buildId) === undefined) {
      throw new GraphStoreError(`Unknown build: ${buildId}`)
    }

    const write = this.db.transaction(() => {
      const stored = this.db
        .prepare('SELECT id FROM nodes WHERE build_id = ?')
        .all(buildId) as Array<{
        id: string
      }>
      const nodeIds = new Set(stored.map((row) => row.id))
      for (const node of parsedNodes) {
        if (nodeIds.has(node.id)) throw new GraphStoreError(`Duplicate node id: ${node.id}`)
        nodeIds.add(node.id)
      }
      const storedEdges = this.db
        .prepare('SELECT id FROM edges WHERE build_id = ?')
        .all(buildId) as Array<{ id: string }>
      const edgeIds = new Set(storedEdges.map((row) => row.id))

      const dangling: DanglingEdge[] = []
      let danglingTotal = 0
      for (const edge of parsedEdges) {
        if (edgeIds.has(edge.id)) throw new GraphStoreError(`Duplicate edge id: ${edge.id}`)
        edgeIds.add(edge.id)
        const missing: string[] = []
        if (!nodeIds.has(edge.source)) missing.push(edge.source)
        if (!nodeIds.has(edge.target) && edge.target !== edge.source) missing.push(edge.target)
        if (missing.length > 0) {
          danglingTotal += 1
          if (dangling.length < MAX_REPORTED_DANGLING) {
            dangling.push({ edgeId: edge.id, source: edge.source, target: edge.target, missing })
          }
        }
      }
      if (danglingTotal > 0) throw new DanglingEdgesError(dangling, danglingTotal)

      const insertNode = this.db.prepare(
        `INSERT INTO nodes (build_id, id, repo, kind, label, file, line, props, provenance, extractor, imported)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const node of parsedNodes) {
        insertNode.run(
          buildId,
          node.id,
          node.repo,
          node.kind,
          node.label,
          node.file ?? null,
          node.line ?? null,
          JSON.stringify(node.props),
          node.provenance,
          node.extractor,
          options.importedNodeIds?.has(node.id) === true ? 1 : 0,
        )
      }

      const insertEdge = this.db.prepare(
        `INSERT INTO edges (build_id, id, source, target, relation, props, provenance, confidence, evidence, imported)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const edge of parsedEdges) {
        insertEdge.run(
          buildId,
          edge.id,
          edge.source,
          edge.target,
          edge.relation,
          JSON.stringify(edge.props),
          edge.provenance,
          edge.confidence ?? null,
          edge.evidence === undefined ? null : JSON.stringify(edge.evidence),
          options.importedEdgeIds?.has(edge.id) === true ? 1 : 0,
        )
      }
    })
    write()
  }

  listNodes(filter: NodeFilter = {}): NodePage {
    const buildId = this.requireCurrentBuildId()
    const conditions = ['build_id = @buildId']
    const params: Record<string, string | number> = { buildId }
    if (filter.repo !== undefined) {
      conditions.push('repo = @repo')
      params.repo = filter.repo
    }
    if (filter.kind !== undefined) {
      conditions.push('kind = @kind')
      params.kind = filter.kind
    }
    if (filter.provenance !== undefined) {
      conditions.push('provenance = @provenance')
      params.provenance = filter.provenance
    }
    if (filter.imported !== undefined) {
      conditions.push('imported = @imported')
      params.imported = filter.imported ? 1 : 0
    }
    if (filter.file !== undefined) {
      conditions.push('file = @file')
      params.file = filter.file
    }
    if (filter.q !== undefined && filter.q !== '') {
      conditions.push(
        "(label LIKE @q ESCAPE '\\' OR file LIKE @q ESCAPE '\\' OR id LIKE @q ESCAPE '\\')",
      )
      params.q = `%${escapeLike(filter.q)}%`
    }
    if (filter.limit !== undefined) assertIndex('limit', filter.limit)
    if (filter.offset !== undefined) assertIndex('offset', filter.offset)

    const where = conditions.join(' AND ')
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS n FROM nodes WHERE ${where}`)
      .get(params) as { n: number }

    let pagination = ''
    if (filter.limit !== undefined) {
      pagination = 'LIMIT @limit OFFSET @offset'
      params.limit = filter.limit
      params.offset = filter.offset ?? 0
    } else if (filter.offset !== undefined) {
      pagination = 'LIMIT -1 OFFSET @offset'
      params.offset = filter.offset
    }

    const rows = this.db
      .prepare(`SELECT * FROM nodes WHERE ${where} ORDER BY id ASC ${pagination}`)
      .all(params) as NodeRow[]
    return { nodes: rows.map(rowToNode), total: totalRow.n }
  }

  /** Nodes for the given ids, in first-occurrence order, skipping unknown ids. */
  getNodes(ids: readonly string[]): Node[] {
    if (ids.length === 0) return []
    const buildId = this.requireCurrentBuildId()
    const unique = [...new Set(ids)]
    const found = new Map<string, Node>()
    for (let start = 0; start < unique.length; start += SQL_CHUNK) {
      const chunk = unique.slice(start, start + SQL_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = this.db
        .prepare(`SELECT * FROM nodes WHERE build_id = ? AND id IN (${placeholders})`)
        .all(buildId, ...chunk) as NodeRow[]
      for (const row of rows) found.set(row.id, rowToNode(row))
    }
    return unique.map((id) => found.get(id)).filter((node): node is Node => node !== undefined)
  }

  getEdgesOf(nodeId: string, direction: EdgeDirection = 'both'): Edge[] {
    const buildId = this.requireCurrentBuildId()
    if (direction === 'both') {
      // Two indexed arms unioned (ticket 125): the single OR form cannot use
      // either edge index and scans the build's whole edges table to answer
      // for one hub (measured 461 ms on the live build, where the union of
      // the source and target probes takes 19 ms). UNION collapses a
      // self-loop, which both arms return, to the one row the OR returned.
      const rows = this.db
        .prepare(
          `SELECT * FROM (
             SELECT * FROM edges INDEXED BY edges_by_source WHERE build_id = ? AND source = ?
             UNION
             SELECT * FROM edges INDEXED BY edges_by_target WHERE build_id = ? AND target = ?
           ) ORDER BY id ASC`,
        )
        .all(buildId, nodeId, buildId, nodeId) as EdgeRow[]
      return rows.map(rowToEdge)
    }
    const condition = direction === 'out' ? 'source = ?' : 'target = ?'
    const rows = this.db
      .prepare(`SELECT * FROM edges WHERE build_id = ? AND ${condition} ORDER BY id ASC`)
      .all(buildId, nodeId) as EdgeRow[]
    return rows.map(rowToEdge)
  }

  getNeighborhood(
    nodeId: string,
    options: NeighborhoodOptions = {},
  ): { nodes: Node[]; edges: Edge[] } {
    const depth = options.depth ?? 1
    assertIndex('depth', depth)
    const relations = options.relations
    const seen = new Set<string>([nodeId])
    const edges = new Map<string, Edge>()
    let frontier = [nodeId]
    for (let level = 0; level < depth && frontier.length > 0; level += 1) {
      const next: string[] = []
      for (const id of frontier) {
        for (const edge of this.getEdgesOf(id, 'both')) {
          if (
            relations !== undefined &&
            relations.length > 0 &&
            !(relations as readonly string[]).includes(edge.relation)
          ) {
            continue
          }
          edges.set(edge.id, edge)
          for (const endpoint of [edge.source, edge.target]) {
            if (!seen.has(endpoint)) {
              seen.add(endpoint)
              next.push(endpoint)
            }
          }
        }
      }
      frontier = next
    }
    const edgeList = [...edges.values()].sort((a, b) => a.id.localeCompare(b.id))
    return { nodes: this.getNodes([...seen].sort()), edges: edgeList }
  }

  stats(): GraphStats {
    const buildId = this.requireCurrentBuildId()
    const total = (table: 'nodes' | 'edges'): number => {
      const row = this.db
        .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE build_id = ?`)
        .get(buildId) as { n: number }
      return row.n
    }
    const countBy = (table: 'nodes' | 'edges', column: string): Record<string, number> => {
      const rows = this.db
        .prepare(
          `SELECT ${column} AS key, COUNT(*) AS n FROM ${table}
           WHERE build_id = ? GROUP BY ${column} ORDER BY ${column}`,
        )
        .all(buildId) as Array<{ key: string; n: number }>
      return Object.fromEntries(rows.map((row) => [row.key, row.n]))
    }
    return {
      nodes: {
        total: total('nodes'),
        byRepo: countBy('nodes', 'repo'),
        byKind: countBy('nodes', 'kind'),
        byProvenance: countBy('nodes', 'provenance'),
      },
      edges: {
        total: total('edges'),
        byRelation: countBy('edges', 'relation'),
        byProvenance: countBy('edges', 'provenance'),
      },
    }
  }

  /**
   * Node and edge counts per repository in the current build, summed from
   * countsByExtractor. An edge counts for the repository of its source node,
   * so a cross-repo edge is attributed once, to where it starts.
   */
  countsByRepo(): Record<string, RepoCounts> {
    const counts: Record<string, RepoCounts> = {}
    for (const [repo, byExtractor] of Object.entries(this.countsByExtractor())) {
      const total: RepoCounts = { nodes: 0, edges: 0 }
      for (const repoCounts of Object.values(byExtractor)) {
        total.nodes += repoCounts.nodes
        total.edges += repoCounts.edges
      }
      counts[repo] = total
    }
    return counts
  }

  /**
   * Node and edge counts per repository and extractor in the current build,
   * ordered by repository then extractor so the JSON key order is stable. An
   * edge belongs to the extractor of its source node.
   */
  countsByExtractor(): Record<string, Record<string, RepoCounts>> {
    const buildId = this.requireCurrentBuildId()
    const counts: Record<string, Record<string, RepoCounts>> = {}
    const entry = (repo: string, extractor: string): RepoCounts => {
      let byExtractor = counts[repo]
      if (byExtractor === undefined) {
        byExtractor = {}
        counts[repo] = byExtractor
      }
      let repoCounts = byExtractor[extractor]
      if (repoCounts === undefined) {
        repoCounts = { nodes: 0, edges: 0 }
        byExtractor[extractor] = repoCounts
      }
      return repoCounts
    }
    const nodeRows = this.db
      .prepare(
        `SELECT repo, extractor, COUNT(*) AS n FROM nodes WHERE build_id = ?
         GROUP BY repo, extractor ORDER BY repo, extractor`,
      )
      .all(buildId) as Array<{ repo: string; extractor: string; n: number }>
    for (const row of nodeRows) entry(row.repo, row.extractor).nodes = row.n
    const edgeRows = this.db
      .prepare(
        `SELECT n.repo AS repo, n.extractor AS extractor, COUNT(*) AS n
         FROM edges e JOIN nodes n ON n.build_id = e.build_id AND n.id = e.source
         WHERE e.build_id = ? GROUP BY n.repo, n.extractor ORDER BY n.repo, n.extractor`,
      )
      .all(buildId) as Array<{ repo: string; extractor: string; n: number }>
    for (const row of edgeRows) entry(row.repo, row.extractor).edges = row.n
    return counts
  }

  /**
   * Imported node and edge counts per repository in the current build, beside
   * the totals in countsByRepo. An imported edge is attributed like any other,
   * to the repository of its source node.
   */
  importedCountsByRepo(): Record<string, RepoImportCounts> {
    const counts: Record<string, RepoImportCounts> = {}
    const entry = (repo: string): RepoImportCounts => {
      const existing = counts[repo]
      if (existing !== undefined) return existing
      const created: RepoImportCounts = { importedNodes: 0, importedEdges: 0 }
      counts[repo] = created
      return created
    }
    for (const row of this.countByRepo('nodes', true)) entry(row.repo).importedNodes = row.n
    for (const row of this.countByRepo('edges', true)) entry(row.repo).importedEdges = row.n
    return counts
  }

  /**
   * Per-repository row counts of one table in the current build, optionally
   * only the rows an import contributed. An edge is attributed to the
   * repository of its source node, like countsByRepo.
   */
  private countByRepo(
    table: 'nodes' | 'edges',
    importedOnly: boolean,
  ): Array<{ repo: string; n: number }> {
    const buildId = this.requireCurrentBuildId()
    if (table === 'nodes') {
      const imported = importedOnly ? ' AND imported = 1' : ''
      return this.db
        .prepare(
          `SELECT repo, COUNT(*) AS n FROM nodes WHERE build_id = ?${imported} GROUP BY repo`,
        )
        .all(buildId) as Array<{ repo: string; n: number }>
    }
    const imported = importedOnly ? ' AND e.imported = 1' : ''
    return this.db
      .prepare(
        `SELECT n.repo AS repo, COUNT(*) AS n
         FROM edges e JOIN nodes n ON n.build_id = e.build_id AND n.id = e.source
         WHERE e.build_id = ?${imported} GROUP BY n.repo`,
      )
      .all(buildId) as Array<{ repo: string; n: number }>
  }

  private requireCurrentBuildId(): string {
    const row = this.db
      .prepare('SELECT value FROM app_state WHERE key = ?')
      .get(CURRENT_BUILD_KEY) as { value: string } | undefined
    if (row === undefined) throw new GraphStoreError('No current build; call setCurrentBuild first')
    return row.value
  }
}
