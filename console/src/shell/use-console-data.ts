import { useCallback, useEffect, useRef, useState } from 'react'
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

/** The shared job slot and its monotonic selection sequence, readable by async work. */
interface JobSlotState {
  sequence: number
  job: Job | null
  /** The selection sequence owned by an in-flight startBuild/startSync, or null. */
  pendingStart: number | null
}

interface JobSlotRef {
  current: JobSlotState
}

interface ConsoleStatusInternal extends ConsoleStatus {
  /**
   * The job selection sequence in force when the current status response was
   * requested. A status response whose sequence is older than the current
   * slot cannot replace a job tracked or started after its request began.
   */
  statusJobSequence: number
}

interface StatusSnapshot {
  report: StatusReport
  jobSequence: number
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
function useConsoleStatus(api: ApiClient, jobState: JobSlotRef): ConsoleStatusInternal {
  const [snapshot, setSnapshot] = useState<StatusSnapshot | null>(null)
  const [statusError, setStatusError] = useState<ApiError | null>(null)
  const [counts, setCounts] = useState<Record<string, number | null>>({})
  const [syncLabel, setSyncLabel] = useState('No sync yet')
  const requestSequence = useRef(0)
  const refreshStatus = useCallback(async () => {
    const request = ++requestSequence.current
    const jobSequence = jobState.current.sequence
    try {
      const report = await api.status()
      if (request !== requestSequence.current) return
      setSnapshot({ report, jobSequence })
      setStatusError(null)
    } catch (error) {
      if (request !== requestSequence.current) return
      setStatusError(error as ApiError)
    }
  }, [api, jobState])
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
  return {
    status: snapshot?.report ?? null,
    statusError,
    counts,
    syncLabel,
    refreshStatus,
    refreshCounts,
    statusJobSequence: snapshot?.jobSequence ?? -1,
  }
}

/** The shared build job: reattached from the server, polled while it runs, with a clock for its tray. */
function useBuildJob(
  api: ApiClient,
  jobPollMs: number,
  workspace: ConsoleStatusInternal,
  jobState: JobSlotRef,
): Pick<ConsoleData, 'job' | 'graphVersion' | 'now' | 'startBuild' | 'startSync' | 'trackJob'> {
  const { status, statusJobSequence, refreshStatus, refreshCounts } = workspace
  const [job, setJob] = useState<Job | null>(null)
  const [graphVersion, setGraphVersion] = useState(0)
  const now = useTrayClock(job)
  /** Select a new job: bump the sequence so earlier async responses are stale. */
  const applyJob = useCallback(
    (next: Job | null): void => {
      jobState.current = {
        sequence: jobState.current.sequence + 1,
        job: next,
        pendingStart: null,
      }
      setJob(next)
    },
    [jobState],
  )
  /** Claim the next selection sequence for a user start action. */
  const beginStart = useCallback((): number => {
    const sequence = jobState.current.sequence + 1
    jobState.current = {
      sequence,
      job: jobState.current.job,
      pendingStart: sequence,
    }
    return sequence
  }, [jobState])
  const trackJob = useCallback(
    (next: Job): void => {
      applyJob(next)
    },
    [applyJob],
  )
  const startBuild = useStartBuild(api, jobState, beginStart, applyJob)
  const startSync = useStartSync(api, jobState, beginStart, applyJob)

  // Adopt the server's active job on load and on focus when no job is held,
  // when the held job is terminal, or when a different active job is reported.
  // A status response requested before a newer tracked or started job is
  // stale and cannot replace it, and a same-id report never resurrects or
  // regresses a terminal job.
  useEffect(() => {
    if (statusJobSequence !== jobState.current.sequence) return
    // A pending start owns this sequence: a status response, especially a
    // fresh null, must not clear the slot or invalidate the start's landing.
    if (jobState.current.pendingStart !== null) return
    const current = jobState.current.job
    const reported = status?.job
    if (reported === null || reported === undefined) {
      if (current !== null && isTerminal(current.state)) applyJob(null)
      return
    }
    if (current === null) {
      applyJob(reported)
      return
    }
    if (current.id === reported.id) return
    if (isTerminal(current.state)) {
      applyJob(reported)
      return
    }
    applyJob(reported)
  }, [status, statusJobSequence, applyJob, jobState])

  // Poll the running job; the last answer is the result everywhere on screen.
  // A poll that started before a newer job selection is stale and ignored.
  useEffect(() => {
    if (job === null || isTerminal(job.state)) return
    let cancelled = false
    const pollSequence = jobState.current.sequence
    const pollJobId = job.id
    const timer = setTimeout(async () => {
      try {
        const next = await api.job(pollJobId)
        if (cancelled) return
        if (jobState.current.sequence !== pollSequence) return
        if (jobState.current.pendingStart !== null) return
        if (jobState.current.job?.id !== pollJobId) return
        jobState.current.job = next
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
  }, [job, api, jobPollMs, refreshStatus, refreshCounts, jobState])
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

/**
 * Starts the shared build job, and turns a refused start into a failed job to
 * show. Starting bumps the selection sequence immediately so a status or poll
 * response started before the click cannot land ahead of the job request.
 */
function useStartBuild(
  api: ApiClient,
  jobState: JobSlotRef,
  beginStart: () => number,
  applyJob: (job: Job) => void,
): () => void {
  return useCallback(() => {
    const sequence = beginStart()
    void (async () => {
      try {
        const next = await api.startBuild()
        if (jobState.current.sequence !== sequence) return
        applyJob(next)
      } catch (error) {
        if (jobState.current.sequence !== sequence) return
        applyJob(failedStartJob(error as ApiError))
      }
    })()
  }, [api, beginStart, applyJob, jobState])
}

/** Starts the shared sync job, and turns a refused start into a failed job to show. */
function useStartSync(
  api: ApiClient,
  jobState: JobSlotRef,
  beginStart: () => number,
  applyJob: (job: Job) => void,
): () => void {
  return useCallback(() => {
    const sequence = beginStart()
    void (async () => {
      try {
        const next = await api.startSync()
        if (jobState.current.sequence !== sequence) return
        applyJob(next)
      } catch (error) {
        if (jobState.current.sequence !== sequence) return
        applyJob(failedStartJob(error as ApiError, 'sync'))
      }
    })()
  }, [api, beginStart, applyJob, jobState])
}

/** Everything the shell reads from the server, in one place. */
export function useConsoleData(api: ApiClient, jobPollMs: number): ConsoleData {
  const jobState = useRef<JobSlotState>({ sequence: 0, job: null, pendingStart: null })
  const workspace = useConsoleStatus(api, jobState)
  const build = useBuildJob(api, jobPollMs, workspace, jobState)
  return { ...workspace, ...build }
}
