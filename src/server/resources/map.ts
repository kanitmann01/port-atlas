import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Hono } from 'hono'
import {
  registryProofAssessment,
  registryProofContextForItems,
} from '../../core/board/registry-blockers.ts'
import { AtlasError } from '../../core/errors.ts'
import { EventLog } from '../../core/events/log.ts'
import { GraphStore } from '../../core/graph/store.ts'
import { isValidationWorkspace } from '../../core/identity/store.ts'
import { featureCoverage, loadFeatures } from '../../core/registry/features.ts'
import { loadFlows } from '../../core/registry/flows.ts'
import { loadPortItems } from '../../core/registry/items.ts'
import { effectiveDecision, recordedDecisions } from '../../core/review/queue.ts'
import { deriveStatus } from '../../core/status/engine.ts'
import { DB_FILE, type Workspace } from '../../core/workspace/config.ts'
import { stepIdOf } from '../../extract/flows/records.ts'
import type { DocumentedFlow } from '../../extract/flows/shapes.ts'
import type { NodeRepo } from '../../shared/contracts.ts'
import { parseNodeId } from '../../shared/ids.ts'
import { genericProposalSchema, mappingContentSchema, proposalKey } from '../../shared/proposal.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { buildPins } from '../graph-facts.ts'
import { failWithCode } from '../security.ts'

const DEFAULT_LIMIT = 100
const MAX_LIMIT = 500
const SQL_CHUNK = 400
const DETAIL_GROUP_EDGE_CAP = 50
const ANCESTOR_MAX_DEPTH = 6
/** Caps on the proposal-store read behind proposed canvas edges (ticket #18). */
const PROPOSED_PROPOSAL_FILE_CAP = 200
const PROPOSED_EDGE_CAP = 500

/** The four map tiers in tier order, as they ride on nodes, edges and props. */
export const MAP_TIERS = ['tier0', 'tier1', 'tier2', 'tier3'] as const
export type MapTier = (typeof MAP_TIERS)[number]

const TIER2_KINDS = ['function', 'class', 'unknown'] as const
const DRILL_RELATIONS = ['contains', 'triggers'] as const

type Store = GraphStore
type Db = Store['database']

/**
 * The map resource's cached graph store (ticket 122 rework): one opened
 * store per database file, reused across requests so its page cache stays
 * warm. The cache key is the db path, the current build id and a stamp of
 * the db and wal files (size plus mtime): a new build, an appended build or
 * a different workspace misses the key, the superseded store is closed, and
 * a fresh one opens, so a new build never serves stale rows. A cached
 * connection reads committed data, so a build job writing through its own
 * connection is visible as soon as the stamp or build id moves. The server
 * close path calls closeCachedMapStore.
 */
interface CachedMapStore {
  path: string
  key: string
  store: Store
  stamp: string
}

let cachedMapStore: CachedMapStore | null = null

/** Close the cached map store, if any. Called by the server close path. */
export function closeCachedMapStore(): void {
  cachedMapStore?.store.close()
  cachedMapStore = null
}

/** The stamp of one file as size:mtime, or a dash when it does not exist. */
function fileStamp(path: string): string {
  try {
    const stat = statSync(path)
    return `${stat.size}:${stat.mtimeMs}`
  } catch {
    return '-'
  }
}

/** The combined db-plus-wal stamp for one database path. */
function dbStamp(path: string): string {
  return `${fileStamp(path)}|${fileStamp(`${path}-wal`)}`
}

/**
 * The graph store for the map routes: the cached one when its key still
 * matches (same path, same current build, same file stamp), otherwise a
 * fresh open after closing the superseded store. Null when no database file
 * exists yet, exactly like the per-request open it replaces.
 */
function mapStore(workspace: Workspace): CachedMapStore | null {
  const path = join(workspace.cacheDir, DB_FILE)
  if (!existsSync(path)) {
    closeCachedMapStore()
    return null
  }
  if (cachedMapStore !== null && cachedMapStore.path === path) {
    const buildId = cachedMapStore.store.currentBuild()?.id ?? 'none'
    const stamp = dbStamp(path)
    const key = `${path}|${buildId}|${stamp}`
    if (key === cachedMapStore.key) return { ...cachedMapStore, stamp }
    closeCachedMapStore()
  } else {
    closeCachedMapStore()
  }
  const store = new GraphStore(path)
  const buildId = store.currentBuild()?.id ?? 'none'
  const stamp = dbStamp(path)
  cachedMapStore = { path, key: `${path}|${buildId}|${stamp}`, store, stamp }
  return cachedMapStore
}

interface RowNode {
  id: string
  repo: string
  kind: string
  label: string
  file?: string | null
  line?: number | null
  props: Record<string, unknown>
  provenance: string
  extractor: string
}

/**
 * The tiers one node belongs to, from the facts the graph carries: Tier 0 by
 * capability nodes (kind or tier prop), Tier 1 when the node is an endpoint
 * of a tier1 edge, Tier 2 by symbol and module nodes with a tier2Kind
 * classification, Tier 3 by data point nodes.
 */
function tiersOfNode(
  node: { id: string; kind: string; props: Record<string, unknown> },
  hasTier1Edge: boolean,
): MapTier[] {
  const found = new Set<MapTier>()
  if (node.kind === 'Capability' || node.props.tier === 'tier0') found.add('tier0')
  if (hasTier1Edge) found.add('tier1')
  if (
    (node.kind === 'Symbol' || node.kind === 'Module') &&
    typeof node.props.tier2Kind === 'string' &&
    (TIER2_KINDS as readonly string[]).includes(node.props.tier2Kind)
  ) {
    found.add('tier2')
  }
  if (node.kind === 'DataPoint' || node.props.tier === 'tier3') found.add('tier3')
  return MAP_TIERS.filter((tier) => found.has(tier))
}

/** Tier facts for the returned rows only: one tier1-endpoint query per chunk of ids. */
function tiersByNodeId(db: Db, buildId: string, nodes: readonly RowNode[]): Map<string, MapTier[]> {
  const result = new Map<string, MapTier[]>()
  const tier1Endpoints = new Set<string>()
  const ids = nodes.map((node) => node.id)
  for (let start = 0; start < ids.length; start += SQL_CHUNK) {
    const chunk = ids.slice(start, start + SQL_CHUNK)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = db
      .prepare(
        `SELECT source AS id FROM edges INDEXED BY edges_by_source
         WHERE build_id = ? AND json_extract(props, '$.tier') = 'tier1' AND source IN (${placeholders})
         UNION
         SELECT target AS id FROM edges INDEXED BY edges_by_target
         WHERE build_id = ? AND json_extract(props, '$.tier') = 'tier1' AND target IN (${placeholders})`,
      )
      .all(buildId, ...chunk, buildId, ...chunk) as Array<{ id: string }>
    for (const row of rows) tier1Endpoints.add(row.id)
  }
  for (const node of nodes) result.set(node.id, tiersOfNode(node, tier1Endpoints.has(node.id)))
  return result
}

interface FacetCache {
  key: string
  tiers: Array<{ value: string; count: number }>
  kinds: Array<{ value: string; count: number }>
  repositories: Array<{ value: string; count: number }>
  folders: Array<{ value: string; count: number }>
  graphTotal: number
  /** Distinct endpoints of tier1 edges, cached so the tier1 filter never rescans edges. */
  tier1Ids: string[]
}

/**
 * Whole-build facet counts, cached across requests on the build id plus the
 * db file stamp (size and mtime of the db and wal files): a new build or
 * any append to the current one moves the stamp and misses the cache, and a
 * hit needs no count queries at all. Tier counts are SQL aggregates, never
 * a per-node scan in memory: Tier 2 counts are grouped by tier2Kind as
 * `tier2:function`, `tier2:class` and `tier2:unknown` beside the parent
 * `tier2` count, and Tier 1 counts distinct tier1-edge endpoints.
 */
let facetCache: FacetCache | null = null

