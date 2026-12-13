import { useCallback, useRef, useState } from 'react'
import type { ApiClient, ApiError } from '../api/client.ts'
import type { CountOption, GraphNode } from '../api/types.ts'
import type { PortMapViewState } from './port-map-view.ts'

const PAGE_SIZE = 200

export interface PortMapPage {
  rows: GraphNode[]
  total: number
  kinds: CountOption[]
  repositories: CountOption[]
  tiers: CountOption[]
  loading: boolean
  error: ApiError | null
  fetchPage(offset: number, mode: 'reset' | 'append'): Promise<void>
}

/**
 * The Port map list data: one server page at a time, appended as the list
 * scrolls. A late answer for an old filter set is dropped, never painted.
 */
export function usePortMapPage(api: ApiClient, view: PortMapViewState): PortMapPage {
  const [rows, setRows] = useState<GraphNode[]>([])
  const [total, setTotal] = useState(0)
  const [kinds, setKinds] = useState<CountOption[]>([])
  const [repositories, setRepositories] = useState<CountOption[]>([])
  const [tiers, setTiers] = useState<CountOption[]>([])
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
        const page = await api.map({
          repo: view.repo,
          kind: view.kind,
          tier: view.tier,
          q: view.q,
          limit: PAGE_SIZE,
          offset,
        })
        if (request !== requestId.current) return
        setRows((current) => (mode === 'reset' ? page.nodes : [...current, ...page.nodes]))
        setTotal(page.total)
        setKinds(page.kinds)
        setRepositories(page.repositories)
        setTiers(page.tiers ?? [])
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
    [api, view.repo, view.kind, view.tier, view.q],
  )

  return { rows, total, kinds, repositories, tiers, loading, error, fetchPage }
}
