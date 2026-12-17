import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { ApiError as ApiErrorClass } from '../api/client.ts'
import {
  type EventsPage,
  isTerminal,
  type Job,
  type JobListPage,
  type JobSlice,
  type JobSliceState,
  type JobState,
} from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { GridBody } from '../kit/GridBody.tsx'
import { Icon } from '../kit/Icon.tsx'
import { Select } from '../kit/Select.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { TableHeader } from '../kit/TableHeader.tsx'
import type { ScreenProps } from '../shell/screen-props.ts'
import { FirstRunScreen } from './FirstRunScreen.tsx'

/** Rows per page on this screen; the route pages the rest, older jobs included. */
export const RUNS_PAGE_SIZE = 25

/**
 * The six job states in the plain async language of the design master's Jobs
 * section: `queued` reads as waiting, the rest keep their contract names.
 * Each label is a word plus its own shape in JobStateTag, never colour alone.
 */
export const JOB_STATE_LABELS: Record<JobState, string> = {
  queued: 'Waiting',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  partial: 'Partial',
  cancelled: 'Cancelled',
}

const JOB_STATES: JobState[] = ['queued', 'running', 'succeeded', 'failed', 'partial', 'cancelled']

const STATE_SHAPES: Record<JobState, ReactNode> = {
  queued: <circle cx="6" cy="6" r="4" strokeDasharray="1.5 1.5" />,
  running: (
    <>
      <circle cx="6" cy="6" r="4" />
      <path d="M6 2a4 4 0 0 1 0 8z" fill="currentColor" stroke="none" />
    </>
  ),
  succeeded: (
    <>
      <rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1" />
      <path d="M4 6l1.5 1.5L8.2 4.7" />
    </>
  ),
  failed: <path d="M3.5 3.5l5 5M8.5 3.5l-5 5" />,
  partial: (
    <>
      <circle cx="6" cy="6" r="4" />
      <path d="M6 2v8" />
    </>
  ),
  cancelled: <path d="M2.5 6h7" />,
}

/** One job state: its word plus its own shape, in the quiet tag tone. */
export function JobStateTag({ state }: { state: JobState }) {
  return (
    <span
      data-job-state={state}
      className="inline-flex min-h-5 items-center gap-1 rounded-pill border border-rule px-1.5 text-caption whitespace-nowrap text-text-2"
    >
      <svg
        viewBox="0 0 12 12"
        aria-hidden="true"
        focusable="false"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.4}
        strokeLinecap="round"
        strokeLinejoin="round"
        className="h-3 w-3 flex-none"
      >
        {STATE_SHAPES[state]}
      </svg>
      {JOB_STATE_LABELS[state]}
    </span>
  )
}

/** Elapsed time between two ISO stamps, or null when either is missing. */
export function formatDuration(startedAt: string | null, endedAt: string | null): string | null {
  if (startedAt === null || endedAt === null) return null
  const elapsed = Date.parse(endedAt) - Date.parse(startedAt)
  if (!Number.isFinite(elapsed) || elapsed < 0) return null
  const seconds = Math.floor(elapsed / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  if (minutes < 60) return `${minutes}m ${String(rest).padStart(2, '0')}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`
}

/**
 * Real progress only: a done count against a real total, with the percent
 * capped at 95 until the job is terminal (the design master's Jobs rule).
 * Succeeded, failed, partial and cancelled jobs show their actual terminal
 * coverage; without a total the phase label carries the progress, never a
 * guess.
 */
export function progressText(job: Job): string {
  const phase = job.phase ?? 'No phase recorded'
  if (job.total === null) return phase
  const raw = job.total === 0 ? 100 : Math.round((job.done / job.total) * 100)
  const percent = isTerminal(job.state) ? raw : Math.min(95, raw)
  return `${phase}: ${job.done} of ${job.total} (${percent}%)`
}

/** Whether a settled swarm job carries a result document the detail can open. */
export function hasJobResult(job: Job): boolean {
  return job.type === 'swarm' && job.slices.length > 0 && isTerminal(job.state)
}

/** Whether a terminal swarm job has failed or unstarted slices left to retry. */
export function canRetrySwarmJob(job: Job): boolean {
  if (job.type !== 'swarm') return false
  if (job.state !== 'failed' && job.state !== 'partial' && job.state !== 'cancelled') return false
  if (job.slices.length === 0) return false
  return job.slices.some((slice) => slice.state !== 'succeeded' && slice.state !== 'cached')
}

/** How often the Runs screen refreshes while a queued or running job is on screen. */
export const RUNS_POLL_MS = 1000

/** One slice state in plain words, carrying its own shape beside the word. */
export const SLICE_STATE_LABELS: Record<JobSliceState, string> = {
  pending: 'Waiting',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cached: 'Cached',
  skipped: 'Skipped',
}

const SLICE_STATE_SHAPES: Record<JobSliceState, ReactNode> = {
  pending: <circle cx="6" cy="6" r="4" strokeDasharray="1.5 1.5" />,
  running: (
    <>
      <circle cx="6" cy="6" r="4" />
      <path d="M6 2a4 4 0 0 0 0 8z" fill="currentColor" stroke="none" />
    </>
  ),
  succeeded: (
    <>
      <rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1" />
      <path d="M4 6l1.5 1.5L8.2 4.7" />
    </>
  ),
  failed: <path d="M3.5 3.5l5 5M8.5 3.5l-5 5" />,
  cached: (
    <>
      <circle cx="6" cy="6" r="4" />
      <path d="M4.2 6l1.2 1.2 2.4-2.6" />
    </>
  ),
  skipped: <path d="M2.5 6h7" />,
}

/** One slice state: its word plus its own shape, in the quiet tag tone. */
export function SliceStateTag({ state }: { state: JobSliceState }) {
  return (
    <span
      data-slice-state={state}
      className="inline-flex min-h-5 flex-none items-center gap-1 rounded-pill border border-rule px-1.5 text-caption whitespace-nowrap text-text-2"
    >
      <svg
        viewBox="0 0 12 12"
        aria-hidden="true"
        focusable="false"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.4}
        strokeLinecap="round"
        strokeLinejoin="round"
        className="h-3 w-3 flex-none"
      >
        {SLICE_STATE_SHAPES[state]}
      </svg>
      {SLICE_STATE_LABELS[state]}
    </span>
  )
}

