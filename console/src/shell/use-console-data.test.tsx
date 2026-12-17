// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '../api/client.ts'
import type { Job, StatusReport } from '../api/types.ts'
import { useConsoleData } from './use-console-data.ts'

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {}
  let reject: (error: unknown) => void = () => {}
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function job(overrides: Partial<Job>): Job {
  return {
    id: 'job-1',
    name: 'Build graph',
    type: 'build',
    state: 'running',
    startedBy: 'console',
    done: 0,
    total: null,
    phase: 'Pinning repositories',
    runner: null,
    model: null,
    task: null,
    parentJobId: null,
    runId: null,
    createdAt: '2026-12-17T00:00:00.000Z',
    startedAt: '2026-12-17T00:00:00.000Z',
    endedAt: null,
    error: null,
    preserved: null,
    slices: [],
    failedSlices: [],
    ...overrides,
  }
}

function statusWith(reported: Job | null): StatusReport {
  return {
    workspace: '/workspace',
    build: null,
    stale: false,
    nodes: 0,
    repositories: [],
    shared: { nodes: 0, edges: 0, byExtractor: {} },
    totals: { nodes: 0, edges: 0 },
    job: reported,
  }
}

function makeApi() {
  let statusImpl: () => Promise<StatusReport> = async () => statusWith(null)
  let startBuildImpl: () => Promise<Job> = async () => {
    throw new Error('startBuild was not stubbed')
  }
  let startSyncImpl: () => Promise<Job> = async () => {
    throw new Error('startSync was not stubbed')
  }
  const status = vi.fn(() => statusImpl())
  const counts = vi.fn(async () => ({ counts: {} }))
  const startBuild = vi.fn(() => startBuildImpl())
  const startSync = vi.fn(() => startSyncImpl())
  const jobPoll = vi.fn(async () => {
    throw new Error('job poll was not stubbed')
  })
  const api = { status, counts, startBuild, startSync, job: jobPoll } as unknown as ApiClient
  return {
    api,
    status,
    startBuild,
    startSync,
    jobPoll,
    setStatus: (next: () => Promise<StatusReport>): void => {
      statusImpl = next
    },
    setStartBuild: (next: () => Promise<Job>): void => {
      startBuildImpl = next
    },
    setStartSync: (next: () => Promise<Job>): void => {
      startSyncImpl = next
    },
  }
}

const terminalJob = job({
  id: 'failed-build',
  state: 'failed',
  phase: 'Build failed',
  endedAt: '2026-12-17T00:00:05.000Z',
  error: { code: 'CONSOLE_OFFLINE', message: 'The console could not reach the server' },
})

describe('the shared console job slot', () => {
  it('applies a pending startBuild after a fresh null status arrives in flight', async () => {
    const mock = makeApi()
    const { result, unmount } = renderHook(() => useConsoleData(mock.api, 60_000))
    try {
      await act(async () => {
        await Promise.resolve()
      })
      act(() => {
        result.current.trackJob(terminalJob)
      })
      expect(result.current.job).toEqual(terminalJob)

      const start = deferred<Job>()
      mock.setStartBuild(() => start.promise)
      act(() => {
        result.current.startBuild()
      })

      // A focus refresh started after the click sees no active server job yet
      // because the deferred start has not reached the server.
      mock.setStatus(async () => statusWith(null))
      await act(async () => {
        await result.current.refreshStatus()
      })
      expect(result.current.job).toEqual(terminalJob)

      const running = job({ id: 'build-1', state: 'queued', phase: null })
      await act(async () => {
        start.resolve(running)
        await start.promise
      })
      await waitFor(() => expect(result.current.job).toEqual(running))
    } finally {
      unmount()
    }
  })

  it('applies a pending startSync after a fresh null status arrives in flight', async () => {
    const mock = makeApi()
    const { result, unmount } = renderHook(() => useConsoleData(mock.api, 60_000))
    try {
      await act(async () => {
        await Promise.resolve()
      })
      act(() => {
        result.current.trackJob(terminalJob)
      })
      const start = deferred<Job>()
      mock.setStartSync(() => start.promise)
      act(() => {
        result.current.startSync()
      })

      mock.setStatus(async () => statusWith(null))
      await act(async () => {
        await result.current.refreshStatus()
      })
      expect(result.current.job).toEqual(terminalJob)

      const syncing = job({
        id: 'sync-1',
        name: 'Sync GitHub tickets',
        type: 'sync',
        state: 'running',
        phase: 'Reading GitHub',
      })
      await act(async () => {
        start.resolve(syncing)
        await start.promise
      })
      await waitFor(() => expect(result.current.job).toEqual(syncing))
    } finally {
      unmount()
    }
  })

  it('clears a terminal job on a fresh null status when no start is pending', async () => {
    const mock = makeApi()
    const { result, unmount } = renderHook(() => useConsoleData(mock.api, 60_000))
    try {
      await act(async () => {
        await Promise.resolve()
      })
      act(() => {
        result.current.trackJob(terminalJob)
      })
      mock.setStatus(async () => statusWith(null))
      await act(async () => {
        await result.current.refreshStatus()
      })
      await waitFor(() => expect(result.current.job).toBeNull())
    } finally {
      unmount()
    }
  })
})