function countWhere(db: Db, sql: string, buildId: string): number {
  const row = db.prepare(sql).get(buildId) as { n: number }
  return row.n
}

function facetsForBuild(store: Store, buildId: string, stamp: string): FacetCache {
  const db = store.database
  const key = `${buildId}|${stamp}`
  if (facetCache !== null && facetCache.key === key) return facetCache
  const byColumn = (column: string): Array<{ value: string; count: number }> => {
    const rows = db
      .prepare(
        `SELECT ${column} AS value, COUNT(*) AS count FROM nodes
         WHERE build_id = ? GROUP BY ${column} ORDER BY ${column}`,
      )
      .all(buildId) as Array<{ value: string; count: number }>
    return rows.map((row) => ({ value: row.value, count: row.count }))
  }
  // Disjoint indexed arms: the kind index count plus the tier-expression
  // index count of the rest, instead of one scan evaluating json per row.
  const tier0 =
    countWhere(
      db,
      `SELECT COUNT(*) AS n FROM nodes WHERE build_id = ? AND kind = 'Capability'`,
      buildId,
    ) +
    countWhere(
      db,
      `SELECT COUNT(*) AS n FROM nodes
       WHERE build_id = ? AND kind <> 'Capability' AND json_extract(props, '$.tier') = 'tier0'`,
      buildId,
    )
  const tier3 =
    countWhere(
      db,
      `SELECT COUNT(*) AS n FROM nodes WHERE build_id = ? AND kind = 'DataPoint'`,
      buildId,
    ) +
    countWhere(
      db,
      `SELECT COUNT(*) AS n FROM nodes
       WHERE build_id = ? AND kind <> 'DataPoint' AND json_extract(props, '$.tier') = 'tier3'`,
      buildId,
    )
  const tier1Rows = db
    .prepare(
      `SELECT source AS id FROM edges INDEXED BY edges_by_tier_expr WHERE build_id = ? AND json_extract(props, '$.tier') = 'tier1'
       UNION
       SELECT target AS id FROM edges INDEXED BY edges_by_tier_expr WHERE build_id = ? AND json_extract(props, '$.tier') = 'tier1'`,
    )
    .all(buildId, buildId) as Array<{ id: string }>
  const tier1Ids = tier1Rows.map((row) => row.id)
  const tier1 = tier1Ids.length
  const tier2Rows = db
    .prepare(
      `SELECT json_extract(props, '$.tier2Kind') AS value, COUNT(*) AS count FROM nodes
       WHERE build_id = ? AND kind IN ('Symbol', 'Module')
         AND json_extract(props, '$.tier2Kind') IN ('function', 'class', 'unknown')
       GROUP BY value ORDER BY value`,
    )
    .all(buildId) as Array<{ value: string; count: number }>
  const tiers: Array<{ value: string; count: number }> = []
  if (tier0 > 0) tiers.push({ value: 'tier0', count: tier0 })
  if (tier1 > 0) tiers.push({ value: 'tier1', count: tier1 })
  const tier2Total = tier2Rows.reduce((total, row) => total + row.count, 0)
  if (tier2Total > 0) tiers.push({ value: 'tier2', count: tier2Total })
  for (const row of tier2Rows) tiers.push({ value: `tier2:${row.value}`, count: row.count })
  if (tier3 > 0) tiers.push({ value: 'tier3', count: tier3 })
  const folderRows = db
    .prepare(
      `SELECT CASE
         WHEN file IS NULL OR file = '' OR instr(file, '/') = 0 THEN '(root)'
         ELSE substr(file, 1, instr(file, '/') - 1)
       END AS value, COUNT(*) AS count
       FROM nodes WHERE build_id = ? AND kind = 'File'
       GROUP BY value ORDER BY value`,
    )
    .all(buildId) as Array<{ value: string; count: number }>
  const kinds = byColumn('kind')
  facetCache = {
    key,
    tiers,
    kinds,
    repositories: byColumn('repo'),
    folders: folderRows.map((row) => ({ value: row.value, count: row.count })),
    // The graph total is the kind counts summed (ticket 125): the same
    // number the separate COUNT scan returned, without rescanning the
    // build on a cold facet fill.
    graphTotal: kinds.reduce((total, row) => total + row.count, 0),
    tier1Ids,
  }
  return facetCache
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}

/**
 * The SQL condition for one tier filter value, over a nodes alias `n`, or
 * `1 = 0` for a value no node can match (an unknown tier, like an unknown
 * kind). The tier1 arm matches the facet cache's endpoint ids, so the
 * filter stays in the database with the paging and never rescans edges.
 */
function tierCondition(
  tier: string,
  params: Record<string, string | number>,
  tier1Ids: readonly string[],
): string {
  if (tier === 'tier0') {
    // Two indexed arms unioned, so the planner never scans every node's props.
    // The arm indexes are forced (ticket 125): unhinted, the planner merges
    // both arms in primary-key order over the whole build to satisfy the
    // page ordering (measured 957 ms for 15 rows on the live build), where
    // the kind and tier-expression indexes answer in 1 ms.
    return `n.id IN (
      SELECT id FROM nodes INDEXED BY nodes_by_kind WHERE build_id = @buildId AND kind = 'Capability'
      UNION
      SELECT id FROM nodes INDEXED BY nodes_by_tier_expr WHERE build_id = @buildId AND json_extract(props, '$.tier') = 'tier0')`
  }
  if (tier === 'tier3') {
    return `(n.kind = 'DataPoint' OR json_extract(n.props, '$.tier') = 'tier3')`
  }
  if (tier === 'tier2') {
    return `n.id IN (
      SELECT id FROM nodes WHERE build_id = @buildId AND kind IN ('Symbol', 'Module')
        AND json_extract(props, '$.tier2Kind') IN ('function', 'class', 'unknown'))`
  }
  if (tier.startsWith('tier2:')) {
    const subclass = tier.slice('tier2:'.length)
    if (!(TIER2_KINDS as readonly string[]).includes(subclass)) return '1 = 0'
    return `n.id IN (
      SELECT id FROM nodes WHERE build_id = @buildId AND kind IN ('Symbol', 'Module')
        AND json_extract(props, '$.tier2Kind') = '${subclass}')`
  }
  if (tier === 'tier1') {
    // The cached endpoint ids (see facetsForBuild), chunked under the variable limit.
    if (tier1Ids.length === 0) return '1 = 0'
    const groups: string[] = []
    for (let start = 0; start < tier1Ids.length; start += SQL_CHUNK) {
      const chunk = tier1Ids.slice(start, start + SQL_CHUNK)
      const names = chunk.map((unused, index) => {
        const name = `tier1Id${start + index}`
        params[name] = unused
        return `@${name}`
      })
      groups.push(`n.id IN (${names.join(', ')})`)
    }
    return `(${groups.join(' OR ')})`
  }
  return '1 = 0'
}

interface ListFilters {
  repo?: string | undefined
  kind?: string | undefined
  q?: string | undefined
  tier?: string | undefined
  folder?: string | undefined
}

/** The folder condition over a nodes alias `n`: files whose first path segment is the folder. */
function folderCondition(folder: string): string {
  if (folder === '(root)') return `(n.file IS NULL OR n.file = '' OR instr(n.file, '/') = 0)`
  return `(instr(n.file, '/') > 0 AND substr(n.file, 1, instr(n.file, '/') - 1) = @folder)`
}

/**
 * Which nodes one page holds, as SQL over a nodes alias `n`: the plain
 * repo, kind, search, tier and folder conditions the list route shares.
 */
