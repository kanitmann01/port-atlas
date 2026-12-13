/** The Port map list filters plus paging, as one plain object. */
export interface MapQuery {
  repo: string
  kind: string
  tier: string
  q: string
  limit: number
  offset: number
  /** One-hop drill-down: neighbours of this node (ticket 122). */
  parent?: string | undefined
  relation?: string | undefined
  direction?: string | undefined
  /** First path segment of a file, for the All files root (ticket 122). */
  folder?: string | undefined
  /** Ask for the page's among-node edges too, for the canvas (ticket 5). */
  edges?: boolean | undefined
  /** Ask for pending mapping proposal edges too, for the canvas (ticket #18). */
  proposed?: boolean | undefined
}

/** The query string for the map resource: set filters only, fixed order. */
export function mapQueryString(query: MapQuery): string {
  const params = new URLSearchParams()
  if (query.repo !== '') params.set('repo', query.repo)
  if (query.kind !== '') params.set('kind', query.kind)
  if (query.tier !== '') params.set('tier', query.tier)
  if (query.q !== '') params.set('q', query.q)
  if (query.parent !== undefined && query.parent !== '') params.set('parent', query.parent)
  if (query.relation !== undefined && query.relation !== '') {
    params.set('relation', query.relation)
  }
  if (query.direction !== undefined && query.direction !== '') {
    params.set('direction', query.direction)
  }
  if (query.folder !== undefined && query.folder !== '') params.set('folder', query.folder)
  if (query.edges === true) params.set('edges', '1')
  if (query.proposed === true) params.set('proposed', '1')
  params.set('limit', String(query.limit))
  params.set('offset', String(query.offset))
  return params.toString()
}
