import type { Hono } from 'hono'
import { AtlasError } from '../../core/errors.ts'
import { loadPortItems } from '../../core/registry/items.ts'
import type { NodeRepo } from '../../shared/contracts.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { buildPins, openGraphStore } from '../graph-facts.ts'
import { failWithCode } from '../security.ts'

const DEFAULT_LIMIT = 100
const MAX_LIMIT = 500

/** The four map tiers in tier order, as they ride on nodes, edges and props. */
export const MAP_TIERS = ['tier0', 'tier1', 'tier2', 'tier3'] as const
export type MapTier = (typeof MAP_TIERS)[number]

const TIER2_KINDS = ['function', 'class', 'unknown'] as const

/**
 * The tiers one node belongs to, from the facts the graph carries: Tier 0 by
 * capability nodes (kind or tier prop), Tier 2 by symbol and module nodes with
 * a tier2Kind classification, Tier 3 by data point nodes, and Tier 1 when the
 * node is an endpoint of a tier1 edge. A node can belong to several tiers.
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

interface TierFacts {
  tiersByNode: Map<string, MapTier[]>
  tier2KindByNode: Map<string, string>
  counts: Record<string, number>
}

/**
 * Whole-build tier facts for the list facet, computed server-side so grouping
 * never needs per-node detail requests: every node's tiers from its kind and
 * props, plus the endpoints of tier1 edges. Tier 2 counts are grouped by
 * tier2Kind as `tier2:function`, `tier2:class` and `tier2:unknown` beside the
 * parent `tier2` count.
 */
function tierFactsForBuild(store: ReturnType<typeof openGraphStore>, buildId: string): TierFacts {
  const tiersByNode = new Map<string, MapTier[]>()
  const tier2KindByNode = new Map<string, string>()
  const counts: Record<string, number> = {}
  if (store === null) return { tiersByNode, tier2KindByNode, counts }
  const endpointRows = store.database
    .prepare(
      `SELECT source AS id FROM edges WHERE build_id = ? AND json_extract(props, '$.tier') = 'tier1'
       UNION
       SELECT target AS id FROM edges WHERE build_id = ? AND json_extract(props, '$.tier') = 'tier1'`,
    )
    .all(buildId, buildId) as Array<{ id: string }>
  const tier1Endpoints = new Set(endpointRows.map((row) => row.id))
  const nodeRows = store.database
    .prepare(
      `SELECT id, kind,
              json_extract(props, '$.tier') AS tier,
              json_extract(props, '$.tier2Kind') AS tier2Kind
       FROM nodes WHERE build_id = ?`,
    )
    .all(buildId) as Array<{
    id: string
    kind: string
    tier: string | null
    tier2Kind: string | null
  }>
  for (const row of nodeRows) {
    const props: Record<string, unknown> = {
      ...(row.tier === null ? {} : { tier: row.tier }),
      ...(row.tier2Kind === null ? {} : { tier2Kind: row.tier2Kind }),
    }
    const tiers = tiersOfNode({ id: row.id, kind: row.kind, props }, tier1Endpoints.has(row.id))
    tiersByNode.set(row.id, tiers)
    if (row.tier2Kind !== null) tier2KindByNode.set(row.id, row.tier2Kind)
    for (const tier of tiers) {
      counts[tier] = (counts[tier] ?? 0) + 1
      if (tier === 'tier2' && row.tier2Kind !== null) {
        const key = `tier2:${row.tier2Kind}`
        counts[key] = (counts[key] ?? 0) + 1
      }
    }
  }
  return { tiersByNode, tier2KindByNode, counts }
}

/** Whether a node matches a tier filter value: a parent tier or a tier2 subclass. */
function tierMatches(facts: TierFacts, nodeId: string, tier: string): boolean {
  if (tier.startsWith('tier2:')) {
    const subclass = tier.slice('tier2:'.length)
    return (
      (TIER2_KINDS as readonly string[]).includes(subclass) &&
      facts.tier2KindByNode.get(nodeId) === subclass
    )
  }
  if (!(MAP_TIERS as readonly string[]).includes(tier)) return false
  return facts.tiersByNode.get(nodeId)?.includes(tier as MapTier) === true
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

function options(counts: Record<string, number>): Array<{ value: string; count: number }> {
  return Object.entries(counts)
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => a.value.localeCompare(b.value))
}

