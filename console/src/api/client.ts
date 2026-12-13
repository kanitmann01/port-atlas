import { type MapQuery, mapQueryString } from './query.ts'
import type {
  BoardCard,
  BoardView,
  Counts,
  Health,
  Job,
  MapPage,
  NodeDetail,
  StatusReport,
} from './types.ts'

/** A failed request, carrying the server's error anatomy. */
export class ApiError extends Error {
  readonly code: string
  readonly status: number
  readonly why: string | undefined
  readonly fix: string | undefined
  readonly preserved: string | undefined

  constructor(details: {
    code: string
    message: string
    status: number
    why?: string | undefined
    fix?: string | undefined
    preserved?: string | undefined
  }) {
    super(details.message)
    this.name = 'ApiError'
    this.code = details.code
    this.status = details.status
    this.why = details.why
    this.fix = details.fix
    this.preserved = details.preserved
  }
}

export interface ApiClient {
  health(): Promise<Health>
  status(): Promise<StatusReport>
  counts(): Promise<Counts>
  map(query: MapQuery): Promise<MapPage>
  node(id: string): Promise<NodeDetail>
  startBuild(): Promise<Job>
  job(id: string): Promise<Job>
  activeJob(): Promise<Job | null>
  exchangeToken(token: string): Promise<void>
  board(): Promise<BoardView>
  items(): Promise<BoardCard[]>
  approveException(itemId: string, by: string, targetDifference: string): Promise<BoardCard | null>
  approveLeanness(itemId: string, by: string): Promise<BoardCard | null>
  confirmDone(itemId: string, by: string): Promise<BoardCard | null>
}

interface ErrorBody {
  error?: {
    code?: string
    message?: string
    why?: string
    fix?: string
    preserved?: string
  }
}

/**
 * The console's whole view of the backend: one fetch per resource. `fetchImpl`
 * lets the tests thread the session cookie through the real in-process server.
 */
export function createApiClient(fetchImpl: typeof fetch = fetch): ApiClient {
  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    let response: Response
    try {
      response = await fetchImpl(path, {
        ...init,
        headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
      })
    } catch (error) {
      throw new ApiError({
        code: 'CONSOLE_OFFLINE',
        message: 'The console could not reach the server',
        why: error instanceof Error ? error.message : String(error),
        fix: 'Check that atlas serve is still running, then retry loading',
        status: 0,
      })
    }
    const body: unknown = await response.json().catch(() => null)
    if (!response.ok) {
      const details = ((body ?? {}) as ErrorBody).error ?? {}
      throw new ApiError({
        code: details.code ?? `CONSOLE_HTTP_${response.status}`,
        message: details.message ?? `The request to ${path} failed`,
        status: response.status,
        why: details.why,
        fix: details.fix,
        preserved: details.preserved,
      })
    }
    return body as T
  }

  return {
    health: () => request<Health>('/api/health'),
    status: () => request<StatusReport>('/api/status'),
    counts: () => request<Counts>('/api/counts'),
    map: (query) => request<MapPage>(`/api/map?${mapQueryString(query)}`),
    node: (id) => request<NodeDetail>(`/api/map/${encodeURIComponent(id)}`),
    startBuild: async () =>
      (await request<{ job: Job }>('/api/jobs/build', { method: 'POST' })).job,
    job: async (id) => (await request<{ job: Job }>(`/api/jobs/${id}`)).job,
    activeJob: async () => (await request<{ job: Job | null }>('/api/jobs/active')).job,
    exchangeToken: async (token) => {
      await request('/api/session', { method: 'POST', body: JSON.stringify({ token }) })
    },
    board: () => request<BoardView>('/api/board'),
    items: async () => (await request<{ items: BoardCard[] }>('/api/items')).items,
    approveException: async (itemId, by, targetDifference) =>
      (
        await request<{ card: BoardCard | null }>(
          `/api/board/${encodeURIComponent(itemId)}/approve-exception`,
          { method: 'POST', body: JSON.stringify({ by, targetDifference }) },
        )
      ).card,
    approveLeanness: async (itemId, by) =>
      (
        await request<{ card: BoardCard | null }>(
          `/api/board/${encodeURIComponent(itemId)}/approve-leanness`,
          { method: 'POST', body: JSON.stringify({ by }) },
        )
      ).card,
    confirmDone: async (itemId, by) =>
      (
        await request<{ card: BoardCard | null }>(
          `/api/board/${encodeURIComponent(itemId)}/confirm-done`,
          { method: 'POST', body: JSON.stringify({ by }) },
        )
      ).card,
  }
}
