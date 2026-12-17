// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { EventLog } from '../../../src/core/events/log.ts'
import { JobStore } from '../../../src/core/jobs/store.ts'
import { DB_FILE, type Workspace } from '../../../src/core/workspace/config.ts'
import { createRunnerStub } from '../../../src/swarm/stub.test-utils.ts'
import type { Job, JobSlice, StatusReport } from '../api/types.ts'
import type { ScreenProps } from '../shell/screen-props.ts'
import { bootConsole, type ConsoleFixture } from '../test/harness.tsx'
import { RunsBrowser } from './RunsBrowser.tsx'

// The console boots a real in-process server; under parallel load a fetch and
// its render can take longer than the one second Testing Library waits by default.
configure({ asyncUtilTimeout: 5000 })

const FAILED_BUILD_ERROR = {
  code: 'ATLAS_REPO_MISSING',
  message: 'agent-desk is missing',
  why: 'the source repository is gone',
  fix: 'restore the source repository, then retry the build',
  preserved: 'the previous build is still current',
}

afterEach(cleanup)

interface SeedJob {
  name: string
  type: string
  startedBy: string
  runner?: string
  model?: string
  task?: string
  parentJobId?: string
  runId?: string
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'partial' | 'cancelled'
  startedAt?: string
  endedAt?: string
  done?: number
  total?: number | null
  phase?: string
  error?: typeof FAILED_BUILD_ERROR
  preserved?: string
  slices?: JobSlice[]
}

/** Seed history in creation order; the last created job is the newest row. */
function seedJobs(workspace: Workspace, jobs: SeedJob[]): void {
  const store = new JobStore(join(workspace.cacheDir, DB_FILE))
  try {
    for (const seed of jobs) {
      const job = store.create({
        name: seed.name,
        type: seed.type,
        startedBy: seed.startedBy,
        runner: seed.runner ?? null,
        model: seed.model ?? null,
        task: seed.task ?? null,
        parentJobId: seed.parentJobId ?? null,
        runId: seed.runId ?? null,
      })
      store.update(job.id, {
        state: seed.state,
        ...(seed.startedAt === undefined ? {} : { startedAt: seed.startedAt }),
        ...(seed.endedAt === undefined ? {} : { endedAt: seed.endedAt }),
        ...(seed.done === undefined ? {} : { done: seed.done }),
        ...(seed.total === undefined ? {} : { total: seed.total }),
        ...(seed.phase === undefined ? {} : { phase: seed.phase }),
        ...(seed.error === undefined ? {} : { error: seed.error }),
        ...(seed.preserved === undefined ? {} : { preserved: seed.preserved }),
        ...(seed.slices === undefined ? {} : { slices: seed.slices }),
      })
    }
  } finally {
    store.close()
  }
}

function historyFixture(): SeedJob[] {
  return [
    {
      name: 'Build graph',
      type: 'build',
      startedBy: 'command',
      state: 'succeeded',
      startedAt: '2026-12-13T00:00:00.000Z',
      endedAt: '2026-12-13T00:02:00.000Z',
      done: 6,
      total: 6,
      phase: 'Built 10 nodes and 3 edges',
    },
    {
      name: 'Build graph',
      type: 'build',
      startedBy: 'console',
      state: 'failed',
      startedAt: '2026-12-13T01:00:00.000Z',
      endedAt: '2026-12-13T01:01:30.000Z',
      done: 2,
      total: 6,
      phase: 'Extracting agent-desk',
      error: FAILED_BUILD_ERROR,
      preserved: 'the previous build is still current',
    },
    {
      name: 'Swarm port run',
      type: 'swarm',
      startedBy: 'agent-a',
      runner: 'hermes',
      model: 'test-model',
      state: 'failed',
      startedAt: '2026-12-13T02:00:00.000Z',
      endedAt: '2026-12-13T02:00:45.000Z',
      error: { ...FAILED_BUILD_ERROR, code: 'swarm-failed', message: 'the swarm run failed' },
    },
    {
      name: 'Partial build',
      type: 'build',
      startedBy: 'console',
      state: 'partial',
      startedAt: '2026-12-13T03:00:00.000Z',
      endedAt: '2026-12-13T03:01:00.000Z',
      done: 4,
      total: 6,
      preserved: '4 of 6 slices are in the current build',
    },
    {
      name: 'Cancelled sync',
      type: 'sync',
      startedBy: 'console',
      state: 'cancelled',
      startedAt: '2026-12-13T04:00:00.000Z',
      endedAt: '2026-12-13T04:00:10.000Z',
    },
    {
      name: 'Queued sync',
      type: 'sync',
      startedBy: 'command',
      state: 'queued',
    },
    {
      name: 'Running build',
      type: 'build',
      startedBy: 'console',
      state: 'running',
      startedAt: '2026-12-13T05:00:00.000Z',
      done: 3,
      total: 6,
      phase: 'Extracting nexuus-bot',
    },
  ]
}

function statusReport(overrides: Partial<StatusReport> = {}): StatusReport {
  return {
    workspace: '/unused',
    build: { id: 'build-1', builtAt: '2026-12-13T00:00:00.000Z', substrate: 'graphify' },
    stale: false,
    nodes: 0,
    repositories: [],
    shared: { nodes: 0, edges: 0, byExtractor: {} },
    totals: { nodes: 0, edges: 0 },
    job: null,
    ...overrides,
  }
}

