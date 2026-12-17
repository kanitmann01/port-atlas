import { type Dispatch, type SetStateAction, useCallback, useEffect, useState } from 'react'
import type { ApiClient, ApiError } from '../api/client.ts'
import { isTerminal, type Job, type StatusReport } from '../api/types.ts'

export interface ConsoleStatus {
  status: StatusReport | null
  statusError: ApiError | null
  counts: Record<string, number | null>
  /** The top-bar sync age words (ticket #15), from the counts overview. */
  syncLabel: string
  refreshStatus(): Promise<void>
  refreshCounts(): Promise<void>
}

export interface ConsoleData extends ConsoleStatus {
  job: Job | null
  graphVersion: number
  now: number
  startBuild(): void
  startSync(): void
  /** Adopt a job started by a screen (a swarm retry) into the shared shell slot. */
  trackJob(job: Job): void
}

/** A short age in words: 42s, 3m, 5h, 2d, as the status lines read it. */
export function ageWords(ageMs: number): string {
  const seconds = Math.max(0, Math.floor(ageMs / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

/**
 * The top-bar sync label (ticket #15): when the last sync happened, in age
 * words, or the honest never-synced words before the first one. The time
 * comes from the counts overview, whose tickets group the server fills
 * from the same synced ledger the Tickets screen reads.
 */
export function syncAgeLabel(lastSyncAt: string | null, now: Date = new Date()): string {
  if (lastSyncAt === null) return 'No sync yet'
  const parsed = Date.parse(lastSyncAt)
  if (Number.isNaN(parsed)) return 'No sync yet'
  return `Synced ${ageWords(Math.max(0, now.getTime() - parsed))} ago`
}

function failedStartJob(error: ApiError, kind: 'build' | 'sync' = 'build'): Job {
  const at = new Date().toISOString()
  return {
    id: kind === 'sync' ? 'sync-not-started' : 'build-not-started',
    name: kind === 'sync' ? 'Sync GitHub tickets' : 'Build graph',
    type: kind,
    state: 'failed',
    startedBy: 'console',
    done: 0,
    total: null,
    phase: null,
    runner: null,
    model: null,
    task: null,
    parentJobId: null,
    runId: null,
    createdAt: at,
    startedAt: at,
    endedAt: at,
    error: {
      code: error.code,
      message: error.message,
      ...(error.why === undefined ? {} : { why: error.why }),
      ...(error.fix === undefined ? {} : { fix: error.fix }),
      ...(error.preserved === undefined ? {} : { preserved: error.preserved }),
    },
    preserved: error.preserved ?? null,
    slices: [],
    failedSlices: [],
  }
}

/** The workspace status and the rail counts, read on load and when the window regains focus. */
function useConsoleStatus(api: ApiClient): ConsoleStatus {
  const [status, setStatus] = useState<StatusReport | null>(null)
  const [statusError, setStatusError] = useState<ApiError | null>(null)
  const [counts, setCounts] = useState<Record<string, number | null>>({})
  const [syncLabel, setSyncLabel] = useState('No sync yet')
  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await api.status())
      setStatusError(null)
    } catch (error) {
      setStatusError(error as ApiError)
    }
  }, [api])
  const refreshCounts = useCallback(async () => {
    try {
      const body = await api.counts()
      setCounts(body.counts)
      setSyncLabel(syncAgeLabel(body.overview?.tickets.lastSyncAt ?? null))
    } catch {
      // The rail keeps its last counts; the next refresh fills them again.
    }
  }, [api])
  useEffect(() => {
    void refreshStatus()
    void refreshCounts()
  }, [refreshStatus, refreshCounts])
  useEffect(() => {
    const onFocus = (): void => {
      void refreshStatus()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshStatus])
  return { status, statusError, counts, syncLabel, refreshStatus, refreshCounts }
}

/** The shared build job: reattached from the server, polled while it runs, with a clock for its tray. */
function useBuildJob(
  api: ApiClient,
  jobPollMs: number,
  workspace: ConsoleStatus,
): Pick<ConsoleData, 'job' | 'graphVersion' | 'now' | 'startBuild' | 'startSync' | 'trackJob'> {
  const { status, refreshStatus, refreshCounts } = workspace
  const [job, setJob] = useState<Job | null>(null)
  const [graphVersion, setGraphVersion] = useState(0)
  const now = useTrayClock(job)
  const startBuild = useStartBuild(api, setJob)
  const startSync = useStartSync(api, setJob)
  const trackJob = useCallback((next: Job): void => {
    setJob(next)
  }, [])
  // Adopt the server's active job on load and on focus when no job is held,
  // when the held job is terminal, or when a different active job is reported.
  useEffect(() => {
    const reported = status?.job
    if (reported === null || reported === undefined) return
    setJob((current) => {
      if (current === null) return reported
      if (isTerminal(current.state)) return reported
      if (current.id !== reported.id) return reported
      return current
    })
  }, [status])
  // Poll the running job; the last answer is the result everywhere on screen.
  useEffect(() => {
    if (job === null || isTerminal(job.state)) return
    let cancelled = false
    const timer = setTimeout(async () => {
      try {
        const next = await api.job(job.id)
        if (cancelled) return
        setJob(next)
        if (isTerminal(next.state)) {
          setGraphVersion((version) => version + 1)
          void refreshStatus()
          void refreshCounts()
        }
      } catch {
        // A transient read failure leaves the job as it was; the next tick retries.
      }
    }, jobPollMs)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [job, api, jobPollMs, refreshStatus, refreshCounts])
  return { job, graphVersion, now, startBuild, startSync, trackJob }
}

/**
 * The tray clock: ticks once a second while a job is queued or running, and
 * refreshes `now` as soon as a job appears. Polls replace the job object
 * every tick, so the effect keys on the job id and active flag only; an
 * object-identity dependency would clear and restart the interval before it
 * could ever fire.
 */
function useTrayClock(job: Job | null): number {
  const [now, setNow] = useState(() => Date.now())
  const jobId = job !== null && !isTerminal(job.state) ? job.id : null
  useEffect(() => {
    if (jobId === null) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [jobId])
  return now
}

/** Starts the shared build job, and turns a refused start into a failed job to show. */
function useStartBuild(api: ApiClient, setJob: Dispatch<SetStateAction<Job | null>>): () => void {
  return useCallback(() => {
    void (async () => {
      try {
        setJob(await api.startBuild())
      } catch (error) {
        setJob(failedStartJob(error as ApiError))
      }
    })()
  }, [api, setJob])
}

/** Starts the shared sync job, and turns a refused start into a failed job to show. */
function useStartSync(api: ApiClient, setJob: Dispatch<SetStateAction<Job | null>>): () => void {
  return useCallback(() => {
    void (async () => {
      try {
        setJob(await api.startSync())
      } catch (error) {
        setJob(failedStartJob(error as ApiError, 'sync'))
      }
    })()
  }, [api, setJob])
}

/** Everything the shell reads from the server, in one place. */
export function useConsoleData(api: ApiClient, jobPollMs: number): ConsoleData {
  const workspace = useConsoleStatus(api)
  const build = useBuildJob(api, jobPollMs, workspace)
  return { ...workspace, ...build }
}
