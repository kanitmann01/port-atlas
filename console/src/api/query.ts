/** The Port map list filters plus paging, as one plain object. */
export interface MapQuery {
  repo: string
  kind: string
  tier: string
  q: string
  limit: number
  offset: number
}

/** The query string for the map resource: set filters only, fixed order. */
export function mapQueryString(query: MapQuery): string {
  const params = new URLSearchParams()
  if (query.repo !== '') params.set('repo', query.repo)
  if (query.kind !== '') params.set('kind', query.kind)
  if (query.tier !== '') params.set('tier', query.tier)
  if (query.q !== '') params.set('q', query.q)
  params.set('limit', String(query.limit))
  params.set('offset', String(query.offset))
  return params.toString()
}