function screenProps(fixture: ConsoleFixture, overrides: Partial<ScreenProps> = {}): ScreenProps {
  return {
    api: fixture.api,
    status: statusReport(),
    statusError: null,
    onRetryStatus: vi.fn(),
    job: null,
    startBuild: vi.fn(),
    startSync: vi.fn(),
    keyHandler: { current: null },
    onPeek: vi.fn(),
    onOpen: vi.fn(),
    onOpenProof: vi.fn(),
    graphVersion: 0,
    destination: 'runs',
    onNavigate: vi.fn(),
    density: 'default',
    onSummary: vi.fn(),
    onChips: vi.fn(),
    ...overrides,
  }
}

async function renderRuns(fixture: ConsoleFixture, overrides: Partial<ScreenProps> = {}) {
  const props = screenProps(fixture, overrides)
  render(<RunsBrowser {...props} />)
  await screen.findByRole('grid', { name: 'Job history' })
  const rowFor = (name: RegExp): HTMLElement => screen.getByRole('row', { name })
  return { props, rowFor }
}

describe('the runs screen (real in-process handler)', () => {
  let fixture: ConsoleFixture

  afterAll(() => {
    fixture?.cleanup()
  })

  it('lists history newest first in plain state words, with duration and starter', async () => {
    fixture = await bootConsole({
      afterBuild: (workspace) => seedJobs(workspace, historyFixture()),
    })
    const { rowFor } = await renderRuns(fixture)

    const names = screen
      .getAllByRole('row')
      .map((row) => within(row).getAllByRole('gridcell')[0]?.textContent)
    expect(names?.[0]).toContain('Running build')
    expect(names?.[6]).toContain('Build graph')

    const running = rowFor(/Running build/)
    expect(running.textContent).toContain('Running')
    expect(running.textContent).toContain('Extracting nexuus-bot: 3 of 6 (50%)')
    expect(rowFor(/Queued sync/).textContent).toContain('Waiting')
    expect(rowFor(/Cancelled sync/).textContent).toContain('Cancelled')
    expect(rowFor(/Partial build/).textContent).toContain('Partial')
    expect(rowFor(/Swarm port run/).textContent).toContain('swarm-failed')
    // The list shows the runner and model a swarm run ran under.
    expect(rowFor(/Swarm port run/).textContent).toContain('hermes')
    expect(rowFor(/Swarm port run/).textContent).toContain('test-model')

    const failedBuild = rowFor(/Build graph, Failed/)
    expect(failedBuild.textContent).toContain('ATLAS_REPO_MISSING')
    expect(failedBuild.textContent).toContain('Duration 1m 30s')
    expect(failedBuild.textContent).toContain('console')
  }, 60000)

  it('opens a failed BUILD detail with error anatomy and the shell retry build action', async () => {
    const startBuild = vi.fn()
    const { rowFor } = await renderRuns(fixture, { startBuild })
    fireEvent.click(rowFor(/Build graph, Failed/))

    const detail = await screen.findByRole('region', { name: /job detail for Build graph/i })
    expect(detail.textContent).toContain('ATLAS_REPO_MISSING')
    expect(detail.textContent).toContain('the source repository is gone')
    expect(detail.textContent).toContain('restore the source repository, then retry the build')
    expect(detail.textContent).toContain('the previous build is still current')
    expect(detail.textContent).toContain('Started by: console')
    expect(detail.textContent).toContain('Runner: Not recorded')
    expect(detail.textContent).toContain('Model: Not recorded')
    expect(detail.textContent).toContain('2026-12-13T01:00:00.000Z')
    expect(detail.textContent).toContain('2026-12-13T01:01:30.000Z')
    expect(detail.textContent).toContain('Duration: 1m 30s')
    expect(detail.textContent).toContain('2 of 6')

    fireEvent.click(screen.getByRole('button', { name: 'Retry build' }))
    expect(startBuild).toHaveBeenCalledTimes(1)
  }, 60000)

  it('states the retry boundary for a failed non-build job and offers no retry build', async () => {
    const startBuild = vi.fn()
    const { rowFor } = await renderRuns(fixture, { startBuild })
    fireEvent.click(rowFor(/Swarm port run/))

    const detail = await screen.findByRole('region', { name: /job detail for Swarm port run/i })
    expect(detail.textContent).toContain('Runner: hermes')
    expect(detail.textContent).toContain('Model: test-model')
    expect(detail.textContent).toContain('swarm-failed')
    expect(detail.textContent).toMatch(/does not restart swarm runs/i)
    expect(detail.textContent).toMatch(/slices that already finished are cached/i)
    expect(screen.queryByRole('button', { name: 'Retry build' })).toBeNull()
    expect(startBuild).not.toHaveBeenCalled()
  }, 60000)

  it('names the exact rerun command for a failed porting job and shows recent events', async () => {
    const local = await bootConsole({
      afterBuild: (workspace) => {
        seedJobs(workspace, [
          {
            name: 'Porting run F-009',
            type: 'porting',
            startedBy: 'agent-a',
            runner: 'claude',
            state: 'failed',
            startedAt: '2026-12-13T03:00:00.000Z',
            endedAt: '2026-12-13T03:01:00.000Z',
            error: FAILED_BUILD_ERROR,
            preserved: 'the porting worktree is kept for inspection',
          },
        ])
        const log = new EventLog(join(workspace.registryDir, 'events.jsonl'))
        log.append({
          kind: 'porting.started',
          subjectId: 'F-009',
          actor: 'agent-a',
          time: '2026-12-13T03:00:00.000Z',
        })
        log.append({
          kind: 'porting.finished',
          subjectId: 'F-009',
          actor: 'agent-a',
          time: '2026-12-13T03:01:00.000Z',
        })
      },
    })
    try {
      const { rowFor } = await renderRuns(local)
      fireEvent.click(rowFor(/Porting run F-009/))
      const detail = await screen.findByRole('region', {
        name: /job detail for Porting run F-009/i,
      })
      expect(detail.textContent).toMatch(/does not restart porting runs/i)
      expect(detail.textContent).toContain('atlas run port --item F-009 --runner opencode')
      expect(detail.textContent).toContain('--runner claude or --runner codex')
      expect(detail.textContent).not.toMatch(/ticket that owns/i)

      const events = await screen.findByRole('region', { name: 'Recent events' })
      expect(events.textContent).toContain('porting.finished')
      expect(events.textContent).toContain('F-009')
      expect(events.textContent).toContain('newest 2 of 2 events')
    } finally {
      local.cleanup()
    }
  }, 60000)

  it('labels the active job from the last poll with a refresh action', async () => {
    await renderRuns(fixture)
    const banner = screen.getByText(/Active job: Running build is running/)
    expect(banner.textContent).toContain('labelled from the last poll')
    expect(screen.getByText(/Updated .* from the last poll/)).toBeVisible()
    fireEvent.click(screen.getAllByRole('button', { name: 'Refresh runs' })[0] as HTMLElement)
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(7))
  }, 60000)

  it('filters by state and clears back to every job', async () => {
    const { rowFor } = await renderRuns(fixture)
    void rowFor
    fireEvent.change(screen.getByLabelText('Job state filter'), { target: { value: 'failed' } })
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(2))
    expect(screen.getByText(/Showing 1 to 2 of 2 jobs/)).toBeVisible()

    fireEvent.change(screen.getByLabelText('Job state filter'), { target: { value: 'all' } })
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(7))
  }, 60000)

  it('moves selection and detail by keyboard from the grid', async () => {
    const { rowFor } = await renderRuns(fixture)
    const first = rowFor(/Running build/)
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(rowFor(/Queued sync/))
    expect(await screen.findByRole('region', { name: /job detail for Queued sync/i })).toBeVisible()
  }, 60000)

  it('shows the filtered empty state with a clear-filter action', async () => {
    const own = await bootConsole({
      afterBuild: (workspace) =>
        seedJobs(workspace, [
          {
            name: 'Only build',
            type: 'build',
            startedBy: 'console',
            state: 'succeeded',
          },
        ]),
    })
    try {
      render(<RunsBrowser {...screenProps(own)} />)
      await screen.findByRole('grid', { name: 'Job history' })
      fireEvent.change(screen.getByLabelText('Job state filter'), { target: { value: 'failed' } })
      const empty = await screen.findByRole('region', { name: /no jobs match/i })
      expect(empty.textContent).toContain('failed')
      fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }))
      await screen.findByRole('grid', { name: 'Job history' })
      await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(1))
    } finally {
      own.cleanup()
    }
  }, 60000)

  it('pages a long history honestly: shown count against total, older jobs by next page', async () => {
    const own = await bootConsole({
      afterBuild: (workspace) =>
        seedJobs(
          workspace,
          Array.from({ length: 30 }, (_, i) => ({
            name: `Job ${String(i).padStart(2, '0')}`,
            type: 'build',
            startedBy: 'console',
            state: 'succeeded' as const,
          })),
        ),
    })
    try {
      render(<RunsBrowser {...screenProps(own)} />)
      await screen.findByRole('grid', { name: 'Job history' })
      await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(25))
      expect(screen.getByText(/Showing 1 to 25 of 30 jobs/)).toBeVisible()
      expect(screen.getByText(/Older jobs are on the next page/)).toBeVisible()
      expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled()

      fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
      await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(5))
      expect(screen.getByText(/Showing 26 to 30 of 30 jobs/)).toBeVisible()
      expect(screen.getByRole('row', { name: /Job 00/ })).toBeVisible()
      expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled()

      fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
      await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(25))
      expect(screen.getByRole('row', { name: /Job 29/ })).toBeVisible()
    } finally {
      own.cleanup()
    }
  }, 60000)

  it('offers Stop job only for a queued or running detail, and stopping lands it cancelled', async () => {
    const own = await bootConsole({
      afterBuild: (workspace) =>
        seedJobs(workspace, [
          {
            name: 'Finished build',
            type: 'build',
            startedBy: 'console',
            state: 'succeeded',
            startedAt: '2026-12-13T00:00:00.000Z',
            endedAt: '2026-12-13T00:02:00.000Z',
          },
          {
            name: 'Running build',
            type: 'build',
            startedBy: 'console',
            state: 'running',
            startedAt: '2026-12-13T05:00:00.000Z',
            done: 3,
            total: 6,
            phase: 'Extracting nexuus-bot',
          },
        ]),
    })
    try {
      const { rowFor } = await renderRuns(own)
      // The newest row (the running build) is selected first: Stop is there.
      const stop = screen.getByRole('button', { name: 'Stop job' })
      expect(stop).toBeEnabled()
      // A terminal job's detail offers no stop.
      fireEvent.click(rowFor(/Finished build/))
      await screen.findByRole('region', { name: /job detail for Finished build/i })
      expect(screen.queryByRole('button', { name: 'Stop job' })).toBeNull()
      // Stopping the running job cancels it through the real handler, and the
      // refresh after it shows Cancelled with no stop left to offer.
      fireEvent.click(rowFor(/Running build/))
      await screen.findByRole('region', { name: /job detail for Running build/i })
      fireEvent.click(screen.getByRole('button', { name: 'Stop job' }))
      await waitFor(() => expect(rowFor(/Running build/).textContent).toContain('Cancelled'))
      const detail = await screen.findByRole('region', { name: /job detail for Running build/i })
      expect(detail.textContent).toContain('Cancelled')
      expect(detail.textContent).toContain('ATLAS_BUILD_CANCELLED')
      expect(screen.queryByRole('button', { name: 'Stop job' })).toBeNull()
    } finally {
      own.cleanup()
    }
  }, 60000)

  it('shows the first-run state naming what starts a job when history is empty', async () => {
    const own = await bootConsole()
    try {
      render(<RunsBrowser {...screenProps(own, { status: statusReport({ build: null }) })} />)
      expect(await screen.findByRole('heading', { name: 'No runs yet' })).toBeVisible()
      expect(screen.getByRole('button', { name: 'Build the graph' })).toBeEnabled()
    } finally {
      own.cleanup()
    }
  }, 60000)

  it('shows recent events in the zero-jobs first run when events exist (ticket 169)', async () => {
    const own = await bootConsole({
      afterBuild: (workspace) => {
        const log = new EventLog(join(workspace.registryDir, 'events.jsonl'))
        log.append({
          kind: 'build.finished',
          subjectId: 'build-1',
          actor: 'console',
          time: '2026-12-13T03:00:00.000Z',
        })
      },
    })
    try {
      render(<RunsBrowser {...screenProps(own, { status: statusReport({ build: null }) })} />)
      expect(await screen.findByRole('heading', { name: 'No runs yet' })).toBeVisible()
      const events = await screen.findByRole('region', { name: 'Recent events' })
      expect(events.textContent).toContain('build.finished')
      expect(events.textContent).toContain('build-1')
    } finally {
      own.cleanup()
    }
  }, 60000)

  it('says plainly that no events are recorded in the zero-jobs first run when none exist (ticket 169)', async () => {
    const own = await bootConsole({
      afterBuild: (workspace) => {
        // Empty the log the boot build may have appended to: zero jobs and
        // zero events is the honest fresh-workspace state.
        writeFileSync(join(workspace.registryDir, 'events.jsonl'), '')
      },
    })
    try {
      render(<RunsBrowser {...screenProps(own, { status: statusReport({ build: null }) })} />)
      expect(await screen.findByRole('heading', { name: 'No runs yet' })).toBeVisible()
      const events = await screen.findByRole('region', { name: 'Recent events' })
      expect(events.textContent).toContain('No events are recorded yet')
    } finally {
      own.cleanup()
    }
  }, 60000)

  it('shows skeleton rows while the first read is in flight', async () => {
    const slow = await bootConsole({
      latencyMs: 400,
      afterBuild: (workspace) => seedJobs(workspace, historyFixture()),
    })
    try {
      render(<RunsBrowser {...screenProps(slow)} />)
      expect(screen.getByRole('status', { name: /loading jobs/i })).toBeVisible()
      await screen.findByRole('grid', { name: 'Job history' })
    } finally {
      slow.cleanup()
    }
  }, 60000)

  it('shows the error panel with retry when the read fails offline, then recovers', async () => {
    const own = await bootConsole({
      afterBuild: (workspace) => seedJobs(workspace, historyFixture()),
    })
    try {
      own.setOffline(true)
      render(<RunsBrowser {...screenProps(own)} />)
      const panel = await screen.findByRole('region', { name: /runs did not load/i })
      expect(panel.textContent).toContain('Retry loading')
      own.setOffline(false)
      fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }))
      await screen.findByRole('grid', { name: 'Job history' })
    } finally {
      own.cleanup()
    }
  }, 60000)

  it('shows a live swarm job with per-slice state, progress and a working cancel', async () => {
    const startedAt = new Date(Date.now() - 5_000).toISOString()
    const own = await bootConsole({
      afterBuild: (workspace) =>
        seedJobs(workspace, [
          {
            name: 'Ontology run',
            type: 'swarm',
            startedBy: 'cli',
            runner: 'opencode',
            model: 'test-model',
            state: 'running',
            startedAt,
            done: 1,
            total: 3,
            phase: 'Running ontology:agent-desk:Area/beta',
            slices: [
              liveSlice({
                key: 'ontology:agent-desk:Area/alpha',
                index: 0,
                state: 'succeeded',
                phase: 'Succeeded',
                attempts: 1,
                startedAt: '2026-12-16T00:00:01.000Z',
                finishedAt: '2026-12-16T00:00:02.000Z',
                durationMs: 1000,
                proposalId: 'P-001',
              }),
              liveSlice({
                key: 'ontology:agent-desk:Area/beta',
                index: 1,
                state: 'running',
                phase: 'Running attempt 1 of 2',
                attempts: 1,
                startedAt: '2026-12-16T00:00:02.000Z',
              }),
              liveSlice({
                key: 'ontology:agent-desk:Area/gamma',
                index: 2,
                itemId: 'F-001',
                module: 'src/gamma',
                targetFiles: ['src/gamma.ts'],
                state: 'pending',
                phase: 'Waiting',
              }),
            ],
          },
        ]),
    })
    try {
      const { rowFor } = await renderRuns(own)
      const row = rowFor(/Ontology run/)
      expect(row.textContent).toContain('Running')
      expect(row.textContent).toContain('Running ontology:agent-desk:Area/beta: 1 of 3 (33%)')
      expect(row.textContent).toContain('opencode')
      expect(row.textContent).toContain('test-model')

      fireEvent.click(row)
      const detail = await screen.findByRole('region', {
        name: /job detail for Ontology run/i,
      })
      const slices = within(detail).getByRole('region', { name: 'Job slices' })
      expect(slices.textContent).toContain(
        '3 slices in plan order: 1 waiting, 1 running, 1 succeeded',
      )
      expect(slices.textContent).toContain('ontology:agent-desk:Area/alpha')
      expect(slices.textContent).toContain('ontology:agent-desk:Area/beta')
      expect(slices.textContent).toContain('ontology:agent-desk:Area/gamma')
      expect(slices.textContent).toContain('Running attempt 1 of 2, 1 attempt')
      expect(slices.textContent).toContain(
        'Scope: item F-001; module src/gamma; targets src/gamma.ts',
      )
      expect(slices.textContent).toContain('Proposal: P-001')
      expect(screen.getByRole('button', { name: 'Stop job' })).toBeEnabled()

      fireEvent.click(screen.getByRole('button', { name: 'Stop job' }))
      await waitFor(() => expect(rowFor(/Ontology run/).textContent).toContain('Cancelled'))
      const cancelled = await screen.findByRole('region', {
        name: /job detail for Ontology run/i,
      })
      expect(cancelled.textContent).toContain('ATLAS_RUN_CANCELLED')
      expect(cancelled.textContent).toContain('Failed slices: ontology:agent-desk:Area/beta.')
      const cancelledSlices = within(cancelled).getByRole('region', { name: 'Job slices' })
      expect(cancelledSlices.textContent).toContain(
        '3 slices in plan order: 1 succeeded, 1 failed, 1 skipped',
      )
      expect(cancelledSlices.textContent).not.toContain('Running attempt')
      expect(screen.queryByRole('button', { name: 'Stop job' })).toBeNull()
    } finally {
      own.cleanup()
    }
  }, 60000)

  it('refreshes live swarm progress and slices on screen while the job runs', async () => {
    const startedAt = new Date(Date.now() - 1_000).toISOString()
    const own = await bootConsole({
      afterBuild: (workspace) =>
        seedJobs(workspace, [
          {
            name: 'Ontology run',
            type: 'swarm',
            startedBy: 'cli',
            runner: 'opencode',
            state: 'running',
            startedAt,
            done: 0,
            total: 2,
            phase: 'Starting 2 slices',
            slices: [
              liveSlice({
                key: 'ontology:agent-desk:Area/alpha',
                index: 0,
                state: 'running',
                phase: 'Running attempt 1 of 2',
                attempts: 1,
                startedAt: '2026-12-16T00:00:01.000Z',
              }),
              liveSlice({
                key: 'ontology:agent-desk:Area/beta',
                index: 1,
                state: 'pending',
                phase: 'Waiting',
              }),
            ],
          },
        ]),
    })
    try {
      render(<RunsBrowser {...screenProps(own)} />)
      const row = await screen.findByRole('row', { name: /Ontology run/ })
      expect(row.textContent).toContain('Starting 2 slices: 0 of 2 (0%)')

      const store = new JobStore(join(own.workspace.cacheDir, DB_FILE))
      try {
        const job = store.list().find((entry) => entry.name === 'Ontology run')
        if (job === undefined) throw new Error('seeded job missing')
        store.updateSwarmProgress(job.id, {
          phase: 'Running ontology:agent-desk:Area/beta',
          done: 1,
          total: 2,
          slices: [
            {
              ...(job.slices[0] as JobSlice),
              state: 'succeeded',
              phase: 'Succeeded',
              finishedAt: '2026-12-16T00:00:02.000Z',
              durationMs: 1000,
              proposalId: 'P-001',
            },
            {
              ...(job.slices[1] as JobSlice),
              state: 'running',
              phase: 'Running',
              attempts: 1,
              startedAt: '2026-12-16T00:00:02.000Z',
            },
          ],
        })
      } finally {
        store.close()
      }

      await waitFor(
        () => {
          expect(screen.getByRole('row', { name: /Ontology run/ }).textContent).toContain(
            'Running ontology:agent-desk:Area/beta: 1 of 2 (50%)',
          )
        },
        { timeout: 10_000 },
      )
    } finally {
      own.cleanup()
    }
  }, 60000)
})

