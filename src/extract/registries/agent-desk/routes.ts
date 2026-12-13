import type { Edge, Node } from '../../../shared/contracts.ts'
import type { JsonObject } from '../../../shared/json.ts'
import { byId, citation, idKey, keyOf, labelOf, normalizePath } from './support.ts'
import { type AstFile, type AstHandler, type AstRoute, NAME, REPO } from './types.ts'

/**
 * The id key of one table row: method and path plus every dispatch field that
 * tells rows apart (a prefix row, the argument it passes, its suffix).
 */
function routeKey(row: AstRoute): string {
  const parts = [`${row.method}:${row.path}`]
  if (row.prefix === true) parts.push('prefix')
  if (row.arg !== undefined && row.arg !== 'none') parts.push(`arg=${row.arg}`)
  if (row.suffix !== undefined && row.suffix !== '') parts.push(`suffix=${row.suffix}`)
  return parts.join(':')
}

/** A Route node per table row, with the citation of the row it was read from. */
export function routeNodes(astFiles: readonly AstFile[], repo: string = REPO): Node[] {
  const nodes = new Map<string, Node>()
  for (const file of astFiles) {
    for (const row of file.routes ?? []) {
      const id = `${repo}:Route/${idKey(routeKey(row))}`
      if (nodes.has(id)) continue
      const props: JsonObject = { method: row.method, path: row.path, handler: row.handler }
      if (row.prefix === true) props.prefix = true
      if (row.arg !== undefined && row.arg !== 'none') props.arg = row.arg
      if (row.suffix !== undefined && row.suffix !== '') props.suffix = row.suffix
      nodes.set(id, {
        id,
        repo,
        kind: 'Route',
        label: `${row.method} ${row.path}`,
        file: file.path,
        line: row.line,
        props,
        provenance: 'parsed',
        extractor: NAME,
      })
    }
  }
  return [...nodes.values()]
}

/** One Action per route handler, cited at its definition when the export defines it. */
export function actionNodes(
  nodes: readonly Node[],
  handlers: readonly AstHandler[] = [],
  repo: string = REPO,
): Node[] {
  const definitions = new Map(handlers.map((handler) => [handler.name, handler]))
  const actions = new Map<string, Node>()
  for (const route of nodes) {
    if (route.kind !== 'Route') continue
    const handler = String(route.props.handler)
    if (actions.has(handler)) continue
    const definition = definitions.get(handler)
    const file = definition?.path ?? route.file
    const line = definition?.line ?? route.line
    actions.set(handler, {
      id: `${repo}:Action/${keyOf(handler, 'unknown')}`,
      repo,
      kind: 'Action',
      label: labelOf(handler, 'unknown'),
      ...(file === undefined ? {} : { file }),
      ...(line === undefined ? {} : { line }),
      props: {},
      provenance: 'parsed',
      extractor: NAME,
    })
  }
  return [...actions.values()]
}

/** Every route triggers the Action named by its handler. */
export function triggerEdges(nodes: readonly Node[]): Edge[] {
  const actions = new Map(
    nodes.filter((node) => node.kind === 'Action').map((action) => [action.label, action]),
  )
  const edges: Edge[] = []
  for (const route of nodes) {
    if (route.kind !== 'Route') continue
    const action = actions.get(String(route.props.handler))
    if (action === undefined) continue
    edges.push({
      id: `${route.id}|triggers|${action.id}`,
      source: route.id,
      target: action.id,
      relation: 'triggers',
      props: {},
      provenance: 'parsed',
      evidence: citation(route),
    })
  }
  return edges
}

/** A prefix route contains every route of its method below its path segment. */
export function containsEdges(nodes: readonly Node[]): Edge[] {
  const routes = nodes.filter((node) => node.kind === 'Route')
  const edges: Edge[] = []
  for (const outer of routes) {
    if (outer.props.prefix !== true) continue
    const prefix = String(outer.props.path)
    const base = prefix.endsWith('/') ? prefix : `${prefix}/`
    for (const inner of routes) {
      if (inner.id === outer.id) continue
      if (inner.props.method !== outer.props.method) continue
      const path = String(inner.props.path)
      if (path === prefix || !path.startsWith(base)) continue
      edges.push({
        id: `${outer.id}|contains|${inner.id}`,
        source: outer.id,
        target: inner.id,
        relation: 'contains',
        props: {},
        provenance: 'parsed',
        evidence: citation(outer),
      })
    }
  }
  return edges
}

/** GET routes render the navigation screen whose href they serve. */
export function rendersEdges(nodes: readonly Node[]): Edge[] {
  const screens = nodes.filter((node) => node.kind === 'Screen')
  const edges: Edge[] = []
  for (const route of nodes) {
    if (route.kind !== 'Route' || route.props.method !== 'GET') continue
    const path = normalizePath(String(route.props.path))
    for (const screen of screens) {
      if (normalizePath(String(screen.props.href)) !== path) continue
      edges.push({
        id: `${route.id}|renders|${screen.id}`,
        source: route.id,
        target: screen.id,
        relation: 'renders',
        props: {},
        provenance: 'parsed',
        evidence: citation(route),
      })
    }
  }
  return edges.sort(byId)
}
