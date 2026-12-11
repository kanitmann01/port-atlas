/** The Port map screen's whole view state as one plain object (URL-ready). */
export interface PortMapViewState {
  repo: string
  kind: string
  q: string
  /** Index of the focused row in the loaded list. */
  selected: number
  tab: 'list'
}

export const initialPortMapView: PortMapViewState = {
  repo: '',
  kind: '',
  q: '',
  selected: 0,
  tab: 'list',
}

export function hasFilters(view: PortMapViewState): boolean {
  return view.repo !== '' || view.kind !== '' || view.q !== ''
}

/** What the filters are, in words, for the no-results state. */
export function filterDescription(view: PortMapViewState): string {
  const parts: string[] = []
  if (view.repo !== '') parts.push(`repository ${view.repo}`)
  if (view.kind !== '') parts.push(`kind ${view.kind}`)
  if (view.q !== '') parts.push(`search "${view.q}"`)
  return parts.join(', ')
}

export function clearedView(view: PortMapViewState): PortMapViewState {
  return { ...view, repo: '', kind: '', q: '', selected: 0 }
}