describe('runs detail, retry, Open result and terminal progress ticket 205', () => {
  it('shows per-slice results, a structured failed list, Open result and a retry action', async () => {
    const own = await bootConsole({
      afterBuild: (workspace) =>
        seedJobs(workspace, [
          {
            name: 'Ontology run',
            type: 'swarm',
            startedBy: 'cli',
            runner: 'opencode',
            model: 'test-model',
            task: 'ontology',
            runId: 'run-original',
            state: 'partial',
            startedAt: '2026-12-16T00:00:00.000Z',
            endedAt: '2026-12-16T00:00:09.000Z',
            done: 1,
            total: 2,
            phase: 'Run partial',
            slices: [
              liveSlice({
                key: 'ontology:agent-desk:Area/src/alpha',
                index: 0,
                state: 'succeeded',
                phase: 'Succeeded',
                attempts: 1,
                startedAt: '2026-12-16T00:00:01.000Z',
                finishedAt: '2026-12-16T00:00:03.000Z',
                durationMs: 2000,
                proposalId: 'P-001',
              }),
              liveSlice({
                key: 'ontology:agent-desk:Area/src/beta',
                index: 1,
                state: 'failed',
                phase: 'Failed',
                attempts: 2,
                startedAt: '2026-12-16T00:00:03.000Z',
                finishedAt: '2026-12-16T00:00:09.000Z',
                durationMs: 6000,
                errorCode: 'ATLAS_RUNNER_FAILED',
                reason: 'ATLAS_RUNNER_FAILED: the runner exited without a valid answer',
              }),
            ],
          },
        ]),
    })
    try {
      const { rowFor } = await renderRuns(own)
      fireEvent.click(rowFor(/Ontology run/))
      const detail = await screen.findByRole('region', { name: /job detail for Ontology run/i })
      expect(detail.textContent).toContain('ontology:agent-desk:Area/src/alpha')
      expect(detail.textContent).toContain('ontology:agent-desk:Area/src/beta')
      expect(detail.textContent).toContain('Progress: Run partial: 1 of 2 (50%).')
      const failed = within(detail).getByRole('region', { name: 'Failed slices' })
      expect(failed.textContent).toContain('ontology:agent-desk:Area/src/beta')
      expect(failed.textContent).toContain('ATLAS_RUNNER_FAILED')
      expect(failed.textContent).toContain('2 attempts')
      const open = within(detail).getByRole('link', { name: 'Open result' })
      expect(open).toHaveAttribute('href', expect.stringMatching(/^\/api\/jobs\/[^/]+\/result$/))
      expect(open).toHaveAttribute('target', '_blank')
      expect(within(detail).getByRole('button', { name: 'Retry run' })).toBeEnabled()
      expect(detail.textContent).not.toMatch(/does not restart swarm runs/i)
    } finally {
      own.cleanup()
    }
  }, 60000)

  it('retries a failed swarm job from the detail through the real server and keeps the original', async () => {
    const answer = JSON.stringify({
      types: [{ name: 'Screen', definition: 'A product surface' }],
      relations: [{ name: 'renders', definition: 'A screen draws a panel' }],
      rationale: 'The GUI has screens.',
    })
    const stub = createRunnerStub({
      behaviour: `
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: ${JSON.stringify(answer)} } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`,
    })
    let originalId = ''
    const own = await bootConsole({
      build: true,
      sourceFiles: {
        'src/alpha/a.py': 'def alpha():\n    return 1\n',
        'src/beta/b.py': 'def beta():\n    return 2\n',
      },
      runnerStubDir: stub.dir,
      afterBuild: (workspace) => {
        seedJobs(workspace, [
          {
            name: 'Ontology run',
            type: 'swarm',
            startedBy: 'cli',
            runner: 'opencode',
            model: 'test-model',
            task: 'ontology',
            runId: 'run-original',
            state: 'partial',
            startedAt: '2026-12-16T00:00:00.000Z',
            endedAt: '2026-12-16T00:00:09.000Z',
            done: 1,
            total: 2,
            phase: 'Run partial',
            slices: [
              liveSlice({
                key: 'ontology:agent-desk:Area/src/alpha',
                index: 0,
                state: 'succeeded',
                phase: 'Succeeded',
                attempts: 1,
                proposalId: 'P-001',
              }),
              liveSlice({
                key: 'ontology:agent-desk:Area/src/beta',
                index: 1,
                state: 'failed',
                phase: 'Failed',
                attempts: 2,
                errorCode: 'ATLAS_RUNNER_FAILED',
                reason: 'ATLAS_RUNNER_FAILED: the runner exited without a valid answer',
              }),
            ],
          },
        ])
        const store = new JobStore(join(workspace.cacheDir, DB_FILE))
        try {
          originalId = store.list()[0]?.id ?? ''
        } finally {
          store.close()
        }
      },
    })
    try {
      const { rowFor } = await renderRuns(own)
      fireEvent.click(rowFor(/Ontology run/))
      const detail = await screen.findByRole('region', { name: /job detail for Ontology run/i })
      const originalBefore = (() => {
        const store = new JobStore(join(own.workspace.cacheDir, DB_FILE))
        try {
          return JSON.stringify(store.get(originalId))
        } finally {
          store.close()
        }
      })()
      fireEvent.click(within(detail).getByRole('button', { name: 'Retry run' }))
      const note = await screen.findByText(/Retry started as job/)
      expect(note.textContent).toContain(originalId)
      await waitFor(
        () => {
          const store = new JobStore(join(own.workspace.cacheDir, DB_FILE))
          try {
            const child = store.list().find((job) => job.parentJobId === originalId)
            expect(child?.state).toBe('succeeded')
            expect(child?.slices.map((slice) => slice.state)).toEqual(['succeeded', 'succeeded'])
            expect(JSON.stringify(store.get(originalId))).toBe(originalBefore)
          } finally {
            store.close()
          }
        },
        { timeout: 15_000 },
      )
      await waitFor(
        () => {
          const retriedDetail = screen.getByRole('region', {
            name: /job detail for Ontology run/i,
          })
          expect(retriedDetail.textContent).toContain(`Retry of job ${originalId}`)
          expect(retriedDetail.textContent).toContain('Succeeded')
          expect(retriedDetail.textContent).toContain('2 of 2 (100%)')
        },
        { timeout: 15_000 },
      )
      expect(stub.calls()).toHaveLength(2)
    } finally {
      own.cleanup()
    }
  }, 90000)

  it('ignores an older overlapping retry response after a newer retry starts', async () => {
    const own = await bootConsole({
      afterBuild: (workspace) =>
        seedJobs(workspace, [
          {
            name: 'Ontology run A',
            type: 'swarm',
            startedBy: 'cli',
            runner: 'opencode',
            task: 'ontology',
            state: 'partial',
            startedAt: '2026-12-16T00:00:00.000Z',
            endedAt: '2026-12-16T00:00:09.000Z',
            done: 1,
            total: 2,
            phase: 'Run partial',
            slices: [
              liveSlice({
                key: 'ontology:agent-desk:Area/src/alpha',
                index: 0,
                state: 'succeeded',
                phase: 'Succeeded',
                attempts: 1,
              }),
              liveSlice({
                key: 'ontology:agent-desk:Area/src/beta',
                index: 1,
                state: 'failed',
                phase: 'Failed',
                attempts: 2,
                errorCode: 'ATLAS_RUNNER_FAILED',
              }),
            ],
          },
          {
            name: 'Ontology run B',
            type: 'swarm',
            startedBy: 'cli',
            runner: 'opencode',
            task: 'ontology',
            state: 'partial',
            startedAt: '2026-12-16T00:01:00.000Z',
            endedAt: '2026-12-16T00:01:09.000Z',
            done: 1,
            total: 2,
            phase: 'Run partial',
            slices: [
              liveSlice({
                key: 'ontology:agent-desk:Area/src/alpha',
                index: 0,
                state: 'succeeded',
                phase: 'Succeeded',
                attempts: 1,
              }),
              liveSlice({
                key: 'ontology:agent-desk:Area/src/beta',
                index: 1,
                state: 'failed',
                phase: 'Failed',
                attempts: 2,
                errorCode: 'ATLAS_RUNNER_FAILED',
              }),
            ],
          },
        ]),
    })
    try {
      const store = new JobStore(join(own.workspace.cacheDir, DB_FILE))
      let jobA: Job
      let jobB: Job
      try {
        const all = store.list()
        const foundA = all.find((entry) => entry.name === 'Ontology run A')
        const foundB = all.find((entry) => entry.name === 'Ontology run B')
        if (foundA === undefined || foundB === undefined) throw new Error('seeded jobs missing')
        jobA = foundA
        jobB = foundB
      } finally {
        store.close()
      }
      const retryA = deferred<Job>()
      const retryB = deferred<Job>()
      const retrySpy = vi.spyOn(own.api, 'retryJob')
      retrySpy.mockImplementationOnce(() => retryA.promise)
      retrySpy.mockImplementationOnce(() => retryB.promise)
      const onTrackJob = vi.fn()
      render(<RunsBrowser {...screenProps(own, { onTrackJob })} />)
      await screen.findByRole('grid', { name: 'Job history' })

      fireEvent.click(screen.getByRole('row', { name: /Ontology run A, Partial,/ }))
      const detailA = await screen.findByRole('region', {
        name: /job detail for Ontology run A/i,
      })
      fireEvent.click(within(detailA).getByRole('button', { name: 'Retry run' }))

      fireEvent.click(screen.getByRole('row', { name: /Ontology run B, Partial,/ }))
      const detailB = await screen.findByRole('region', {
        name: /job detail for Ontology run B/i,
      })
      fireEvent.click(within(detailB).getByRole('button', { name: 'Retry run' }))
      await waitFor(() => expect(retrySpy).toHaveBeenCalledTimes(2))

      const startedB: Job = {
        ...jobB,
        id: 'retry-job-b',
        state: 'running',
        parentJobId: jobB.id,
        phase: 'Starting 2 slices',
        endedAt: null,
      }
      const startedA: Job = {
        ...jobA,
        id: 'retry-job-a',
        state: 'running',
        parentJobId: jobA.id,
        phase: 'Starting 2 slices',
        endedAt: null,
      }
      await act(async () => {
        retryB.resolve(startedB)
      })
      await waitFor(() => expect(onTrackJob).toHaveBeenCalledWith(startedB))
      await act(async () => {
        retryA.resolve(startedA)
      })
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(onTrackJob).toHaveBeenCalledTimes(1)
      expect(onTrackJob).toHaveBeenLastCalledWith(startedB)
      expect(screen.getByText(/Retry started as job retry-job-b/)).toBeVisible()
    } finally {
      own.cleanup()
    }
  }, 60000)

  it('shows a coded retry refusal in the detail when the retry precondition fails', async () => {
    const stub = createRunnerStub()
    const own = await bootConsole({
      runnerStubDir: stub.dir,
      afterBuild: (workspace) =>
        seedJobs(workspace, [
          {
            name: 'Ontology run',
            type: 'swarm',
            startedBy: 'cli',
            runner: 'opencode',
            task: 'ontology',
            state: 'partial',
            startedAt: '2026-12-16T00:00:00.000Z',
            endedAt: '2026-12-16T00:00:09.000Z',
            done: 1,
            total: 2,
            phase: 'Run partial',
            slices: [
              liveSlice({
                key: 'ontology:agent-desk:Area/src/alpha',
                index: 0,
                state: 'succeeded',
                phase: 'Succeeded',
                attempts: 1,
              }),
              liveSlice({
                key: 'ontology:agent-desk:Area/src/beta',
                index: 1,
                state: 'failed',
                phase: 'Failed',
                attempts: 2,
                errorCode: 'ATLAS_RUNNER_FAILED',
              }),
            ],
          },
        ]),
    })
    try {
      const { rowFor } = await renderRuns(own)
      fireEvent.click(rowFor(/Ontology run/))
      const detail = await screen.findByRole('region', { name: /job detail for Ontology run/i })
      fireEvent.click(within(detail).getByRole('button', { name: 'Retry run' }))
      await waitFor(
        () => {
          expect(
            screen.getByRole('region', { name: /job detail for Ontology run/i }),
          ).toHaveTextContent(/Could not start the retry/)
        },
        { timeout: 10_000 },
      )
      expect(
        screen.getByRole('region', { name: /job detail for Ontology run/i }),
      ).toHaveTextContent('(ATLAS_NO_BUILD)')
    } finally {
      own.cleanup()
    }
  }, 60000)

  it('caps only non-terminal jobs at 95 percent and shows terminal actual coverage', async () => {
    const own = await bootConsole({
      afterBuild: (workspace) =>
        seedJobs(workspace, [
          {
            name: 'Running cap job',
            type: 'build',
            startedBy: 'console',
            state: 'running',
            startedAt: '2026-12-16T00:00:00.000Z',
            done: 2,
            total: 2,
            phase: 'Still running',
          },
          {
            name: 'Succeeded done job',
            type: 'build',
            startedBy: 'console',
            state: 'succeeded',
            startedAt: '2026-12-16T00:00:00.000Z',
            endedAt: '2026-12-16T00:00:05.000Z',
            done: 2,
            total: 2,
            phase: 'Built',
          },
          {
            name: 'Failed partial job',
            type: 'build',
            startedBy: 'console',
            state: 'failed',
            startedAt: '2026-12-16T00:00:00.000Z',
            endedAt: '2026-12-16T00:00:05.000Z',
            done: 1,
            total: 2,
            phase: 'Extracting',
          },
          {
            name: 'Partial mixed job',
            type: 'build',
            startedBy: 'console',
            state: 'partial',
            startedAt: '2026-12-16T00:00:00.000Z',
            endedAt: '2026-12-16T00:00:05.000Z',
            done: 1,
            total: 2,
            phase: 'Run partial',
          },
          {
            name: 'Cancelled none job',
            type: 'sync',
            startedBy: 'console',
            state: 'cancelled',
            startedAt: '2026-12-16T00:00:00.000Z',
            endedAt: '2026-12-16T00:00:05.000Z',
            done: 0,
            total: 2,
            phase: 'Cancelled',
          },
        ]),
    })
    try {
      const { rowFor } = await renderRuns(own)
      expect(rowFor(/Running cap job/).textContent).toContain('2 of 2 (95%)')
      expect(rowFor(/Succeeded done job/).textContent).toContain('2 of 2 (100%)')
      expect(rowFor(/Failed partial job/).textContent).toContain('1 of 2 (50%)')
      expect(rowFor(/Partial mixed job/).textContent).toContain('1 of 2 (50%)')
      expect(rowFor(/Cancelled none job/).textContent).toContain('0 of 2 (0%)')
    } finally {
      own.cleanup()
    }
  }, 60000)
})

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function liveSlice(overrides: Partial<JobSlice> & { key: string; index: number }): JobSlice {
  return {
    title: overrides.key.split('/').at(-1) ?? overrides.key,
    phase: 'Waiting',
    state: 'pending',
    itemId: null,
    module: null,
    targetFiles: [],
    attempts: 0,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    errorCode: null,
    reason: null,
    proposalId: null,
    originRunId: null,
    ...overrides,
  }
}
