import { useCallback, useRef, useState } from 'react'
import type { ApiClient, ApiError } from '../api/client.ts'
import type { MapQuery } from '../api/query.ts'
import type { CountOption, GraphNode } from '../api/types.ts'
import { CAPABILITIES_TIER, isCapabilityEntry, type PortMapViewState } from './port-map-view.ts'

const PAGE_SIZE = 200

export interface PortMapPage {
  rows: GraphNode[]
  total: number
  kinds: CountOption[]
  repositories: CountOption[]
  tiers: CountOption[]
  folders: CountOption[]
  graphTotal: number
  loading: boolean
  error: ApiError | null
  fetchPage(offset: number, mode: 'reset' | 'append'): Promise<void>
}

/**
 * The server query for the current entry mode (ticket 122): the capability
 * root asks for source-repositories capabilities by kind, the All files root
 * asks for files (its folders ride the facet), a chosen folder asks for that
 * folder's files, and every other tier value is the flat list as before.
 */
function queryFor(view: PortMapViewState, sourceRepo: string): MapQuery {
  const base: MapQuery = {
    repo: view.repo,
    kind: view.kind,
    tier: view.tier === CAPABILITIES_TIER ? '' : view.tier,
    q: view.q,
    limit: PAGE_SIZE,
    offset: 0,
  }
  if (!isCapabilityEntry(view)) return base
  if (view.rootMode === 'capabilities') {
    return {
      ...base,
      repo: sourceRepo === '' ? view.repo : sourceRepo,
      kind: 'Capability',
      tier: '',
    }
  }
  if (view.folder === null) {
    return { ...base, kind: 'File', tier: '', folder: '' }
  }
  return { ...base, kind: 'File', tier: '', folder: view.folder }
}

/**
 * The Port map list data: one server page at a time, appended as the list
 * scrolls. A late answer for an old filter set is dropped, never painted.
 */
export function usePortMapPage(
  api: ApiClient,
  view: PortMapViewState,
  sourceRepo: string,
): PortMapPage {
  const [rows, setRows] = useState<GraphNode[]>([])
  const [total, setTotal] = useState(0)
  const [kinds, setKinds] = useState<CountOption[]>([])
  const [repositories, setRepositories] = useState<CountOption[]>([])
  const [tiers, setTiers] = useState<CountOption[]>([])
  const [folders, setFolders] = useState<CountOption[]>([])
  const [graphTotal, setGraphTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<ApiError | null>(null)
  const requestId = useRef(0)
  const loadingMore = useRef(false)

  const fetchPage = useCallback(
    async (offset: number, mode: 'reset' | 'append'): Promise<void> => {
      if (mode === 'append' && loadingMore.current) return
      const request = ++requestId.current
      if (mode === 'reset') {
        setLoading(true)
        setError(null)
      } else {
        loadingMore.current = true
      }
      try {
        const page = await api.map({ ...queryFor(view, sourceRepo), limit: PAGE_SIZE, offset })
        if (request !== requestId.current) return
        setRows((current) => (mode === 'reset' ? page.nodes : [...current, ...page.nodes]))
        setTotal(page.total)
        setKinds(page.kinds)
        setRepositories(page.repositories)
        setTiers(page.tiers ?? [])
        setFolders(page.folders ?? [])
        setGraphTotal(page.graphTotal ?? page.total)
        setError(null)
      } catch (caught) {
        if (request !== requestId.current) return
        setError(caught as ApiError)
      } finally {
        if (request === requestId.current) {
          setLoading(false)
          loadingMore.current = false
        }
      }
    },
    [api, view, sourceRepo],
  )

  return { rows, total, kinds, repositories, tiers, folders, graphTotal, loading, error, fetchPage }
}
