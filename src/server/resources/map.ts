import type { Hono } from 'hono'
import type { NodeRepo } from '../../shared/contracts.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { buildPins, openGraphStore } from '../graph-facts.ts'
import { failWithCode } from '../security.ts'

const DEFAULT_LIMIT = 100
const MAX_LIMIT = 500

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
 * - GET /api/map?repo=&kind=&q=&limit=&offset=
 *     { nodes, total, offset, limit,
 *       kinds: [{ value, count }], repositories: [{ value, count }] }
 *   Paged, filtered and searched on the server; the options always describe the
 *   whole current build, so a kind no console code knows still appears.
 * - GET /api/map/:id
 *     { node, commit: "<pin of the node's repo>" | null,
 *       edges: [{ id, relation, direction: "in" | "out",
 *                 other: { id, label, kind, repo } }] }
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
      if (store === null || store.currentBuild() === null) {
        return c.json({ nodes: [], total: 0, offset, limit, kinds: [], repositories: [] })
      }
      const repo = c.req.query('repo')
      const kind = c.req.query('kind')
      const q = c.req.query('q')
      const page = store.listNodes({
        ...(repo === undefined || repo === '' ? {} : { repo: repo as NodeRepo }),
        ...(kind === undefined || kind === '' ? {} : { kind }),
        ...(q === undefined || q === '' ? {} : { q }),
        limit,
        offset,
      })
      const stats = store.stats()
      return c.json({
        nodes: page.nodes,
        total: page.total,
        offset,
        limit,
        kinds: options(stats.nodes.byKind),
        repositories: options(stats.nodes.byRepo),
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
      return c.json({
        node,
        commit: pins[node.repo] ?? null,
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
    } finally {
      store?.close()
    }
  })
}