/**
 * The Port map resources:
 * - GET /api/map?repo=&kind=&tier=&q=&limit=&offset=
 *     { nodes, total, offset, limit,
 *       kinds: [{ value, count }], repositories: [{ value, count }],
 *       tiers: [{ value, count }] }
 *   Paged, filtered and searched on the server; the options always describe the
 *   whole current build, so a kind no console code knows still appears. Every
 *   node carries its `tiers` array (a node can sit in several tiers, Tier 1
 *   through its tier1 edges), and the tier facet counts those tiers over the
 *   whole build: tier0, tier1, tier2 with its tier2:<tier2Kind> breakdown,
 *   and tier3. An unknown tier value matches no node, like an unknown kind.
 * - GET /api/map/:id
 *     { node, commit: "<pin of the node's repo>" | null,
 *       linkedItemIds: ["F-001", ...],
 *       edges: [{ id, relation, direction: "in" | "out",
 *                 other: { id, label, kind, repo } }] }
 *   The node carries its tiers as well; edge properties stay dropped here, so
 *   grouping never depends on this route. `linkedItemIds` names every port
 *   item whose `sourceNodeIds` carries this node (ticket #120), so selecting
 *   a seeded capability traces to its item.
 */
export function mapResource(app: Hono, context: ResourceContext): void {
  app.get('/api/map', (c) => {
    const limit = parseIndex(c.req.query('limit'), DEFAULT_LIMIT, MAX_LIMIT)
    const offset = parseIndex(c.req.query('offset'), 0, null)
    if (limit === null || offset === null) {
      return failWithCode(c, {
        code: SERVER_CODES.badRequest,
        message: 'The page parameters are not valid',
        why: `limit must be 0 to ${MAX_LIMIT} and offset a non-negative number`,
        fix: 'Send limit and offset as plain numbers',
      })
    }
    const store = openGraphStore(context.workspace)
    try {
      const build = store?.currentBuild() ?? null
      if (store === null || build === null) {
        return c.json({
          nodes: [],
          total: 0,
          offset,
          limit,
          kinds: [],
          repositories: [],
          tiers: [],
        })
      }
      const repo = c.req.query('repo')
      const kind = c.req.query('kind')
      const tier = c.req.query('tier')
      const q = c.req.query('q')
      const facts = tierFactsForBuild(store, build.id)
      const base = {
        ...(repo === undefined || repo === '' ? {} : { repo: repo as NodeRepo }),
        ...(kind === undefined || kind === '' ? {} : { kind }),
        ...(q === undefined || q === '' ? {} : { q }),
      }
      let pageNodes: ReturnType<typeof store.listNodes>['nodes']
      let total: number
      if (tier === undefined || tier === '') {
        const page = store.listNodes({ ...base, limit, offset })
        pageNodes = page.nodes
        total = page.total
      } else {
        const filtered = store
          .listNodes(base)
          .nodes.filter((node) => tierMatches(facts, node.id, tier))
        total = filtered.length
        pageNodes = filtered.slice(offset, offset + limit)
      }
      const stats = store.stats()
      return c.json({
        nodes: pageNodes.map((node) => ({
          ...node,
          tiers: facts.tiersByNode.get(node.id) ?? [],
        })),
        total,
        offset,
        limit,
        kinds: options(stats.nodes.byKind),
        repositories: options(stats.nodes.byRepo),
        tiers: options(facts.counts),
      })
    } finally {
      store?.close()
    }
  })

  // Node ids contain slashes (repo:Kind/some/path), so the id is the rest of the path.
  app.get('/api/map/:id{.+}', (c) => {
    const id = c.req.param('id')
    const store = openGraphStore(context.workspace)
    try {
      const build = store?.currentBuild() ?? null
      const node = build === null ? undefined : store?.getNodes([id])[0]
      if (node === undefined) {
        return failWithCode(c, {
          code: SERVER_CODES.nodeNotFound,
          message: `No node ${id}`,
          why: 'The id is not in the current graph build',
          fix: 'Rebuild the graph if the code changed, then pick the node from the list',
        })
      }
      const edges = store?.getEdgesOf(id, 'both') ?? []
      const endpoints = new Map(
        (store?.getNodes(edges.flatMap((edge) => [edge.source, edge.target])) ?? []).map(
          (other) => [other.id, other],
        ),
      )
      const pins = build === null ? {} : buildPins(build.metadata)
      const linkedItemIds = loadPortItems(context.workspace.registryDir)
        .filter((item) => item.sourceNodeIds.includes(id))
        .map((item) => item.id)
      return c.json({
        node: {
          ...node,
          tiers: tiersOfNode(
            node,
            edges.some((edge) => edge.props.tier === 'tier1'),
          ),
        },
        commit: pins[node.repo] ?? null,
        linkedItemIds,
        edges: edges.map((edge) => {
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
        }),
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
    } finally {
      store?.close()
    }
  })
}