function nodeConditions(
  filters: ListFilters,
  params: Record<string, string | number>,
  tier1Ids: readonly string[],
): string[] {
  const conditions: string[] = []
  if (filters.repo !== undefined && filters.repo !== '') {
    conditions.push('n.repo = @repo')
    params.repo = filters.repo
  }
  if (filters.kind !== undefined && filters.kind !== '') {
    conditions.push('n.kind = @kind')
    params.kind = filters.kind
  }
  if (filters.q !== undefined && filters.q !== '') {
    conditions.push(
      `(n.label LIKE @q ESCAPE '\\' OR n.file LIKE @q ESCAPE '\\' OR n.id LIKE @q ESCAPE '\\')`,
    )
    params.q = `%${escapeLike(filters.q)}%`
  }
  if (filters.tier !== undefined && filters.tier !== '') {
    conditions.push(tierCondition(filters.tier, params, tier1Ids))
  }
  if (filters.folder !== undefined && filters.folder !== '') {
    conditions.push(folderCondition(filters.folder))
    if (filters.folder !== '(root)') params.folder = filters.folder
  }
  return conditions
}

interface NodePageRows {
  nodes: RowNode[]
  total: number
}

function parseRow(row: RowNode): RowNode {
  return {
    ...row,
    props: JSON.parse(row.props as unknown as string) as Record<string, unknown>,
  }
}

const NODE_COLUMNS =
  'n.id, n.repo, n.kind, n.label, n.file, n.line, n.props, n.provenance, n.extractor'

/**
 * One paged list over nodes alone (repo, kind, search, tier, folder), SQL-side.
 * The total comes from the facet cache when the caller proves it already
 * knows it (a lone tier filter, ticket 125), and a search rides one scan
 * whose window count carries the total, instead of a count scan plus a page
 * scan over the whole build (measured 390 ms for the count alone on the
 * live build, where the page itself stops after 200 matches at 39 ms).
 */
function listNodesSql(
  db: Db,
  buildId: string,
  filters: ListFilters,
  tier1Ids: readonly string[],
  limit: number,
  offset: number,
  knownTotal?: number,
): NodePageRows {
  const params: Record<string, string | number> = { buildId, limit, offset }
  const conditions = ['n.build_id = @buildId', ...nodeConditions(filters, params, tier1Ids)]
  const where = conditions.join(' AND ')
  // With a kind filter the kind index bounds the page (a repo-first plan
  // scans every source-repo row to count a handful of capabilities).
  const indexed =
    filters.kind === undefined || filters.kind === '' ? '' : ' INDEXED BY nodes_by_kind'
  const searching = filters.q !== undefined && filters.q !== ''
  if (searching && knownTotal === undefined) {
    type SearchRow = RowNode & { totalCount?: number }
    const rows = db
      .prepare(
        `SELECT ${NODE_COLUMNS}, COUNT(*) OVER () AS totalCount FROM nodes n${indexed}
         WHERE ${where} ORDER BY n.id ASC LIMIT @limit OFFSET @offset`,
      )
      .all(params) as SearchRow[]
    if (rows.length > 0) {
      const total = rows[0]?.totalCount ?? 0
      for (const row of rows) delete row.totalCount
      // Search rows are shaped exactly as the store list shaped them
      // (ticket 125): file and line ride after extractor and only when the
      // node carries them, so the answer bytes are unchanged by the scan.
      const nodes = rows.map((row) => {
        const node: RowNode = {
          id: row.id,
          repo: row.repo,
          kind: row.kind,
          label: row.label,
          props: JSON.parse(row.props as unknown as string) as Record<string, unknown>,
          provenance: row.provenance,
          extractor: row.extractor,
        }
        if (row.file !== null && row.file !== undefined) node.file = row.file
        if (row.line !== null && row.line !== undefined) node.line = row.line
        return node
      })
      return { nodes, total }
    }
    if (offset === 0 && limit > 0) return { nodes: [], total: 0 }
    // Past the end (or a zero limit) the window rode no row, so the total
    // still needs its count.
    const totalRow = db
      .prepare(`SELECT COUNT(*) AS n FROM nodes n${indexed} WHERE ${where}`)
      .get(params) as { n: number }
    return { nodes: [], total: totalRow.n }
  }
  const total =
    knownTotal ??
    (
      db.prepare(`SELECT COUNT(*) AS n FROM nodes n${indexed} WHERE ${where}`).get(params) as {
        n: number
      }
    ).n
  const rows = db
    .prepare(
      `SELECT ${NODE_COLUMNS} FROM nodes n${indexed} WHERE ${where} ORDER BY n.id ASC LIMIT @limit OFFSET @offset`,
    )
    .all(params) as RowNode[]
  return { nodes: rows.map(parseRow), total }
}

/**
 * One paged hop from a parent node: the other ends of its edges in one
 * direction (and optionally one relation), joined on the source and target
 * indexes with the same node filters as the plain list, so drill-down pages
 * page on the server instead of loading a node's whole neighbourhood.
 */
function listNeighborsSql(
  db: Db,
  buildId: string,
  parent: string,
  direction: string,
  relation: string | undefined,
  filters: ListFilters,
  tier1Ids: readonly string[],
  limit: number,
  offset: number,
): NodePageRows {
  const params: Record<string, string | number> = { buildId, parent, limit, offset }
  const relationCondition: string[] = []
  if (relation !== undefined && relation !== '') {
    relationCondition.push('e.relation = @relation')
    params.relation = relation
  }
  const nodeFilterConditions = nodeConditions(filters, params, tier1Ids)
  // The edge index is forced per arm (ticket 125): unhinted, the planner
  // answers a parent hop from the relation index and scans every contains
  // edge on the build to count a handful of neighbours (measured 210 to
  // 250 ms per query on the live build), where the source and target
  // indexes probe straight to the parent's own edges. Direction both is
  // the union of the two arms: the out arm keeps a self-loop, the in arm
  // excludes it, so every edge still contributes exactly one row, as the
  // single OR query did (a reciprocal pair still appears twice).
  const arm = (side: 'source' | 'target'): string => {
    const conditions = [
      'e.build_id = @buildId',
      side === 'source' ? 'e.source = @parent' : 'e.target = @parent AND e.source <> @parent',
      ...relationCondition,
      ...nodeFilterConditions,
    ]
    const otherSide = side === 'source' ? 'target' : 'source'
    const edgeIndex = side === 'source' ? 'edges_by_source' : 'edges_by_target'
    const join = `CROSS JOIN nodes n ON n.build_id = e.build_id AND n.id = e.${otherSide}`
    return `SELECT ${NODE_COLUMNS} FROM edges e INDEXED BY ${edgeIndex} ${join} WHERE ${conditions.join(' AND ')}`
  }
  const arms =
    direction === 'in'
      ? arm('target')
      : direction === 'both'
        ? `${arm('source')} UNION ALL ${arm('target')}`
        : arm('source')
  const totalRow = db.prepare(`SELECT COUNT(*) AS n FROM (${arms})`).get(params) as { n: number }
  const rows = db
    .prepare(`SELECT * FROM (${arms}) ORDER BY id ASC LIMIT @limit OFFSET @offset`)
    .all(params) as RowNode[]
  return { nodes: rows.map(parseRow), total: totalRow.n }
}

interface ConnectionCount {
  direction: 'in' | 'out'
  relation: string
  otherKind: string
  /** The other node's tier2Kind classification, when it carries one. */
  otherTier2Kind: string | null
  count: number
}

/**
 * The connection counts of one page of rows, from two grouped queries (one
 * per direction) over the page's ids: never a request per row. Each row
 * carries its counts grouped by direction, relation and the kind at the
 * other end.
 */
