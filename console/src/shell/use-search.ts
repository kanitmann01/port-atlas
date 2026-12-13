import { useCallback, useEffect, useRef, useState } from 'react'
import type { ApiClient } from '../api/client.ts'
import {
  itemMatches,
  itemResult,
  nodeSearchGroups,
  runMatches,
  runResult,
  SEARCH_KIND_LABELS,
  SEARCH_MIN_CHARS,
  SEARCH_NODES_LIMIT,
  SEARCH_RUNS_LIMIT,
  type SearchGroup,
  type SearchKind,
} from './search.ts'

export type SearchStatus = 'idle' | 'loading' | 'ready'

export interface SearchState {
  status: SearchStatus
  groups: SearchGroup[]
  /** Per-kind read failures, by kind label, for the error and partial-error states. */
  errors: Array<{ kind: SearchKind; label: string; message: string }>
  total: number
  retry(): void
}

const DEBOUNCE_MS = 250

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : 'The read failed'
}

/**
 * The `/` search reads (ticket 21): items through the existing items read
 * filtered client-side, tickets through the ledger search route, runs
 * through the capped jobs list (the 100 most recent), and graph nodes
 * through the capped map search. No new endpoint, nothing unbounded: each
 * read is one the screens already make, and groups cap what is shown.
 * Reads settle independently, so one failed kind reports itself while the
 * others still answer; retry refetches the settled query.
 */
export function useSearch(api: ApiClient, query: string, open: boolean): SearchState {
  const [status, setStatus] = useState<SearchStatus>('idle')
  const [groups, setGroups] = useState<SearchGroup[]>([])
  const [errors, setErrors] = useState<SearchState['errors']>([])
  const [tick, setTick] = useState(0)
  const sequence = useRef(0)

  const retry = useCallback((): void => setTick((value) => value + 1), [])

  // biome-ignore lint/correctness/useExhaustiveDependencies: the retry tick refetches the settled query.
  useEffect(() => {
    if (!open) return
    const trimmed = query.trim()
    if (trimmed.length < SEARCH_MIN_CHARS) {
      sequence.current += 1
      setStatus('idle')
      setGroups([])
      setErrors([])
      return
    }
    setStatus('loading')
    const mine = sequence.current + 1
    sequence.current = mine
    const timer = setTimeout(() => {
      void (async () => {
        const settled: SearchGroup[] = []
        const failed: SearchState['errors'] = []
        const items = await api
          .items()
          .then((rows) => {
            const matches = rows.filter((row) => itemMatches(row, trimmed))
            if (matches.length > 0) {
              settled.push({
                kind: 'item',
                label: SEARCH_KIND_LABELS.item,
                results: matches.slice(0, 8).map(itemResult),
                total: matches.length,
              })
            }
          })
          .catch((cause: unknown) => {
            failed.push({
              kind: 'item',
              label: SEARCH_KIND_LABELS.item,
              message: errorMessage(cause),
            })
          })
        void items
        await api
          .tickets({ q: trimmed })
          .then((ledger) => {
            if (ledger.tickets.length > 0) {
              settled.push({
                kind: 'ticket',
                label: SEARCH_KIND_LABELS.ticket,
                results: ledger.tickets.slice(0, 8).map((ticket) => ({
                  kind: 'ticket' as const,
                  id: String(ticket.number),
                  label: `#${ticket.number}: ${ticket.title}`,
                  detail: `${ticket.kind === 'pr' ? 'Pull request' : 'Issue'}, ${ticket.state}, ${
                    ticket.labels.length === 0 ? 'no labels' : ticket.labels.join(', ')
                  }`,
                })),
                total: ledger.tickets.length,
              })
            }
          })
          .catch((cause: unknown) => {
            failed.push({
              kind: 'ticket',
              label: SEARCH_KIND_LABELS.ticket,
              message: errorMessage(cause),
            })
          })
        await api
          .jobs({ limit: SEARCH_RUNS_LIMIT, offset: 0 })
          .then((page) => {
            const matches = page.jobs.filter((job) => runMatches(job, trimmed))
            if (matches.length > 0) {
              settled.push({
                kind: 'run',
                label: SEARCH_KIND_LABELS.run,
                results: matches.slice(0, 8).map(runResult),
                total: matches.length,
              })
            }
          })
          .catch((cause: unknown) => {
            failed.push({
              kind: 'run',
              label: SEARCH_KIND_LABELS.run,
              message: errorMessage(cause),
            })
          })
        await api
          .map({ repo: '', kind: '', tier: '', q: trimmed, limit: SEARCH_NODES_LIMIT, offset: 0 })
          .then((page) => {
            settled.push(...nodeSearchGroups(page.nodes))
          })
          .catch((cause: unknown) => {
            failed.push({
              kind: 'node',
              label: SEARCH_KIND_LABELS.node,
              message: errorMessage(cause),
            })
          })
        if (sequence.current !== mine) return
        setGroups(settled)
        setErrors(failed)
        setStatus('ready')
      })()
    }, DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [api, open, query, tick])

  const total = groups.reduce((sum, group) => sum + group.total, 0)
  return { status, groups, errors, total, retry }
}