/**
 * The runs destination (ticket #99): job history over GET /api/jobs, newest
 * first, paged by limit and offset (25 rows a page here) so older jobs stay
 * reachable instead of hidden by a truncation cap. The screen reads history
 * and starts nothing, with one exception: a failed BUILD job's detail offers
 * the shell's user-started build action as its retry, beside its error and
 * preserved content. Other job types name, in plain words, the exact
 * command that reruns them (ticket 155). Below the job history, the
 * newest event-log records show what happened between jobs (ticket 155).
 * A swarm job's record carries the runner and model that ran it, shown in the
 * list and the detail, and its canonical per-slice state while live and after
 * it settles (ticket 204); a job with neither runner nor model (a build)
 * reads as not recorded, never guessed. While a queued or running job is on
 * screen the list refreshes itself, so live swarm progress and cancels are
 * shown without a manual reload.
 */
export function RunsBrowser(props: ScreenProps) {
  const { api, status, job, startBuild, onTrackJob, onNavigate, onSummary, onChips, keyHandler } =
    props
  const { graphVersion, urlParams, onUrlParams, onFocusRecord } = props
  const [page, setPage] = useState<JobListPage | null>(null)
  const [error, setError] = useState<ApiErrorClass | null>(null)
  const [retrying, setRetrying] = useState(false)
  const [cancellingId, setCancellingId] = useState<string | null>(null)
  const [cancelError, setCancelError] = useState<string | null>(null)
  const [retryingId, setRetryingId] = useState<string | null>(null)
  const [retryError, setRetryError] = useState<{
    id: string
    code: string
    message: string
  } | null>(null)
  const [retryNotice, setRetryNotice] = useState<string | null>(null)
  // Orders overlapping retry requests so an older response cannot replace a
  // newer retry in the shared job slot or selection.
  const retryRequestRef = useRef(0)
  // URL state (ticket 21): seed filter, page and focus once from the link.
  const [stateFilter, setStateFilter] = useState<'all' | JobState>(() =>
    urlParams?.state !== undefined &&
    (urlParams.state === 'all' || JOB_STATES.includes(urlParams.state as JobState))
      ? (urlParams.state as 'all' | JobState)
      : 'all',
  )
  const [offset, setOffset] = useState(() => {
    const parsed = Number(urlParams?.offset ?? '0')
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
  })
  const [selectedId, setSelectedId] = useState<string | null>(() => urlParams?.focus ?? null)
  const linkedFocusRef = useRef<string | null>(urlParams?.focus ?? null)
  const linkedCheckedRef = useRef(false)
  const [linkedNote, setLinkedNote] = useState<string | null>(null)
  const [loadedAt, setLoadedAt] = useState<Date | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const [eventsPage, setEventsPage] = useState<EventsPage | null>(null)
  const [eventsError, setEventsError] = useState<string | null>(null)

  const load = useCallback(async (): Promise<void> => {
    try {
      const loaded = await api.jobs({
        limit: RUNS_PAGE_SIZE,
        offset,
        ...(stateFilter === 'all' ? {} : { state: stateFilter }),
      })
      setPage(loaded)
      setError(null)
      setLoadedAt(new Date())
    } catch (cause) {
      setError(cause instanceof ApiErrorClass ? cause : (cause as ApiErrorClass))
    }
  }, [api, offset, stateFilter])

  // biome-ignore lint/correctness/useExhaustiveDependencies: a finished job bumps graphVersion to refetch.
  useEffect(() => {
    void load()
  }, [load, graphVersion, refreshTick])

  const loadEvents = useCallback(async (): Promise<void> => {
    try {
      setEventsPage(await api.events(25))
      setEventsError(null)
    } catch (cause) {
      setEventsError(
        cause instanceof ApiErrorClass ? cause.message : 'The recent events did not load',
      )
    }
  }, [api])

  // biome-ignore lint/correctness/useExhaustiveDependencies: events refetch with the jobs they explain.
  useEffect(() => {
    void loadEvents()
  }, [loadEvents, graphVersion, refreshTick])

  const retry = useCallback(async (): Promise<void> => {
    setRetrying(true)
    try {
      await load()
    } finally {
      setRetrying(false)
    }
  }, [load])

  const refresh = useCallback((): void => {
    setRefreshTick((tick) => tick + 1)
  }, [])

  const stopJob = useCallback(
    async (id: string): Promise<void> => {
      setCancellingId(id)
      setCancelError(null)
      try {
        await api.cancelJob(id)
      } catch (cause) {
        setCancelError(
          cause instanceof ApiErrorClass ? cause.message : 'The job could not be stopped',
        )
      } finally {
        setCancellingId(null)
        await load()
      }
    },
    [api, load],
  )

  const retryRun = useCallback(
    async (id: string): Promise<void> => {
      const request = retryRequestRef.current + 1
      retryRequestRef.current = request
      setRetryingId(id)
      setRetryError(null)
      setRetryNotice(null)
      try {
        const created = await api.retryJob(id)
        if (retryRequestRef.current !== request) return
        onTrackJob?.(created)
        setStateFilter('all')
        setOffset(0)
        setSelectedId(created.id)
        setRetryNotice(`Retry started as job ${created.id}, linked to job ${id}.`)
        setRefreshTick((tick) => tick + 1)
      } catch (cause) {
        if (retryRequestRef.current !== request) return
        setRetryError(
          cause instanceof ApiErrorClass
            ? { id, code: cause.code, message: cause.message }
            : { id, code: 'CONSOLE_OFFLINE', message: 'The retry could not start' },
        )
      } finally {
        if (retryRequestRef.current === request) setRetryingId(null)
      }
    },
    [api, onTrackJob],
  )

  const rows = (page?.jobs ?? []).map((row) => (job !== null && row.id === job.id ? job : row))
  const selected = rows.find((row) => row.id === selectedId) ?? rows[0] ?? null
  const selectedRowId = selected?.id ?? null
  const activeJob =
    job !== null && (job.state === 'queued' || job.state === 'running')
      ? job
      : (rows.find((row) => row.state === 'queued' || row.state === 'running') ?? null)
  const activeJobId = activeJob?.id ?? null

  // While a queued or running job is on screen, refresh the page so live
  // swarm slices, phase and progress move without a manual reload. The timer
  // keeps running across a transient failed read and stops once every job on
  // screen is terminal or the screen unmounts.
  useEffect(() => {
    if (activeJobId === null) return
    const timer = setInterval(() => {
      void load()
      void loadEvents()
    }, RUNS_POLL_MS)
    return () => clearInterval(timer)
  }, [activeJobId, load, loadEvents])

  // URL state (ticket 21): write state, page and focus back as they change,
  // report the focused record, and note a stale linked focus once settled.
  useEffect(() => {
    onUrlParams?.({
      state: stateFilter === 'all' ? null : stateFilter,
      offset: offset === 0 ? null : String(offset),
      focus: selectedRowId,
    })
  }, [offset, onUrlParams, selectedRowId, stateFilter])

  useEffect(() => {
    onFocusRecord?.(
      selected === null
        ? null
        : {
            kind: 'run',
            id: selected.id,
            label: selected.name,
            destination: 'runs',
          },
    )
  }, [onFocusRecord, selected])

  useEffect(() => {
    return () => onFocusRecord?.(null)
  }, [onFocusRecord])

  useEffect(() => {
    const linked = linkedFocusRef.current
    if (
      linked === null ||
      linkedCheckedRef.current ||
      page === null ||
      page.total === 0 ||
      rows.length === 0
    ) {
      return
    }
    linkedCheckedRef.current = true
    if (!rows.some((row) => row.id === linked)) {
      setLinkedNote(
        `The linked job ${linked} is not on this page, so the first job here is selected instead.`,
      )
    }
  }, [page, rows])

  useEffect(() => {
    if (page !== null) onSummary(`${offset + rows.length} of ${page.total} jobs`)
  }, [offset, onSummary, page, rows.length])

  useEffect(() => {
    if (stateFilter === 'all') {
      onChips([])
      return
    }
    onChips([
      {
        key: 'state',
        label: `State: ${JOB_STATE_LABELS[stateFilter]}`,
        onRemove: () => {
          setStateFilter('all')
          setOffset(0)
          setSelectedId(null)
        },
      },
    ])
  }, [onChips, stateFilter])

  const focusRowByIndex = useCallback(
    (index: number): void => {
      const row = rows[index]
      if (row === undefined) return
      setSelectedId(row.id)
      document.querySelector<HTMLElement>(`[data-grid-row="${row.id}"]`)?.focus()
    },
    [rows],
  )

  useEffect(() => {
    keyHandler.current = {
      move: (delta) => {
        const current =
          selectedRowId === null ? -1 : rows.findIndex((row) => row.id === selectedRowId)
        focusRowByIndex(current < 0 ? 0 : Math.min(rows.length - 1, Math.max(0, current + delta)))
      },
      peek: () =>
        focusRowByIndex(
          selectedRowId === null ? 0 : rows.findIndex((row) => row.id === selectedRowId),
        ),
      open: () => {
        if (selectedRowId !== null) setSelectedId(selectedRowId)
      },
    }
    return () => {
      keyHandler.current = null
    }
  }, [focusRowByIndex, keyHandler, rows, selectedRowId])

  const clearFilter = (): void => {
    setStateFilter('all')
    setOffset(0)
    setSelectedId(null)
  }

  const changeFilter = (value: string): void => {
    setStateFilter(value === 'all' ? 'all' : (value as JobState))
    setOffset(0)
    setSelectedId(null)
  }

  const turnPage = (nextOffset: number): void => {
    setOffset(nextOffset)
    setSelectedId(null)
  }

  if (error !== null && page === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <ErrorPanel
          error={error}
          onRetry={() => void retry()}
          retrying={retrying}
          title="Runs did not load"
        />
      </div>
    )
  }

  if (page === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        <Skeleton rows={8} label="Loading jobs" />
      </div>
    )
  }

  if (page.total === 0 && stateFilter === 'all') {
    return (
      <div className="flex flex-col gap-6 px-6 py-5 max-[1000px]:px-4">
        <FirstRunScreen
          screen="runs"
          status={status}
          job={job}
          startBuild={startBuild}
          onNavigate={onNavigate}
        />
        {/* Events can exist before any job does (ticket 169): a build or a
            review appends one without starting a job, so the zero-jobs
            first run still shows what happened. With no events either,
            RecentEvents says so plainly instead of hiding. */}
        <RecentEvents page={eventsPage} error={eventsError} onRetry={() => void loadEvents()} />
      </div>
    )
  }

  const shownFrom = page.total === 0 ? 0 : offset + 1
  const shownTo = offset + rows.length

  return (
    <div className="flex min-h-0 flex-col gap-3 px-6 py-5 max-[1000px]:px-4">
      {linkedNote === null ? null : (
        <p
          role="note"
          className="flex flex-wrap items-center gap-2 rounded-card border border-rule-strong bg-surface-2 px-3 py-2 text-body-sm text-text-2"
        >
          <span className="min-w-0 flex-1">{linkedNote}</span>
          <Button variant="quiet" onClick={() => setLinkedNote(null)}>
            Dismiss link note
          </Button>
        </p>
      )}
      {retryNotice === null ? null : (
        <p
          role="note"
          className="flex flex-wrap items-center gap-2 rounded-card border border-rule-strong bg-surface-2 px-3 py-2 text-body-sm text-text-2"
        >
          <span className="min-w-0 flex-1">{retryNotice}</span>
          <Button variant="quiet" onClick={() => setRetryNotice(null)}>
            Dismiss retry note
          </Button>
        </p>
      )}
      {activeJob !== null ? (
        <p className="flex flex-wrap items-center gap-2 rounded-card border border-rule-strong bg-surface-2 px-3 py-2 text-body-sm text-text-2">
          <Icon name="clock" className="text-text" />
          Active job: {activeJob.name} is {JOB_STATE_LABELS[activeJob.state].toLowerCase()}
          {activeJob.phase === null ? '' : ` (${activeJob.phase})`}
          {activeJob.total === null ? '' : `, ${activeJob.done} of ${activeJob.total}`}, labelled
          from the last poll
          {loadedAt === null ? '' : ` at ${loadedAt.toLocaleTimeString()}`}. This refreshes while
          the job runs.
          <Button onClick={refresh}>Refresh runs</Button>
        </p>
      ) : null}
      {error !== null ? (
        <section
          aria-label="Runs refresh failed"
          className="flex flex-col gap-1 rounded-card border border-bad px-3 py-2"
        >
          <p className="text-body-sm font-semibold text-text">
            The history could not be refreshed: {error.message}
          </p>
          {error.why === undefined ? null : (
            <p className="text-body-sm break-words text-muted">Why: {error.why}</p>
          )}
          <p className="font-mono text-caption text-text">{error.code}</p>
          <p className="text-body-sm text-muted">
            The rows below are from the last successful read and are preserved.
          </p>
          <div>
            <Button onClick={() => void retry()} pending={retrying}>
              Retry loading
            </Button>
          </div>
        </section>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <Select
          label="Job state filter"
          value={stateFilter}
          options={[
            { value: 'all', label: 'All states' },
            ...JOB_STATES.map((state) => ({
              value: state,
              label: `${JOB_STATE_LABELS[state]} (${page.states.find((option) => option.value === state)?.count ?? 0})`,
            })),
          ]}
          onChange={changeFilter}
        />
        <Button onClick={refresh}>Refresh runs</Button>
        <p className="max-w-[52ch] text-body-sm text-muted">
          Newest first, {RUNS_PAGE_SIZE} rows a page. Cells truncate, with the full text on the cell
          and in the detail beside the table.
        </p>
        <p className="text-caption text-muted" aria-live="polite">
          {loadedAt === null
            ? 'Not read yet.'
            : `Updated ${loadedAt.toLocaleTimeString()} from the last poll.`}
        </p>
      </div>
      {page.total === 0 ? (
        <section aria-label="No jobs match the current filter">
          <div className="grid min-h-[min(40vh,320px)] content-center justify-items-center gap-2 rounded-card border border-dashed border-rule-strong p-8 text-center">
            <h2 className="text-title font-semibold text-text">No jobs match this filter</h2>
            <p className="max-w-[52ch] text-body-sm text-muted">
              No job is in the{' '}
              {stateFilter === 'all' ? 'any' : JOB_STATE_LABELS[stateFilter].toLowerCase()} state.
              Jobs exist without this filter; clear it to see every job again.
            </p>
            <div className="mt-1 flex flex-wrap justify-center gap-2">
              <Button onClick={clearFilter}>Clear filter</Button>
            </div>
          </div>
        </section>
      ) : (
        <>
          <div className="flex flex-col gap-4 min-[1400px]:flex-row">
            <div className="min-w-0 flex-1 overflow-x-auto">
              <div className="min-w-[1080px]">
                <TableHeader columns={COLUMNS} />
                <GridBody
                  label="Job history"
                  columns={COLUMNS}
                  rows={rows.map(toGridRow)}
                  selectedId={selectedRowId ?? undefined}
                  onSelect={setSelectedId}
                  onOpen={setSelectedId}
                />
              </div>
            </div>
            {selected === null ? null : (
              <JobDetail
                job={selected}
                onRetryBuild={startBuild}
                onStop={() => void stopJob(selected.id)}
                stopping={cancellingId === selected.id}
                stopError={cancellingId === null ? cancelError : null}
                onRetryRun={() => void retryRun(selected.id)}
                retrying={retryingId === selected.id}
                retryError={
                  retryError !== null && retryError.id === selected.id ? retryError : null
                }
              />
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-body-sm text-text-2" aria-live="polite">
              Showing {shownFrom} to {shownTo} of {page.total} jobs ({RUNS_PAGE_SIZE} per page,
              newest first).
              {page.hasMore ? ' Older jobs are on the next page: use Next page to reach them.' : ''}
            </p>
            <Button disabled={offset === 0} onClick={() => turnPage(offset - RUNS_PAGE_SIZE)}>
              Previous page
            </Button>
            <Button disabled={!page.hasMore} onClick={() => turnPage(offset + RUNS_PAGE_SIZE)}>
              Next page
            </Button>
          </div>
        </>
      )}
      <RecentEvents page={eventsPage} error={eventsError} onRetry={() => void loadEvents()} />
      <p className="text-caption text-muted">
        Arrow keys, j and k, Home, End and PageUp and PageDown move between rows. Enter on a row
        opens its detail beside the table.
      </p>
    </div>
  )
}

const COLUMNS = [
  { key: 'job', label: 'Job', grow: true },
  { key: 'state', label: 'State', width: 'w-44 flex-none' },
  { key: 'started', label: 'Started', width: 'w-52 flex-none' },
  { key: 'finished', label: 'Finished and duration', width: 'w-48 flex-none' },
  { key: 'progress', label: 'Phase and progress', width: 'w-64 flex-none' },
  { key: 'runner', label: 'Runner and model', width: 'w-44 flex-none' },
  { key: 'startedBy', label: 'Started by', width: 'w-36 flex-none' },
]

/** The runner and model a job ran under, or that none was recorded. */
function runnerModelText(job: Job): string {
  if (job.runner === null) return 'Not recorded'
  return job.model === null ? job.runner : `${job.runner} · ${job.model}`
}

function toGridRow(job: Job) {
  const started = job.startedAt ?? job.createdAt
  const duration = formatDuration(job.startedAt ?? job.createdAt, job.endedAt)
  return {
    id: job.id,
    ariaLabel: `${job.name}, ${JOB_STATE_LABELS[job.state]}, started by ${job.startedBy} at ${started}`,
    cells: [
      <span key="job" className="flex min-w-0 items-baseline gap-2">
        <span className="truncate text-text" title={job.name}>
          {job.name}
        </span>
        <span className="flex-none font-mono text-caption text-muted" title={job.id}>
          {job.type}
        </span>
      </span>,
      <span key="state" className="flex min-w-0 items-center gap-1.5">
        <JobStateTag state={job.state} />
        {job.state === 'failed' && job.error !== null ? (
          <span className="truncate font-mono text-caption text-muted" title={job.error.code}>
            {job.error.code}
          </span>
        ) : null}
      </span>,
      <span key="started" className="block truncate" title={started}>
        {started}
      </span>,
      <span key="finished" className="flex min-w-0 flex-col" title={job.endedAt ?? 'Not finished'}>
        <span className="truncate">{job.endedAt ?? 'Not finished yet'}</span>
        {duration === null ? null : (
          <span className="truncate text-caption text-muted">Duration {duration}</span>
        )}
      </span>,
      <span key="progress" className="block truncate" title={progressText(job)}>
        {progressText(job)}
      </span>,
      <span key="runner" className="block truncate" title={runnerModelText(job)}>
        {runnerModelText(job)}
      </span>,
      <span key="startedBy" className="block truncate" title={job.startedBy}>
        {job.startedBy}
      </span>,
    ],
  }
}

/**
 * The newest event-log records (ticket 155): what happened between the
 * jobs above, newest first. Kind, subject, actor and time in words; the
 * full before and after payloads stay in registry/events.jsonl.
 */
function RecentEvents({
  page,
  error,
  onRetry,
}: {
  page: EventsPage | null
  error: string | null
  onRetry(): void
}) {
  return (
    <section aria-label="Recent events" className="flex flex-col gap-2">
      <h2 className="text-body font-semibold text-text">Recent events</h2>
      {error !== null ? (
        <p className="text-body-sm break-words text-bad">
          The recent events did not load ({error}). The job history above is unaffected.
          <span className="ml-2">
            <Button onClick={onRetry}>Retry loading events</Button>
          </span>
        </p>
      ) : page === null ? (
        <Skeleton rows={3} label="Loading recent events" />
      ) : page.total === 0 ? (
        <p className="text-body-sm text-muted">
          No events are recorded yet. Actions such as builds, reviews, queue assignments and porting
          runs append one here as they happen.
        </p>
      ) : (
        <>
          <ul className="flex list-none flex-col gap-1 p-0">
            {page.events.map((event) => (
              <li
                key={`${event.time}-${event.kind}-${event.subjectId}-${event.actor}`}
                className="text-body-sm break-words text-text-2"
              >
                <span className="font-mono text-caption text-text">{event.kind}</span>{' '}
                {event.subjectId} by {event.actor} at {event.time}
                {event.identityId === undefined || event.identityId === event.actor
                  ? ''
                  : ` (identity ${event.identityId}${event.identityKind === undefined ? '' : `, ${event.identityKind}`}${event.validationOnly === true ? ', validation-only' : ''})`}
                {event.delegatedAuthority === undefined
                  ? ''
                  : `, delegated authority ${event.delegatedAuthority}`}
                {event.tokensTotal === undefined
                  ? ''
                  : `, ${event.tokensTotal.toLocaleString()} tokens`}
                {(event.annotations ?? []).map((annotation) => (
                  <span
                    key={`${annotation.kind}-${annotation.message}`}
                    className="ml-1 text-caption text-muted"
                    data-event-annotation={annotation.kind}
                  >
                    {annotation.message}
                  </span>
                ))}
              </li>
            ))}
          </ul>
          <p className="text-caption text-muted">
            Showing the newest {page.events.length} of {page.total} events in the log.
          </p>
        </>
      )}
    </section>
  )
}

/**
 * What to do after a failed or partial job this screen cannot restart
 * itself (ticket 155): the exact command that reruns it, in plain words.
 * Porting and proving jobs name their item in the job name, so the rerun
 * command names the same item.
 */
function retryGuidance(job: Job): string {
  const portingItem = /^Porting run (.+)$/.exec(job.name)?.[1]
  const provingItem = /^Proving run (.+)$/.exec(job.name)?.[1]
  if (job.type === 'porting' && portingItem !== undefined) {
    return (
      `This screen does not restart porting runs. To try again, fix the cause above, ` +
      `then run atlas run port --item ${portingItem} --runner opencode (or --runner claude or --runner codex) from the ` +
      `workspace. The failed run kept its porting worktree for inspection, and the assignment was ` +
      `released while its holder still held it, so assigning again is part of the rerun.`
    )
  }
  if (job.type === 'prove' && provingItem !== undefined) {
    return (
      `This screen does not restart proving runs. To try again, fix the ported code in its ` +
      `porting worktree (see the preserved note and the error above), then run ` +
      `atlas run prove --item ${provingItem}. A failed proving run records failed checks as ` +
      `proof, so the item stays blocked on this record until a passing prove replaces it.`
    )
  }
  if (job.type === 'swarm') {
    return (
      'This screen does not restart swarm runs. To try again, run the same atlas run command ' +
      'from the workspace; slices that already finished are cached and skipped on the rerun.'
    )
  }
  return (
    `This screen does not restart ${job.type} jobs. To try again, run the same command that ` +
    'started this job from the workspace, after fixing the cause named above.'
  )
}

/** The canonical per-slice state of a swarm job, in plan order. */
function JobSlices({ job }: { job: Job }) {
  const slices = [...job.slices].sort((left, right) => left.index - right.index)
  const failedSlices = slices.filter((slice) => slice.state === 'failed')
  const counts = slices.reduce<Record<string, number>>((totals, slice) => {
    totals[slice.state] = (totals[slice.state] ?? 0) + 1
    return totals
  }, {})
  const summary = (Object.keys(SLICE_STATE_LABELS) as JobSliceState[])
    .filter((state) => (counts[state] ?? 0) > 0)
    .map((state) => `${counts[state]} ${SLICE_STATE_LABELS[state].toLowerCase()}`)
    .join(', ')
  return (
    <section aria-label="Job slices" className="flex min-w-0 flex-col gap-1.5">
      <h3 className="text-body-sm font-semibold text-text">Slices</h3>
      <p className="text-caption break-words text-muted">
        {slices.length} slice{slices.length === 1 ? '' : 's'} in plan order
        {summary === '' ? '' : `: ${summary}`}.
      </p>
      <ul className="flex list-none flex-col gap-1.5 p-0">
        {slices.map((slice) => (
          <JobSliceRow key={`${slice.index}-${slice.key}`} slice={slice} />
        ))}
      </ul>
      {failedSlices.length > 0 || job.failedSlices.length > 0 ? (
        <FailedSlices job={job} slices={failedSlices} />
      ) : null}
    </section>
  )
}

/** The structured failed list: every failed slice with its code, reason and attempts. */
function FailedSlices({ job, slices }: { job: Job; slices: readonly JobSlice[] }) {
  const keys = slices.length > 0 ? slices.map((slice) => slice.key) : job.failedSlices
  return (
    <section aria-label="Failed slices" className="flex min-w-0 flex-col gap-1">
      <h3 className="text-body-sm font-semibold text-text">Failed slices</h3>
      <p className="text-caption break-words text-text-2">Failed slices: {keys.join(', ')}.</p>
      {slices.length > 0 ? (
        <ul className="flex list-none flex-col gap-1 p-0">
          {slices.map((slice) => (
            <li
              key={`${slice.index}-${slice.key}`}
              data-failed-slice-key={slice.key}
              className="flex min-w-0 flex-col gap-0.5 rounded-card border border-bad px-2 py-1 text-caption text-text-2"
            >
              <span className="break-words text-text">{slice.title ?? slice.key}</span>
              <span className="font-mono break-all text-muted">{slice.key}</span>
              <span className="break-words">
                {slice.errorCode ?? 'No error code recorded'}
                {slice.reason === null ? '' : `: ${slice.reason}`}
              </span>
              <span className="break-words text-muted">
                {slice.attempts} attempt{slice.attempts === 1 ? '' : 's'}
                {slice.startedAt === null ? '' : `, started ${slice.startedAt}`}
                {slice.finishedAt === null ? '' : `, finished ${slice.finishedAt}`}
                {slice.durationMs === null ? '' : `, ${slice.durationMs}ms`}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}

function scopeLine(slice: JobSlice): string | null {
  const parts: string[] = []
  if (slice.itemId !== null) parts.push(`item ${slice.itemId}`)
  if (slice.module !== null) parts.push(`module ${slice.module}`)
  if (slice.targetFiles.length > 0) parts.push(`targets ${slice.targetFiles.join(', ')}`)
  return parts.length === 0 ? null : parts.join('; ')
}

function JobSliceRow({ slice }: { slice: JobSlice }) {
  const scope = scopeLine(slice)
  const attempts =
    slice.attempts > 0 ? `, ${slice.attempts} attempt${slice.attempts === 1 ? '' : 's'}` : ''
  const error =
    slice.errorCode === null && slice.reason === null
      ? ''
      : `: ${slice.errorCode ?? ''}${slice.errorCode !== null && slice.reason !== null ? ' ' : ''}${slice.reason ?? ''}`
  return (
    <li
      data-slice-key={slice.key}
      data-slice-state={slice.state}
      className="flex min-w-0 flex-col gap-0.5 rounded-card border border-rule px-2 py-1.5 text-body-sm text-text-2"
    >
      <span className="flex flex-wrap items-center gap-1.5">
        <SliceStateTag state={slice.state} />
        <span className="min-w-0 break-words text-text">{slice.title ?? slice.key}</span>
      </span>
      <span className="font-mono text-caption break-all text-muted">{slice.key}</span>
      <span className="text-caption break-words text-muted">
        {slice.phase}
        {attempts}
        {error}
      </span>
      {slice.proposalId === null ? null : (
        <span className="text-caption break-words text-muted">
          Proposal:{' '}
          {slice.originRunId === null
            ? slice.proposalId
            : `${slice.originRunId}/${slice.proposalId}`}
        </span>
      )}
      {scope === null ? null : (
        <span className="text-caption break-words text-muted">Scope: {scope}</span>
      )}
    </li>
  )
}

function JobDetail({
  job,
  onRetryBuild,
  onStop,
  stopping,
  stopError,
  onRetryRun,
  retrying,
  retryError,
}: {
  job: Job
  onRetryBuild(): void
  onStop(): void
  stopping: boolean
  stopError: string | null
  onRetryRun(): void
  retrying: boolean
  retryError: { code: string; message: string } | null
}) {
  const started = job.startedAt ?? job.createdAt
  const duration = formatDuration(started, job.endedAt)
  const preserved = job.preserved ?? job.error?.preserved ?? null
  const isFailedBuild = job.state === 'failed' && job.type === 'build'
  const canStop = job.state === 'queued' || job.state === 'running'
  const canRetry = !canStop && canRetrySwarmJob(job)
  const resultHref = hasJobResult(job) ? `/api/jobs/${encodeURIComponent(job.id)}/result` : null
  return (
    <section
      className="flex w-full flex-none flex-col gap-2 rounded-card border border-rule bg-surface px-3 py-3 min-[1400px]:w-80"
      aria-label={`Job detail for ${job.name}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-body font-semibold text-text">{job.name}</h2>
        <JobStateTag state={job.state} />
      </div>
      <p className="text-body-sm break-words text-text-2">
        Type: {job.type}. Started by: {job.startedBy}.
      </p>
      <p className="text-body-sm break-words text-text-2">
        Runner: {job.runner ?? 'Not recorded'}. Model: {job.model ?? 'Not recorded'}.
      </p>
      {job.parentJobId === null ? null : (
        <p className="text-body-sm break-words text-text-2">
          Retry of job <span className="font-mono break-all">{job.parentJobId}</span>. The original
          job stays in history.
        </p>
      )}
      <p className="text-body-sm break-words text-text-2">
        Started: {started}. Finished: {job.endedAt ?? 'Not finished yet'}.
      </p>
      <p className="text-body-sm break-words text-text-2">
        Duration: {duration ?? 'Not finished yet'}.
      </p>
      <p className="text-body-sm break-words text-text-2">Progress: {progressText(job)}.</p>
      {resultHref === null ? null : (
        <div className="flex flex-col gap-1">
          <a
            href={resultHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-8 items-center justify-center gap-1.5 rounded-control border border-rule-strong bg-surface-2 px-3 text-body-sm text-text hover:border-muted hover:bg-surface-3"
          >
            Open result
          </a>
          <p className="text-caption text-muted">
            Opens the run result as JSON: slices, failed list and proposals.
          </p>
        </div>
      )}
      {job.slices.length > 0 ? <JobSlices job={job} /> : null}
      <p className="font-mono text-caption break-words text-muted">{job.id}</p>
      {job.error !== null ? (
        <section aria-label="Job error" className="flex flex-col gap-1">
          <h3 className="text-body-sm font-semibold text-text">Error</h3>
          <p className="text-body-sm break-words text-text-2">{job.error.message}</p>
          {job.error.why === undefined ? null : (
            <p className="text-body-sm break-words text-muted">Why: {job.error.why}</p>
          )}
          {job.error.fix === undefined ? null : (
            <p className="text-body-sm break-words text-muted">What to do: {job.error.fix}</p>
          )}
          <p className="font-mono text-caption text-text">{job.error.code}</p>
        </section>
      ) : null}
      {preserved === null ? null : (
        <p className="text-body-sm break-words text-muted">Preserved: {preserved}</p>
      )}
      {canStop ? (
        <div className="flex flex-col gap-1">
          <div>
            <Button variant="primary" onClick={onStop} pending={stopping}>
              Stop job
            </Button>
          </div>
          <p className="text-caption text-muted">
            {job.type === 'swarm'
              ? 'Stop signals the run to start no new slice; its running slice is marked cancelled, completed slices stay in the slice cache and unstarted slices are kept for retry.'
              : 'Stop aborts the job now. A build stopped this way never becomes current; the previous build stays current.'}
          </p>
          {stopError === null ? null : (
            <p className="text-body-sm break-words text-bad">Could not stop the job: {stopError}</p>
          )}
        </div>
      ) : null}
      {isFailedBuild ? (
        <div className="flex flex-col gap-1">
          <div>
            <Button variant="primary" onClick={onRetryBuild}>
              Retry build
            </Button>
          </div>
          <p className="text-caption text-muted">
            Retry starts the same user-started build the shell uses, beside the error and preserved
            content above.
          </p>
        </div>
      ) : null}
      {canRetry ? (
        <div className="flex flex-col gap-1">
          <div>
            <Button variant="primary" onClick={onRetryRun} pending={retrying}>
              Retry run
            </Button>
          </div>
          <p className="text-caption text-muted">
            Retries the failed and unstarted slices; succeeded slices are served from the slice
            cache. The original job stays in history, and the retry is recorded as a new job linked
            to this one.
          </p>
          {retryError === null ? null : (
            <p className="text-body-sm break-words text-bad">
              Could not start the retry: {retryError.message} (
              <span className="font-mono">{retryError.code}</span>)
            </p>
          )}
        </div>
      ) : null}
      {job.state === 'failed' && job.type !== 'build' && !canRetry ? (
        <p className="text-body-sm break-words text-text-2">{retryGuidance(job)}</p>
      ) : null}
      {job.state === 'partial' ? (
        <p className="text-body-sm break-words text-text-2">
          Partial means part of this job succeeded and part did not, and what was preserved is named
          above.{canRetry ? '' : ` ${retryGuidance(job)}`}
        </p>
      ) : null}
    </section>
  )
}