function connectionCountsFor(
  db: Db,
  buildId: string,
  nodes: readonly RowNode[],
): Map<string, ConnectionCount[]> {
  const result = new Map<string, ConnectionCount[]>()
  if (nodes.length === 0) return result
  const ids = nodes.map((node) => node.id)
  for (const direction of ['out', 'in'] as const) {
    const ownSide = direction === 'out' ? 'e.source' : 'e.target'
    const otherSide = direction === 'out' ? 'e.target' : 'e.source'
    // The edge index is forced per direction (ticket 125): unhinted, the
    // planner answers these grouped queries from the relation index and
    // scans every contains edge on the build (measured 210 to 250 ms per
    // direction for a node of degree six on the live build), where the
    // source and target indexes probe straight to the page's own edges.
    const edgeIndex = direction === 'out' ? 'edges_by_source' : 'edges_by_target'
    for (let start = 0; start < ids.length; start += SQL_CHUNK) {
      const chunk = ids.slice(start, start + SQL_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = db
        .prepare(
          `SELECT ${ownSide} AS nodeId, e.relation AS relation, n.kind AS otherKind,
                  json_extract(n.props, '$.tier2Kind') AS otherTier2Kind, COUNT(*) AS count
           FROM edges e INDEXED BY ${edgeIndex}
           JOIN nodes n ON n.build_id = e.build_id AND n.id = ${otherSide}
           WHERE e.build_id = ? AND ${ownSide} IN (${placeholders})
           GROUP BY ${ownSide}, e.relation, n.kind, otherTier2Kind`,
        )
        .all(buildId, ...chunk) as Array<{
        nodeId: string
        relation: string
        otherKind: string
        otherTier2Kind: string | null
        count: number
      }>
      for (const row of rows) {
        const list = result.get(row.nodeId) ?? []
        list.push({
          direction,
          relation: row.relation,
          otherKind: row.otherKind,
          otherTier2Kind: row.otherTier2Kind,
          count: row.count,
        })
        result.set(row.nodeId, list)
      }
    }
  }
  return result
}

interface LinkedItemRef {
  id: string
  status: string
}

/** Every node's linked port items over already-loaded items: node id to its items with lifecycle status. */
function linkedItemsFromItems(
  items: readonly ReturnType<typeof loadPortItems>[number][],
  registryDir: string,
): Map<string, LinkedItemRef[]> {
  const result = new Map<string, LinkedItemRef[]>()
  const proofContext = registryProofContextForItems(registryDir, items)
  for (const item of items) {
    const assessment = registryProofAssessment(registryDir, item)
    const ref: LinkedItemRef = {
      id: item.id,
      status: deriveStatus(item, [], assessment.blockers, {
        trustedLegacyQualification: assessment.trustedLegacyQualification,
        absorptionItems: items,
        registryProofBlockersById: proofContext.registryProofBlockersById,
        trustedLegacyQualificationById: proofContext.trustedLegacyQualificationById,
        ownerIdentityId: proofContext.ownerIdentityId,
      }).status,
    }
    for (const nodeId of item.sourceNodeIds) {
      const list = result.get(nodeId) ?? []
      list.push(ref)
      result.set(nodeId, list)
    }
  }
  return result
}

/** One discovered feature touching a node, with its coverage against the port items. */
interface FeatureRef {
  id: string
  title: string
  tier: string
  coverage: 'covered' | 'partially-covered' | 'uncovered'
  coveredNodeCount: number
  sourceNodeCount: number
}

/** The most discovered-feature refs one node carries; `featuresTotal` names the rest. */
const FEATURES_PER_NODE_CAP = 20

/**
 * The discovered features touching each page node (ticket #147), bounded by
 * construction: the features file is read once per request, coverage comes
 * from the already-loaded items, and only features intersecting the page
 * nodes are returned (at most FEATURES_PER_NODE_CAP per node, with the
 * exact total beside them). A feature touches a node when one of its
 * source nodes is the node itself, or when one of its source nodes cites
 * the node's file (resolved through one chunked lookup of the features'
 * own nodes, never a scan of the build).
 */
function featuresByNode(
  db: Db,
  buildId: string,
  registryDir: string,
  items: readonly ReturnType<typeof loadPortItems>[number][],
  nodes: readonly RowNode[],
): Map<string, { features: FeatureRef[]; total: number }> {
  const result = new Map<string, { features: FeatureRef[]; total: number }>()
  if (nodes.length === 0) return result
  const features = loadFeatures(registryDir, {
    includeValidationOnly: isValidationWorkspace(registryDir),
  })
  if (features.length === 0) return result
  const coverageById = new Map(
    featureCoverage(features, items, registryDir).map((entry) => [entry.featureId, entry]),
  )
  const filesByNodeId = new Map<string, string>()
  const featureNodeIds = [...new Set(features.flatMap((feature) => feature.sourceNodeIds))]
  for (let start = 0; start < featureNodeIds.length; start += SQL_CHUNK) {
    const chunk = featureNodeIds.slice(start, start + SQL_CHUNK)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = db
      .prepare(`SELECT id, file FROM nodes WHERE build_id = ? AND id IN (${placeholders})`)
      .all(buildId, ...chunk) as Array<{ id: string; file: string | null }>
    for (const row of rows) {
      if (row.file !== null && row.file !== '') filesByNodeId.set(row.id, row.file)
    }
  }
  const filesByFeatureId = new Map<string, ReadonlySet<string>>()
  for (const feature of features) {
    const files = new Set<string>()
    for (const nodeId of feature.sourceNodeIds) {
      const file = filesByNodeId.get(nodeId)
      if (file !== undefined) files.add(file)
    }
    filesByFeatureId.set(feature.id, files)
  }
  const ordered = [...features].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  for (const node of nodes) {
    const matched = ordered.filter(
      (feature) =>
        feature.sourceNodeIds.includes(node.id) ||
        (node.file !== undefined &&
          node.file !== null &&
          node.file !== '' &&
          (filesByFeatureId.get(feature.id)?.has(node.file) ?? false)),
    )
    const refs = matched.slice(0, FEATURES_PER_NODE_CAP).map((feature) => {
      const coverage = coverageById.get(feature.id)
      return {
        id: feature.id,
        title: feature.title,
        tier: feature.tier,
        coverage: coverage?.status ?? 'uncovered',
        coveredNodeCount: coverage?.coveredNodeIds.length ?? 0,
        sourceNodeCount: feature.sourceNodeIds.length,
      }
    })
    result.set(node.id, { features: refs, total: matched.length })
  }
  return result
}

interface CapabilityFacts {
  screens: number
  actions: number
  files: number
  counterpart: { id: string; label: string } | null
}

/**
 * The capability facts of the capability rows on one page, from grouped
 * queries over the contains and triggers hops: screens are the capability's
 * direct contains children, files those screens contain, actions those
 * screens trigger plus actions contained in those files, and the counterpart
 * is the target of its ports_to edge. Each hop below is a single-table
 * indexed query joined in this function, never a multi-edge JOIN: on the
 * live build the planner drives those from the huge contains edge set and
 * a capability page takes a minute (measured, ticket 122).
 */
function capabilityFactsFor(
  db: Db,
  buildId: string,
  nodes: readonly RowNode[],
): Map<string, CapabilityFacts> {
  const result = new Map<string, CapabilityFacts>()
  const caps = nodes.filter((node) => node.kind === 'Capability')
  if (caps.length === 0) return result
  const capIds = caps.map((cap) => cap.id)
  for (const cap of caps) {
    result.set(cap.id, { screens: 0, actions: 0, files: 0, counterpart: null })
  }
  // Each hop is one single-table indexed query joined in the caller, never a
  // multi-edge JOIN: on the live build the planner drives those from the
  // 500k-row contains edge set and a capability page takes a minute
  // (measured, ticket 122), while source-index hops take milliseconds. The
  // source index is forced here (ticket 125): unhinted, the planner answers
  // the contains hop from the relation index and scans the whole contains
  // set (measured 374 ms) to find one screen per capability.
  const edgesFrom = (fromIds: readonly string[], relation: string): Array<[string, string]> => {
    const pairs: Array<[string, string]> = []
    for (let start = 0; start < fromIds.length; start += SQL_CHUNK) {
      const chunk = fromIds.slice(start, start + SQL_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = db
        .prepare(
          `SELECT source, target FROM edges INDEXED BY edges_by_source
           WHERE build_id = ? AND source IN (${placeholders}) AND relation = ?`,
        )
        .all(buildId, ...chunk, relation) as Array<{ source: string; target: string }>
      for (const row of rows) pairs.push([row.source, row.target])
    }
    return pairs
  }
  // One hop filtered to a target kind in SQL: the unfiltered hop from a busy
  // file returns tens of thousands of symbol edges whose kinds then need a
  // lookup each (measured, ticket 122).
  const edgesToKind = (
    fromIds: readonly string[],
    relation: string,
    kind: string,
  ): Array<[string, string]> => {
    const pairs: Array<[string, string]> = []
    for (let start = 0; start < fromIds.length; start += SQL_CHUNK) {
      const chunk = fromIds.slice(start, start + SQL_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = db
        .prepare(
          `SELECT e.source, e.target FROM edges e INDEXED BY edges_by_source
           JOIN nodes n ON n.build_id = e.build_id AND n.id = e.target AND n.kind = ?
           WHERE e.build_id = ? AND e.source IN (${placeholders}) AND e.relation = ?`,
        )
        .all(kind, buildId, ...chunk, relation) as Array<{ source: string; target: string }>
      for (const row of rows) pairs.push([row.source, row.target])
    }
    return pairs
  }
  const kindOf = (wanted: ReadonlySet<string>): Map<string, string> => {
    const kinds = new Map<string, string>()
    const list = [...wanted]
    for (let start = 0; start < list.length; start += SQL_CHUNK) {
      const chunk = list.slice(start, start + SQL_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = db
        .prepare(`SELECT id, kind FROM nodes WHERE build_id = ? AND id IN (${placeholders})`)
        .all(buildId, ...chunk) as Array<{ id: string; kind: string }>
      for (const row of rows) kinds.set(row.id, row.kind)
    }
    return kinds
  }
  // Screens per capability, and the reverse map the later hops attribute by.
  const capEdges = edgesFrom(capIds, 'contains')
  const screenIds = new Set(capEdges.map(([, target]) => target))
  const capsOfScreen = new Map<string, Set<string>>()
  const screenKinds = kindOf(screenIds)
  const screensByCap = new Map<string, Set<string>>()
  for (const [capId, target] of capEdges) {
    if (screenKinds.get(target) !== 'Screen') continue
    const list = screensByCap.get(capId) ?? new Set<string>()
    list.add(target)
    screensByCap.set(capId, list)
    const owners = capsOfScreen.get(target) ?? new Set<string>()
    owners.add(capId)
    capsOfScreen.set(target, owners)
  }
  for (const [capId, screens] of screensByCap) {
    const facts = result.get(capId)
    if (facts !== undefined) facts.screens = screens.size
  }
  const onlyScreens = [...screensByCap.values()].flatMap((screens) => [...screens])
  // Files of those screens, and the reverse map for the action hop.
  const capsOfFile = new Map<string, Set<string>>()
  const filesByCap = new Map<string, Set<string>>()
  for (const [screenId, target] of edgesToKind(onlyScreens, 'contains', 'File')) {
    for (const capId of capsOfScreen.get(screenId) ?? []) {
      const list = filesByCap.get(capId) ?? new Set<string>()
      list.add(target)
      filesByCap.set(capId, list)
      const owners = capsOfFile.get(target) ?? new Set<string>()
      owners.add(capId)
      capsOfFile.set(target, owners)
    }
  }
  for (const [capId, files] of filesByCap) {
    const facts = result.get(capId)
    if (facts !== undefined) facts.files = files.size
  }
  // Actions: the distinct union of triggered-by-a-screen and contained-in-a-file.
  const triggered = edgesToKind(onlyScreens, 'triggers', 'Action')
  // Contained actions are probed from the action side: there are hundreds of
  // actions but the capability files contain tens of thousands of edges, and
  // the planner otherwise scans the contains set to find them (ticket 122).
  const actionIds = (
    db
      .prepare(`SELECT id FROM nodes WHERE build_id = ? AND kind = 'Action'`)
      .all(buildId) as Array<{ id: string }>
  ).map((row) => row.id)
  const contained: Array<[string, string]> = []
  for (let start = 0; start < actionIds.length; start += SQL_CHUNK) {
    const chunk = actionIds.slice(start, start + SQL_CHUNK)
    const placeholders = chunk.map(() => '?').join(', ')
    const rows = db
      .prepare(
        `SELECT source, target FROM edges INDEXED BY edges_by_target
         WHERE build_id = ? AND target IN (${placeholders}) AND relation = 'contains'`,
      )
      .all(buildId, ...chunk) as Array<{ source: string; target: string }>
    for (const row of rows) contained.push([row.source, row.target])
  }
  const actionsByCap = new Map<string, Set<string>>()
  const addAction = (capId: string, target: string): void => {
    const list = actionsByCap.get(capId) ?? new Set<string>()
    list.add(target)
    actionsByCap.set(capId, list)
  }
  for (const [screenId, target] of triggered) {
    for (const capId of capsOfScreen.get(screenId) ?? []) addAction(capId, target)
  }
  for (const [fileId, target] of contained) {
    for (const capId of capsOfFile.get(fileId) ?? []) addAction(capId, target)
  }
  for (const [capId, actions] of actionsByCap) {
    const facts = result.get(capId)
    if (facts !== undefined) facts.actions = actions.size
  }
  // The counterpart is the first ports_to target by id, labelled.
  const counterpartPairs = edgesFrom(capIds, 'ports_to').sort((a, b) => a[1].localeCompare(b[1]))
  const labels = new Map<string, string>()
  if (counterpartPairs.length > 0) {
    const wanted = [...new Set(counterpartPairs.map(([, target]) => target))]
    for (let start = 0; start < wanted.length; start += SQL_CHUNK) {
      const chunk = wanted.slice(start, start + SQL_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = db
        .prepare(`SELECT id, label FROM nodes WHERE build_id = ? AND id IN (${placeholders})`)
        .all(buildId, ...chunk) as Array<{ id: string; label: string }>
      for (const row of rows) labels.set(row.id, row.label)
    }
  }
  for (const [capId, target] of counterpartPairs) {
    const facts = result.get(capId)
    if (facts !== undefined && facts.counterpart === null) {
      facts.counterpart = { id: target, label: labels.get(target) ?? target }
    }
  }
  return result
}

/**
 * The capability each returned row sits under, from a level-by-level climb
 * over incoming contains and triggers edges (at most six hops): the nearest
 * Capability ancestor, or null when the row answers to none. The climb runs
 * one indexed parent query per level over the distinct frontier ids and
 * stops expanding a row once its capability is found: a recursive CTE over
 * the same hops enumerates paths and takes minutes on the live build
 * (measured, ticket 122), where this finishes in milliseconds. A capability
 * row itself reports null here; its own entry facts carry its identity.
 */
function ancestorCapabilityFor(
  db: Db,
  buildId: string,
  nodes: readonly RowNode[],
): Map<string, { id: string; label: string } | null> {
  const result = new Map<string, { id: string; label: string } | null>()
  if (nodes.length === 0) return result
  const ids = nodes.map((node) => node.id)
  for (const id of ids) result.set(id, null)
  const relations = DRILL_RELATIONS.map(() => '?').join(', ')
  const parentsOf = (frontierIds: readonly string[]): Map<string, string[]> => {
    const parents = new Map<string, string[]>()
    for (let start = 0; start < frontierIds.length; start += SQL_CHUNK) {
      const chunk = frontierIds.slice(start, start + SQL_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = db
        .prepare(
          `SELECT target, source FROM edges INDEXED BY edges_by_target
           WHERE build_id = ? AND target IN (${placeholders}) AND relation IN (${relations})`,
        )
        .all(buildId, ...chunk, ...DRILL_RELATIONS) as Array<{ target: string; source: string }>
      for (const row of rows) {
        const list = parents.get(row.target) ?? []
        list.push(row.source)
        parents.set(row.target, list)
      }
    }
    return parents
  }
  const kindsOf = (wanted: readonly string[]): Map<string, { kind: string; label: string }> => {
    const found = new Map<string, { kind: string; label: string }>()
    for (let start = 0; start < wanted.length; start += SQL_CHUNK) {
      const chunk = wanted.slice(start, start + SQL_CHUNK)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = db
        .prepare(`SELECT id, kind, label FROM nodes WHERE build_id = ? AND id IN (${placeholders})`)
        .all(buildId, ...chunk) as Array<{ id: string; kind: string; label: string }>
      for (const row of rows) found.set(row.id, { kind: row.kind, label: row.label })
    }
    return found
  }
  // A generous bound on the nodes one row's climb may visit: legitimate
  // paths (symbol to file to screen to capability) visit a few dozen, while
  // orphan module webs fan out to thousands. Rows past the bound simply
  // report no capability ancestor rather than stalling the page.
  const VISITED_BOUND = 300
  for (let start = 0; start < ids.length; start += SQL_CHUNK) {
    const chunk = ids.slice(start, start + SQL_CHUNK)
    const visited = new Map(chunk.map((id) => [id, new Set<string>([id])]))
    let frontier = new Map(chunk.map((id) => [id, new Set<string>([id])]))
    const found = new Map<string, { id: string; label: string }>()
    const exhausted = new Set<string>()
    for (let depth = 1; depth <= ANCESTOR_MAX_DEPTH; depth += 1) {
      const frontierIds = new Set<string>()
      for (const [owner, members] of frontier) {
        if (found.has(owner) || exhausted.has(owner)) continue
        for (const member of members) frontierIds.add(member)
      }
      if (frontierIds.size === 0) break
      const parents = parentsOf([...frontierIds])
      const nextByOwner = new Map<string, Set<string>>()
      const nextAll = new Set<string>()
      for (const [owner, members] of frontier) {
        if (found.has(owner) || exhausted.has(owner)) continue
        const seen = visited.get(owner) ?? new Set<string>()
        const next = new Set<string>()
        for (const member of members) {
          for (const parent of parents.get(member) ?? []) {
            if (seen.has(parent)) continue
            next.add(parent)
            nextAll.add(parent)
          }
        }
        if (seen.size + next.size > VISITED_BOUND) exhausted.add(owner)
        else nextByOwner.set(owner, next)
      }
      if (nextAll.size === 0) break
      const nextKinds = kindsOf([...nextAll])
      for (const [owner, next] of nextByOwner) {
        const seen = visited.get(owner) ?? new Set<string>()
        for (const member of next) seen.add(member)
        visited.set(owner, seen)
        const capabilities = [...next]
          .filter((member) => nextKinds.get(member)?.kind === 'Capability')
          .sort()
        const first = capabilities[0]
        if (first !== undefined) {
          found.set(owner, { id: first, label: nextKinds.get(first)?.label ?? first })
        }
      }
      frontier = nextByOwner
    }
    for (const [owner, ancestor] of found) result.set(owner, ancestor)
  }
  return result
}

function parseIndex(
  value: string | undefined,
  fallback: number,
  max: number | null,
): number | null {
  if (value === undefined || value === '') return fallback
  if (!/^\d+$/.test(value)) return null
  const parsed = Number.parseInt(value, 10)
  if (max !== null && parsed > max) return null
  return parsed
}

function parseDirection(value: string | undefined): { ok: boolean; value: string } {
  if (value === undefined || value === '' || value === 'out') return { ok: true, value: 'out' }
  if (value === 'in' || value === 'both') return { ok: true, value }
  return { ok: false, value }
}

/**
 * Attach the per-row facts one list page carries: its tiers, its connection
 * counts, its linked port items, its capability ancestor, and for capability
 * rows their screen, action and file counts with the ports-to counterpart.
 * Every fact comes from grouped queries over the page's ids, loaded once.
 */
function enrichRows(
  db: Db,
  buildId: string,
  registryDir: string,
  nodes: readonly RowNode[],
): Array<Record<string, unknown>> {
  const tiers = tiersByNodeId(db, buildId, nodes)
  const counts = connectionCountsFor(db, buildId, nodes)
  const items = loadPortItems(registryDir)
  const linked = linkedItemsFromItems(items, registryDir)
  const features = featuresByNode(db, buildId, registryDir, items, nodes)
  const ancestors = ancestorCapabilityFor(db, buildId, nodes)
  const facts = capabilityFactsFor(db, buildId, nodes)
  return nodes.map((node) => {
    const capability = facts.get(node.id)
    const touched = features.get(node.id)
    return {
      ...node,
      tiers: tiers.get(node.id) ?? [],
      connectionCounts: counts.get(node.id) ?? [],
      linkedItems: linked.get(node.id) ?? [],
      features: touched?.features ?? [],
      ...(touched !== undefined && touched.total > touched.features.length
        ? { featuresTotal: touched.total }
        : {}),
      ancestorCapability: ancestors.get(node.id) ?? null,
      ...(capability === undefined ? {} : { capability }),
    }
  })
}

interface ProposedMappingEdge {
  id: string
  source: string
  target: string
  relation: string
  tier: string
  outcome: string
}

function proposalFilesUnder(dir: string): string[] {
  if (!existsSync(dir)) return []
  const files: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...proposalFilesUnder(full))
    else if (entry.isFile() && entry.name.endsWith('.json')) files.push(full)
  }
  return files.sort()
}

/**
 * Pending cross-mapping proposal edges for the canvas (ticket #18): one
 * dashed candidate per conformance entry whose old and new pointers are
 * graph node ids, carrying the entry's outcome (all six D35 outcomes and
 * legacy `excepted` records are read through the tolerant mapping content
 * schema and labelled unchanged). Bounded by construction: only the
 * `ports_to` proposal folder is read, at most PROPOSED_PROPOSAL_FILE_CAP
 * files in path order and at most PROPOSED_EDGE_CAP edges. Decided proposals
 * never appear here: an accepted entry is drawn from the item proof instead,
 * solid with the graph.
 */
function proposedMappingEdges(workspace: Workspace): ProposedMappingEdge[] {
  const dir = join(workspace.cacheDir, 'proposals', 'ports_to')
  const files = proposalFilesUnder(dir).slice(0, PROPOSED_PROPOSAL_FILE_CAP)
  if (files.length === 0) return []
  const validationWorkspace = isValidationWorkspace(workspace.registryDir)
  const decisions = recordedDecisions(new EventLog(join(workspace.registryDir, 'events.jsonl')), {
    includeValidationOnly: validationWorkspace,
  })
  const edges: ProposedMappingEdge[] = []
  for (const path of files) {
    if (edges.length >= PROPOSED_EDGE_CAP) break
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      continue
    }
    const parsed = genericProposalSchema.safeParse(raw)
    if (!parsed.success || parsed.data.kind !== 'ports_to') continue
    if ((parsed.data.validationOnly === true) !== validationWorkspace) continue
    if (effectiveDecision(parsed.data, decisions) !== 'pending') continue
    const content = mappingContentSchema.safeParse(parsed.data.content)
    if (!content.success) continue
    for (const entry of content.data.conformance) {
      if (edges.length >= PROPOSED_EDGE_CAP) break
      if (entry.targetPointer === undefined) continue
      if (parseNodeId(entry.sourcePointer) === null) continue
      if (parseNodeId(entry.targetPointer) === null) continue
      edges.push({
        id: `proposed-${proposalKey(parsed.data.runId, parsed.data.id)}-${entry.tier}`,
        source: entry.sourcePointer,
        target: entry.targetPointer,
        relation: 'ports_to',
        tier: entry.tier,
        outcome: entry.outcome,
      })
    }
  }
  return edges
}

/** One accepted registry flow as a synthetic Flow graph row (ticket #18). */
function registryFlowNode(flow: DocumentedFlow): RowNode {
  const repo = flow.id.slice(0, flow.id.indexOf(':'))
  return {
    id: flow.id,
    repo,
    kind: 'Flow',
    label: flow.name,
    file: flow.sourceDocument.path,
    line: flow.sourceDocument.startLine,
    props: {
      kind: flow.kind,
      stepCount: flow.steps.length,
      sourceDocument: { ...flow.sourceDocument },
    },
    provenance: flow.provenance,
    extractor: 'cross-mapping',
  }
}

/** One accepted flow step as a synthetic FlowStep graph row (ticket #18). */
function registryFlowStepNode(
  flow: DocumentedFlow,
  step: DocumentedFlow['steps'][number],
): RowNode {
  const repo = flow.id.slice(0, flow.id.indexOf(':'))
  return {
    id: stepIdOf(flow.id, step.index),
    repo,
    kind: 'FlowStep',
    label: step.text,
    file: step.evidence.path,
    line: step.evidence.startLine,
    props: {
      index: step.index,
      flowId: flow.id,
      endLine: step.evidence.endLine,
      caseVariants: [],
      unknown: [],
      ...(step.itemId === undefined ? {} : { itemId: step.itemId }),
    },
    provenance: flow.provenance,
    extractor: 'cross-mapping',
  }
}

/**
 * The detail answer for one accepted registry flow or step (ticket #18), in
 * the same shape the graph detail route carries, or null when the id names
 * neither. Steps answer with no edges; the flow answers with its steps as
 * incoming step_of edges, which is all the Flows screen reads.
 */
function registryFlowDetail(registryDir: string, id: string): Record<string, unknown> | null {
  const flows = loadFlows(registryDir, {
    includeValidationOnly: isValidationWorkspace(registryDir),
  })
  const flow = flows.find((candidate) => candidate.id === id)
  if (flow !== undefined) {
    const edges = flow.steps.map((step) => ({
      id: `${stepIdOf(flow.id, step.index)}|step_of|${flow.id}`,
      relation: 'step_of',
      direction: 'in',
      other: {
        id: stepIdOf(flow.id, step.index),
        label: step.text,
        kind: 'FlowStep',
        repo: flow.id.slice(0, flow.id.indexOf(':')),
      },
    }))
    return {
      node: { ...registryFlowNode(flow), tiers: [] },
      commit: null,
      linkedItemIds: [],
      linkedItems: [],
      features: [],
      ancestorCapability: null,
      contextItem: null,
      edgeCount: edges.length,
      edgeGroups:
        edges.length === 0
          ? []
          : [
              {
                direction: 'in',
                relation: 'step_of',
                otherKind: 'FlowStep',
                tier: 'none',
                count: edges.length,
                edges,
              },
            ],
      edges,
    }
  }
  for (const candidate of flows) {
    const step = candidate.steps.find((entry) => stepIdOf(candidate.id, entry.index) === id)
    if (step !== undefined) {
      return {
        node: { ...registryFlowStepNode(candidate, step), tiers: [] },
        commit: null,
        linkedItemIds: [],
        linkedItems: [],
        features: [],
        ancestorCapability: null,
        contextItem: null,
        edgeCount: 0,
        edgeGroups: [],
        edges: [],
      }
    }
  }
  return null
}

/** Whether one registry flow matches the list route's repo and search filters. */
function flowMatchesFilters(flow: DocumentedFlow, filters: ListFilters): boolean {
  const node = registryFlowNode(flow)
  if (filters.repo !== undefined && filters.repo !== '' && node.repo !== filters.repo) return false
  if (filters.q !== undefined && filters.q !== '') {
    const haystack = `${node.label} ${node.file ?? ''} ${node.id}`.toLowerCase()
    return haystack.includes(filters.q.toLowerCase())
  }
  return true
}

/** The edges whose both ends sit in one page of nodes, for the canvas (ticket 5). */
function edgesAmongPage(
  db: Db,
  buildId: string,
  nodes: readonly RowNode[],
): Array<{ id: string; source: string; target: string; relation: string }> {
  if (nodes.length === 0) return []
  const placeholders = nodes.map(() => '?').join(', ')
  const rows = db
    .prepare(
      `SELECT id, source, target, relation FROM edges
       WHERE build_id = ? AND source IN (${placeholders}) AND target IN (${placeholders})
       ORDER BY id ASC`,
    )
    .all(buildId, ...nodes.map((node) => node.id), ...nodes.map((node) => node.id)) as Array<{
    id: string
    source: string
    target: string
    relation: string
  }>
  return rows
}

/**
 * The Port map resources:
 * - GET /api/map?repo=&kind=&tier=&q=&parent=&relation=&direction=&folder=&limit=&offset=&edges=1
 *     { nodes, total, offset, limit, graphTotal,
 *       kinds: [{ value, count }], repositories: [{ value, count }],
 *       tiers: [{ value, count }], folders: [{ value, count }],
 *       edges?: [{ id, source, target, relation }] }
 *   Paged, filtered and searched on the server; the options always describe
 *   the whole current build, so a kind no console code knows still appears.
 *   Every node carries its `tiers`, its `connectionCounts` (grouped by
 *   direction, relation and other kind, from one grouped query per page),
 *   its `linkedItems` and `ancestorCapability`, and capability rows carry
 *   `capability` facts (screens, actions, files, counterpart). `parent`
 *   pages one hop of neighbours: the other ends of the parent node's edges
 *   in `direction` (out by default), optionally one `relation`, as indexed
 *   joins with limit and offset. `folder` keeps only files whose first path
 *   segment is the folder, for the All files root. An unknown tier value
 *   matches no node, like an unknown kind. `edges=1` adds the edges whose
 *   both ends are in the returned page, so the canvas (ticket 5) draws real
 *   relations without asking for every node's detail; the page cap (500)
 *   bounds the IN lists of that one query.
 * - GET /api/map/:id
 *     { node, commit: "<pin of the node's repo>" | null,
 *       linkedItemIds: ["F-001", ...],
 *       linkedItems: [{ id, status }],
 *       ancestorCapability: { id, label } | null,
 *       contextItem: { id, status } | null,
 *       edgeCount,
 *       edgeGroups: [{ direction, relation, otherKind, tier, count,
 *                      edges: [{ id, relation, direction, other }] }],
 *       edges: [the sampled edges of every group] }
 *   Detail edges are grouped by direction, relation, other kind and the
 *   other node's first tier, with exact counts and at most 50 edges per
 *   group, so a hub node's answer stays small. `linkedItemIds` names every
 *   port item whose `sourceNodeIds` carries this node (ticket #120);
 *   `contextItem` is this node's own linked item, else its capability
 *   ancestor's, for the Part-of line on non-capability nodes.
 */
export function mapResource(app: Hono, context: ResourceContext): void {
  app.get('/api/map', (c) => {
    const limit = parseIndex(c.req.query('limit'), DEFAULT_LIMIT, MAX_LIMIT)
    const offset = parseIndex(c.req.query('offset'), 0, null)
    const direction = parseDirection(c.req.query('direction'))
    if (limit === null || offset === null || !direction.ok) {
      return failWithCode(c, {
        code: SERVER_CODES.badRequest,
        message: 'The page parameters are not valid',
        why: `limit must be 0 to ${MAX_LIMIT}, offset a non-negative number, and direction in, out or both`,
        fix: 'Send limit, offset and direction as plain values',
      })
    }
    const cached = mapStore(context.workspace)
    const store = cached?.store ?? null
    {
      const build = store?.currentBuild() ?? null
      if (store === null || build === null) {
        return c.json({
          nodes: [],
          total: 0,
          offset,
          limit,
          graphTotal: 0,
          kinds: [],
          repositories: [],
          tiers: [],
          folders: [],
        })
      }
      const db = store.database
      const filters: ListFilters = {
        repo: c.req.query('repo'),
        kind: c.req.query('kind'),
        q: c.req.query('q'),
        tier: c.req.query('tier'),
        folder: c.req.query('folder'),
      }
      const parent = c.req.query('parent')
      const relation = c.req.query('relation')
      // A search rides listNodesSql (ticket 125): its window count reads the
      // total in the page scan instead of a second count scan over the build.
      const plain =
        (filters.tier === undefined || filters.tier === '') &&
        (filters.folder === undefined || filters.folder === '') &&
        (filters.q === undefined || filters.q === '') &&
        (parent === undefined || parent === '')
      const facets = facetsForBuild(store, build.id, cached?.stamp ?? '')
      let page: NodePageRows
      if (plain && (filters.kind === undefined || filters.kind === '')) {
        const base = {
          ...(filters.repo === undefined || filters.repo === ''
            ? {}
            : { repo: filters.repo as NodeRepo }),
        }
        const listed = store.listNodes({ ...base, limit, offset })
        page = { nodes: listed.nodes as RowNode[], total: listed.total }
      } else if (parent !== undefined && parent !== '') {
        page = listNeighborsSql(
          db,
          build.id,
          parent,
          direction.value,
          relation,
          filters,
          facets.tier1Ids,
          limit,
          offset,
        )
      } else {
        // A lone tier filter's total is the facet count for that tier,
        // computed from the same condition on the same cached stamp
        // (ticket 125): the page query then owes no count scan (a Tier 3
        // count alone measured 204 ms on the live build).
        const tierOnlyTotal =
          filters.tier !== undefined &&
          filters.tier !== '' &&
          (filters.repo === undefined || filters.repo === '') &&
          (filters.kind === undefined || filters.kind === '') &&
          (filters.q === undefined || filters.q === '') &&
          (filters.folder === undefined || filters.folder === '')
            ? (facets.tiers.find((tier) => tier.value === filters.tier)?.count ?? 0)
            : undefined
        page = listNodesSql(db, build.id, filters, facets.tier1Ids, limit, offset, tierOnlyTotal)
      }
      // Accepted proposed flows ride the Flow picker as synthetic rows
      // (ticket #18): bounded by the registry flows folder, appended at
      // offset 0 where the picker reads, deduped against the graph page.
      let nodes = enrichRows(db, build.id, context.workspace.registryDir, page.nodes)
      let total = page.total
      if (filters.kind === 'Flow' && offset === 0) {
        const present = new Set(nodes.map((node) => node.id as string))
        const synthetic = loadFlows(context.workspace.registryDir, {
          includeValidationOnly: isValidationWorkspace(context.workspace.registryDir),
        })
          .filter((flow) => flowMatchesFilters(flow, filters))
          .filter((flow) => !present.has(flow.id))
          .map((flow) => ({
            ...registryFlowNode(flow),
            tiers: [] as string[],
            connectionCounts: [],
            linkedItems: [],
            features: [],
            ancestorCapability: null,
          }))
        nodes = [...nodes, ...synthetic]
        total += synthetic.length
      }
      return c.json({
        nodes,
        ...(c.req.query('edges') === '1'
          ? { edges: edgesAmongPage(db, build.id, page.nodes) }
          : {}),
        ...(c.req.query('proposed') === '1'
          ? { proposedEdges: proposedMappingEdges(context.workspace) }
          : {}),
        total,
        offset,
        limit,
        graphTotal: facets.graphTotal,
        kinds: facets.kinds,
        repositories: facets.repositories,
        tiers: facets.tiers,
        folders: facets.folders,
      })
    }
  })

  // Node ids contain slashes (repo:Kind/some/path), so the id is the rest of the path.
  app.get('/api/map/:id{.+}', (c) => {
    const id = c.req.param('id')
    const cached = mapStore(context.workspace)
    const store = cached?.store ?? null
    try {
      const build = store?.currentBuild() ?? null
      const node = build === null ? undefined : store?.getNodes([id])[0]
      if (node === undefined && store !== null && build !== null) {
        const synthetic = registryFlowDetail(context.workspace.registryDir, id)
        if (synthetic !== null) return c.json(synthetic)
      }
      if (node === undefined || store === null || build === null) {
        return failWithCode(c, {
          code: SERVER_CODES.nodeNotFound,
          message: `No node ${id}`,
          why: 'The id is not in the current graph build',
          fix: 'Rebuild the graph if the code changed, then pick the node from the list',
        })
      }
      const db = store.database
      const edges = store.getEdgesOf(id, 'both')
      const otherIds = edges.flatMap((edge) => [edge.source, edge.target])
      const endpoints = new Map(store.getNodes(otherIds).map((other) => [other.id, other]))
      const otherNodes = [...endpoints.values()].filter((other) => other.id !== id) as RowNode[]
      const otherTiers = tiersByNodeId(db, build.id, otherNodes)
      const toEdgeView = (edge: (typeof edges)[number]): Record<string, unknown> => {
        const otherId = edge.source === id ? edge.target : edge.source
        const other = endpoints.get(otherId)
        return {
          id: edge.id,
          relation: edge.relation,
          direction: edge.source === id ? 'out' : 'in',
          other:
            other === undefined
              ? { id: otherId, label: otherId, kind: 'Unknown', repo: node.repo }
              : { id: other.id, label: other.label, kind: other.kind, repo: other.repo },
        }
      }
      interface GroupAccum {
        direction: 'in' | 'out'
        relation: string
        otherKind: string
        tier: string
        count: number
        edges: Array<Record<string, unknown>>
      }
      const groups = new Map<string, GroupAccum>()
      for (const edge of edges) {
        const otherId = edge.source === id ? edge.target : edge.source
        const other = endpoints.get(otherId)
        const direction = (edge.source === id ? 'out' : 'in') as 'in' | 'out'
        const otherKind = other?.kind ?? 'Unknown'
        const tier = otherTiers.get(otherId)?.[0] ?? 'none'
        const key = `${direction}|${edge.relation}|${otherKind}|${tier}`
        let group = groups.get(key)
        if (group === undefined) {
          group = { direction, relation: edge.relation, otherKind, tier, count: 0, edges: [] }
          groups.set(key, group)
        }
        group.count += 1
        if (group.edges.length < DETAIL_GROUP_EDGE_CAP) group.edges.push(toEdgeView(edge))
      }
      const edgeGroups = [...groups.values()].sort((a, b) => {
        if (a.direction !== b.direction) return a.direction === 'out' ? -1 : 1
        if (a.relation !== b.relation) return a.relation.localeCompare(b.relation)
        if (a.otherKind !== b.otherKind) return a.otherKind.localeCompare(b.otherKind)
        return a.tier.localeCompare(b.tier)
      })
      const pins = buildPins(build.metadata)
      const loadedItems = loadPortItems(context.workspace.registryDir)
      const linked = linkedItemsFromItems(loadedItems, context.workspace.registryDir)
      const linkedItems = linked.get(id) ?? []
      const touched = featuresByNode(db, build.id, context.workspace.registryDir, loadedItems, [
        node as RowNode,
      ]).get(id)
      const ancestorCapability =
        ancestorCapabilityFor(db, build.id, [node as RowNode]).get(id) ?? null
      const contextItem =
        linkedItems[0] ??
        (ancestorCapability === null ? null : (linked.get(ancestorCapability.id)?.[0] ?? null))
      return c.json({
        node: {
          ...node,
          tiers: tiersOfNode(
            node,
            edges.some((edge) => edge.props.tier === 'tier1'),
          ),
        },
        commit: pins[node.repo] ?? null,
        linkedItemIds: linkedItems.map((item) => item.id),
        linkedItems,
        features: touched?.features ?? [],
        ...(touched !== undefined && touched.total > touched.features.length
          ? { featuresTotal: touched.total }
          : {}),
        ancestorCapability,
        contextItem,
        edgeCount: edges.length,
        edgeGroups,
        edges: edgeGroups.flatMap((group) => group.edges),
      })
    } catch (error) {
      if (error instanceof AtlasError) {
        return failWithCode(c, {
          code: error.code,
          message: error.message,
          why: error.why,
          fix: error.fix,
          preserved: error.preserved,
        })
      }
      throw error
    }
  })
}
