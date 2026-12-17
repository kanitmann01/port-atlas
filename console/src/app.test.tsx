// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { type JobSlice, JobStore } from '../../src/core/jobs/store.ts'
import { DB_FILE } from '../../src/core/workspace/config.ts'
import { createRunnerStub } from '../../src/swarm/stub.test-utils.ts'
import { ApiError } from './api/client.ts'
import type { Job, StatusReport } from './api/types.ts'
import { buildSentence } from './screens/FirstRunScreen.tsx'
import { BUILT_EMPTY, FIRST_RUN, NO_ACTION_EXCEPTION } from './screens/first-run-states.ts'
import { DESTINATION_IDS } from './shell/destination-ids.ts'
import { DESTINATIONS as DESTINATION_META } from './shell/destinations.tsx'
import { bootConsole, type ConsoleFixture, renderConsole, seedRunningJob } from './test/harness.tsx'

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
})

const DESTINATIONS: Array<{ chord: string; label: string }> = [
  { chord: 'o', label: 'Overview' },
  { chord: 'i', label: 'Items' },
  { chord: 'b', label: 'Board' },
  { chord: 'm', label: 'Port map' },
  { chord: 'f', label: 'Flows' },
  { chord: 'c', label: 'Checklist' },
  { chord: 't', label: 'Tickets' },
  { chord: 'r', label: 'Review' },
  { chord: 'n', label: 'Runs' },
]

function pressChord(letter: string): void {
  fireEvent.keyDown(window, { key: 'g' })
  fireEvent.keyDown(window, { key: letter })
}

/**
 * Every capability the empty-state copy may name, with the console action that
 * would make it real (none when the console cannot do it). The test below
 * checks both directions, so gaining an action forces this table to change.
 */
const CAPABILITIES: Array<{ name: string; pattern: RegExp; action?: string }> = [
  { name: 'building the graph', pattern: /build (the|a) graph/i, action: 'Build the graph' },
  { name: 'rebuilding the graph', pattern: /rebuild/i, action: 'Rebuild the graph' },
  { name: 'opening the Port map', pattern: /port map/i, action: 'Open the Port map' },
  { name: 'feature mining', pattern: /feature mining|mine features/i },
  { name: 'adding content by hand', pattern: /by hand/i },
  { name: 'swarm runs', pattern: /swarm/i },
  { name: 'ticket sync', pattern: /sync/i, action: 'Sync GitHub' },
  { name: 'mapping the port', pattern: /map the port/i },
  { name: 'accepting, editing or rejecting', pattern: /accept, edit or reject/i },
  { name: 'adding a checklist entry', pattern: /add an entry/i, action: 'Add an entry' },
]

describe('the console shell', () => {
  let fixture: ConsoleFixture

  beforeAll(async () => {
    fixture = await bootConsole()
  }, 60000)

  afterAll(() => fixture.cleanup())

  it('lists the ten destinations in the rail', () => {
    renderConsole(fixture)
    const rail = screen.getByRole('navigation', { name: 'Port Atlas' })
    const buttons = within(rail).getAllByRole('button')
    expect(buttons).toHaveLength(10)
    for (const { label } of DESTINATIONS) {
      expect(within(rail).getByRole('button', { name: new RegExp(`^${label}`) }), label)
    }
  })

  it('reaches every destination with g then its letter', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    for (const { chord, label } of DESTINATIONS) {
      pressChord(chord)
      expect(await screen.findByRole('heading', { level: 1, name: label }), chord).toBeVisible()
    }
  })

  it('offers one real action where one exists, and a sentence, never a disabled button, where none does', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    const cases: Array<{ chord: string; action: string | null }> = [
      { chord: 'o', action: 'Build the graph' },
      { chord: 'i', action: 'Build the graph' },
      { chord: 'b', action: 'Build the graph' },
      { chord: 'm', action: 'Build the graph' },
      { chord: 'f', action: 'Build the graph' },
      { chord: 'c', action: 'Add an entry' },
      { chord: 't', action: 'Sync GitHub' },
      { chord: 'r', action: 'Build the graph' },
      { chord: 'n', action: 'Build the graph' },
    ]
    for (const { chord, action } of cases) {
      pressChord(chord)
      const main = screen.getByRole('main')
      const label = DESTINATIONS.find((destination) => destination.chord === chord)?.label as string
      await waitFor(
        () => {
          // Count only once this destination is on screen: counting before the chord lands would read the previous screen.
          expect(screen.getByRole('heading', { level: 1, name: label }), chord).toBeVisible()
          const buttons = within(main).queryAllByRole('button')
          expect(buttons, chord).toHaveLength(action === null ? 0 : 1)
        },
        // The checklist loads its entries over HTTP before its one button exists, and under coverage a destination render can outlast the default wait.
        { timeout: 15_000 },
      )
      if (action !== null) {
        expect(within(main).getByRole('button'), chord).toHaveAccessibleName(action)
        expect(within(main).getByRole('button'), chord).toBeEnabled()
      }
      expect(main.textContent ?? '', chord).not.toMatch(/not built|arrives|coming soon|\bsoon\b/i)
    }
    // Shell-wide: renders every destination against the real in-process server, so under coverage it exceeds the 5s default (CI runners more so).
  }, 30_000)

  it('bounds the no-action exception to the views recorded in D10', () => {
    const decisions = readFileSync(resolve('docs/decisions.md'), 'utf8')
    const d10 = decisions.split('\n').find((line) => line.startsWith('| D10 '))
    expect(d10, 'D10 is recorded in docs/decisions.md').toBeDefined()
    for (const id of NO_ACTION_EXCEPTION) {
      const label = DESTINATION_META.find((destination) => destination.id === id)?.label ?? id
      expect(d10, label).toContain(label)
    }
    for (const id of DESTINATION_IDS) {
      const actionless = [FIRST_RUN[id], BUILT_EMPTY[id]].filter(
        (config) => config.action === undefined,
      )
      if (NO_ACTION_EXCEPTION.includes(id)) {
        expect(actionless, `${id} is listed, so it may not gain an action`).toHaveLength(2)
      } else {
        expect(actionless, `${id} is not listed, so every state needs an action`).toHaveLength(0)
      }
    }
  })

  it('promises only content sources the console really offers', () => {
    const actions = new Set(
      [...Object.values(FIRST_RUN), ...Object.values(BUILT_EMPTY)]
        .map((config) => config.action?.label)
        .filter((label): label is string => label !== undefined),
    )
    for (const capability of CAPABILITIES) {
      if (capability.action === undefined) {
        expect(
          [...actions].filter((label) => capability.pattern.test(label)),
          `${capability.name} is listed as unoffered but an action now offers it`,
        ).toEqual([])
      } else {
        expect(actions.has(capability.action), capability.name).toBe(true)
      }
    }
    for (const [state, configs] of [
      ['first run', FIRST_RUN],
      ['built', BUILT_EMPTY],
    ] as const) {
      for (const [view, config] of Object.entries(configs)) {
        for (const capability of CAPABILITIES) {
          if (!capability.pattern.test(config.body)) continue
          expect(
            capability.action,
            `${state} ${view} promises ${capability.name}, which the console does not offer`,
          ).toBeDefined()
        }
      }
    }
  })

  it('opens the palette from its trigger and from Ctrl K, listing the ten destinations only', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    fireEvent.click(screen.getByRole('button', { name: /Open palette/ }))
    let dialog = screen.getByRole('dialog', { name: 'Go to a destination' })
    expect(within(dialog).getAllByRole('option')).toHaveLength(10)
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: 'runs' } })
    await waitFor(() => expect(within(dialog).getAllByRole('option')).toHaveLength(1))
    expect(within(dialog).getByRole('option')).toHaveAccessibleName(/Runs/)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    dialog = screen.getByRole('dialog', { name: 'Go to a destination' })
    expect(within(dialog).getAllByRole('option')).toHaveLength(10)
    expect(within(dialog).queryByText(/Rebuild graph/)).toBeNull()
  })

  it('reads No sync yet in the top bar', async () => {
    renderConsole(fixture)
    expect(await screen.findByText('No sync yet')).toBeVisible()
  })

  it('opens the key help on ? and closes it on Escape', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    fireEvent.keyDown(window, { key: '?' })
    const dialog = screen.getByRole('dialog', { name: 'Keyboard' })
    expect(within(dialog).getByText('g then a letter')).toBeVisible()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('wraps Tab inside the help overlay and returns focus to the Keys button on Escape', async () => {
    // jsdom never lays out, so every control reports no client rects and would
    // look hidden to OverlayFrame's focus trap. Count each one as rendered.
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (
      this: HTMLElement,
    ) {
      return [this.getBoundingClientRect()] as unknown as DOMRectList
    })
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    const trigger = screen.getByRole('button', { name: /Keys/ })
    trigger.focus()
    fireEvent.keyDown(window, { key: '?' })
    const dialog = screen.getByRole('dialog', { name: 'Keyboard' })
    const close = within(dialog).getByRole('button', { name: 'Close keyboard help' })
    await waitFor(() => expect(close).toHaveFocus())

    // The real overlay has one target, so the wrap cannot show; two more do.
    const second = document.createElement('button')
    second.textContent = 'Second target'
    dialog.appendChild(second)
    const third = document.createElement('button')
    third.textContent = 'Third target'
    dialog.appendChild(third)

    third.focus()
    fireEvent.keyDown(third, { key: 'Tab' })
    expect(close).toHaveFocus()
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true })
    expect(third).toHaveFocus()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it('switches the three density tiers and remembers one per view', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    const density = screen.getByLabelText('Density')
    const main = screen.getByRole('main')

    fireEvent.change(density, { target: { value: 'compact' } })
    expect(main).toHaveAttribute('data-density', 'compact')
    pressChord('i')
    await screen.findByRole('heading', { level: 1, name: 'Items' })
    expect(screen.getByRole('main')).not.toHaveAttribute('data-density')
    pressChord('o')
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    expect(screen.getByRole('main')).toHaveAttribute('data-density', 'compact')

    fireEvent.change(screen.getByLabelText('Density'), { target: { value: 'comfortable' } })
    expect(screen.getByRole('main')).toHaveAttribute('data-density', 'comfortable')
    fireEvent.change(screen.getByLabelText('Density'), { target: { value: 'default' } })
    expect(screen.getByRole('main')).not.toHaveAttribute('data-density')
  })

  it('counts every node of the build in the build sentence, as the rail does', () => {
    const status: StatusReport = {
      workspace: '/workspace',
      build: { id: 'build-1', builtAt: '2026-01-01T00:00:00.000Z', substrate: 'graphify' },
      stale: false,
      nodes: 10,
      repositories: [
        {
          name: 'agent-desk',
          role: 'source',
          path: '/agent-desk',
          pinnedCommit: 'aaaaaaa111',
          head: 'aaaaaaa111',
          stale: false,
          nodes: 5,
          edges: 2,
        },
        {
          name: 'nexuus-bot',
          role: 'target',
          path: '/nexuus-bot',
          pinnedCommit: 'bbbbbbb222',
          head: 'bbbbbbb222',
          stale: false,
          nodes: 4,
          edges: 1,
        },
      ],
      shared: { nodes: 0, edges: 0, byExtractor: {} },
      totals: { nodes: 10, edges: 3 },
      job: null,
    }
    expect(buildSentence(status)).toBe(
      'The graph is built from agent-desk at aaaaaaa and nexuus-bot at bbbbbbb (10 nodes).',
    )
  })

  it('shows a job older than 30 seconds in the status-line tray, leading to Runs', async () => {
    const own = await bootConsole()
    try {
      seedRunningJob(own.workspace, new Date(Date.now() - 40_000))
      renderConsole(own)
      const tray = await screen.findByRole('button', { name: /Build graph: Extracting agent-desk/ })
      fireEvent.click(tray)
      expect(await screen.findByRole('heading', { level: 1, name: 'Runs' })).toBeVisible()
      expect(screen.getByRole('main')).toHaveTextContent('Active job: Build graph is running')
      expect(screen.getByRole('main')).toHaveTextContent('Showing 1 to 1 of 1 jobs')
    } finally {
      own.cleanup()
    }
  })

  it('shows a live swarm run in the tray and reattaches to it on reload', async () => {
    const own = await bootConsole()
    try {
      seedLiveSwarmJob(own.workspace, new Date(Date.now() - 40_000))
      const first = renderConsole(own)
      const tray = await screen.findByRole('button', {
        name: /Ontology run: Running ontology:agent-desk:Area\/beta \(1 of 2\)/,
      })
      expect(tray.textContent).toContain('(1 of 2)')
      fireEvent.click(tray)
      expect(await screen.findByRole('heading', { level: 1, name: 'Runs' })).toBeVisible()
      const main = screen.getByRole('main')
      expect(main).toHaveTextContent('Active job: Ontology run is running')
      expect(main).toHaveTextContent('1 of 2')
      expect(await screen.findByRole('region', { name: 'Job slices' })).toHaveTextContent(
        'ontology:agent-desk:Area/alpha',
      )
      expect(screen.getByRole('button', { name: 'Stop job' })).toBeEnabled()

      // Reload the console: the active swarm job comes back from /api/status
      // and the tray reattaches with its phase and progress.
      first.unmount()
      renderConsole(own)
      const again = await screen.findByRole('button', {
        name: /Ontology run: Running ontology:agent-desk:Area\/beta \(1 of 2\)/,
      })
      expect(again).toBeVisible()
      fireEvent.click(again)
      expect(await screen.findByRole('region', { name: 'Job slices' })).toHaveTextContent(
        'ontology:agent-desk:Area/beta',
      )
    } finally {
      own.cleanup()
    }
  })

  it('adopts a new active swarm job when focus reports it after the previous job ended', async () => {
    const own = await bootConsole()
    let view: ReturnType<typeof renderConsole> | undefined
    try {
      const firstId = seedLiveSwarmJob(own.workspace, new Date(Date.now() - 40_000))
      view = renderConsole(own)
      await screen.findByRole('button', {
        name: /Ontology run: Running ontology:agent-desk:Area\/beta \(1 of 2\)/,
      })
      const store = new JobStore(join(own.workspace.cacheDir, DB_FILE))
      try {
        store.update(firstId, {
          state: 'cancelled',
          phase: 'Cancelled',
          endedAt: new Date().toISOString(),
        })
      } finally {
        store.close()
      }
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: /Ontology run:/ })).toBeNull(),
      )
      seedLiveSwarmJob(own.workspace, new Date(Date.now() - 50_000), {
        name: 'Mapping run',
        keys: ['mapping:agent-desk:Item/F-001', 'mapping:agent-desk:Item/F-002'],
      })
      window.dispatchEvent(new Event('focus'))
      const tray = await screen.findByRole('button', {
        name: /Mapping run: Running mapping:agent-desk:Item\/F-002 \(1 of 2\)/,
      })
      expect(tray.textContent).toContain('(1 of 2)')
    } finally {
      view?.unmount()
      await new Promise((resolve) => setTimeout(resolve, 50))
      own.cleanup()
    }
  })

  it('keeps the tray clock ticking across polls and crosses the 30-second threshold', async () => {
    const own = await bootConsole()
    const realNow = Date.now.bind(Date)
    let offset = 0
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
    let view: ReturnType<typeof renderConsole> | undefined
    try {
      seedLiveSwarmJob(own.workspace, new Date(realNow() - 29_000))
      view = renderConsole(own)
      await screen.findByRole('heading', { level: 1, name: 'Overview' })
      // With jobPollMs 25 the job object is replaced many times before one
      // second passes; the tray clock must still tick once and cross 30s.
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(screen.queryByRole('button', { name: /Ontology run:/ })).toBeNull()
      offset = 2_000
      const tray = await screen.findByRole(
        'button',
        { name: /Ontology run: Running ontology:agent-desk:Area\/beta \(1 of 2\)/ },
        { timeout: 3000 },
      )
      expect(tray).toBeVisible()

      // Reloading the console reattaches to the same live job with its tray.
      view.unmount()
      view = renderConsole(own)
      expect(
        await screen.findByRole(
          'button',
          { name: /Ontology run: Running ontology:agent-desk:Area\/beta \(1 of 2\)/ },
          { timeout: 3000 },
        ),
      ).toBeVisible()
    } finally {
      clock.mockRestore()
      view?.unmount()
      own.cleanup()
    }
  }, 60000)

  it('ticks the tray clock for a swarm job that starts after the console mounted', async () => {
    const own = await bootConsole()
    const realNow = Date.now.bind(Date)
    let offset = 0
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
    try {
      const view = renderConsole(own)
      await screen.findByRole('heading', { level: 1, name: 'Overview' })
      // Started after mount, so the mount-time clock is before startedAt.
      seedLiveSwarmJob(own.workspace, new Date(realNow()))
      window.dispatchEvent(new Event('focus'))
      await waitFor(
        () => {
          expect(screen.queryByRole('button', { name: /Ontology run:/ })).toBeNull()
        },
        { timeout: 3000 },
      )
      await new Promise((resolve) => setTimeout(resolve, 300))
      offset = 31_000
      const tray = await screen.findByRole(
        'button',
        { name: /Ontology run: Running ontology:agent-desk:Area\/beta \(1 of 2\)/ },
        { timeout: 3000 },
      )
      expect(tray).toBeVisible()
      view.unmount()
    } finally {
      clock.mockRestore()
      own.cleanup()
    }
  }, 60000)

  it('adopts a retry started from the Runs detail into the shared job and tray immediately', async () => {
    const realNow = Date.now.bind(Date)
    let offset = 0
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
    const stub = createRunnerStub({ behaviour: 'setInterval(() => {}, 1000)' })
    let originalId = ''
    const own = await bootConsole({
      build: true,
      sourceFiles: {
        'src/alpha/a.py': 'def alpha():\n    return 1\n',
        'src/beta/b.py': 'def beta():\n    return 2\n',
      },
      runnerStubDir: stub.dir,
      afterBuild: (workspace) => {
        originalId = seedPartialSwarmJob(workspace)
      },
    })
    try {
      renderConsole(own, {}, `?view=runs&focus=${encodeURIComponent(originalId)}`)
      const detail = await screen.findByRole('region', {
        name: /job detail for Ontology run/i,
      })
      fireEvent.click(within(detail).getByRole('button', { name: 'Retry run' }))

      let firstChildId = ''
      await waitFor(
        () => {
          const store = new JobStore(join(own.workspace.cacheDir, DB_FILE))
          try {
            const child = store
              .list()
              .find((job) => job.parentJobId === originalId && job.state === 'running')
            expect(child).toBeDefined()
            firstChildId = child?.id ?? ''
          } finally {
            store.close()
          }
        },
        { timeout: 15_000 },
      )
      offset = 31_000
      const tray = await screen.findByRole(
        'button',
        { name: /Ontology run: .+ \(/ },
        { timeout: 5000 },
      )
      expect(tray).toBeVisible()

      await own.api.cancelJob(firstChildId)
      await own.server.jobs.waitFor(firstChildId)
      await waitFor(
        () => {
          expect(screen.queryByRole('button', { name: /Ontology run:/ })).toBeNull()
        },
        { timeout: 5000 },
      )

      fireEvent.click(await screen.findByRole('row', { name: /Ontology run, Partial,/ }))
      const originalDetail = await screen.findByRole('region', {
        name: /job detail for Ontology run/i,
      })
      fireEvent.click(within(originalDetail).getByRole('button', { name: 'Retry run' }))

      let secondChildId = ''
      await waitFor(
        () => {
          const store = new JobStore(join(own.workspace.cacheDir, DB_FILE))
          try {
            const child = store
              .list()
              .find(
                (job) =>
                  job.parentJobId === originalId &&
                  job.id !== firstChildId &&
                  job.state === 'running',
              )
            expect(child).toBeDefined()
            secondChildId = child?.id ?? ''
          } finally {
            store.close()
          }
        },
        { timeout: 15_000 },
      )
      const secondTray = await screen.findByRole(
        'button',
        { name: /Ontology run: .+ \(/ },
        { timeout: 5000 },
      )
      expect(secondTray).toBeVisible()

      await own.api.cancelJob(secondChildId)
      await own.server.jobs.waitFor(secondChildId)
    } finally {
      clock.mockRestore()
      own.cleanup()
    }
  }, 90000)

  it('keeps a pending build start when a fresh null status arrives before it lands', async () => {
    const realNow = Date.now.bind(Date)
    let offset = 0
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
    const own = await bootConsole({
      runBuild: (_onProgress, signal) =>
        new Promise<{ nodes: number; edges: number }>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('build stopped')), {
            once: true,
          })
        }),
    })
    const realStartBuild = own.api.startBuild.bind(own.api)
    let startCalls = 0
    let releaseStart: () => void = () => {}
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve
    })
    vi.spyOn(own.api, 'startBuild').mockImplementation(async () => {
      startCalls += 1
      if (startCalls === 1) {
        throw new ApiError({
          code: 'CONSOLE_OFFLINE',
          message: 'The console could not reach the server',
          status: 0,
        })
      }
      await startGate
      return realStartBuild()
    })
    const realStatus = own.api.status.bind(own.api)
    let intercept = false
    let markCaptured = (): void => {}
    const captured = new Promise<void>((resolve) => {
      markCaptured = resolve
    })
    vi.spyOn(own.api, 'status').mockImplementation(async () => {
      const report = await realStatus()
      if (intercept) {
        intercept = false
        markCaptured()
      }
      return report
    })
    let view: ReturnType<typeof renderConsole> | undefined
    try {
      view = renderConsole(own)
      fireEvent.click(await screen.findByRole('button', { name: 'Build the graph' }))
      await screen.findByText('The build failed')
      fireEvent.click(screen.getByRole('button', { name: 'Build the graph' }))
      await waitFor(() => expect(startCalls).toBe(2))

      // The second click owns a pending start; a fresh focus refresh before
      // the deferred start reaches the server sees no active job.
      intercept = true
      window.dispatchEvent(new Event('focus'))
      await captured
      await new Promise((resolve) => setTimeout(resolve, 100))
      offset = 31_000
      releaseStart()
      expect(
        await screen.findByRole('button', { name: /Build graph: / }, { timeout: 5000 }),
      ).toBeVisible()

      let jobId = ''
      await waitFor(
        () => {
          const store = new JobStore(join(own.workspace.cacheDir, DB_FILE))
          try {
            const active = store
              .list()
              .find(
                (job) =>
                  job.type === 'build' && (job.state === 'queued' || job.state === 'running'),
              )
            expect(active).toBeDefined()
            jobId = active?.id ?? ''
          } finally {
            store.close()
          }
        },
        { timeout: 5000 },
      )
      await own.api.cancelJob(jobId)
      await own.server.jobs.waitFor(jobId)
    } finally {
      view?.unmount()
      await new Promise((resolve) => setTimeout(resolve, 100))
      clock.mockRestore()
      own.cleanup()
    }
  }, 60000)

  it('keeps a newer tracked retry when a delayed status response reports an older active job', async () => {
    const stub = createRunnerStub({ behaviour: 'setInterval(() => {}, 1000)' })
    let originalId = ''
    const own = await bootConsole({
      build: true,
      sourceFiles: {
        'src/alpha/a.py': 'def alpha():\n    return 1\n',
        'src/beta/b.py': 'def beta():\n    return 2\n',
      },
      runnerStubDir: stub.dir,
      afterBuild: (workspace) => {
        originalId = seedPartialSwarmJob(workspace)
      },
    })
    const realNow = Date.now.bind(Date)
    let offset = 0
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
    const realStatus = own.api.status.bind(own.api)
    let intercept = false
    let markCaptured = (): void => {}
    const captured = new Promise<void>((resolve) => {
      markCaptured = resolve
    })
    let releaseStatus = (): void => {}
    const release = new Promise<void>((resolve) => {
      releaseStatus = resolve
    })
    vi.spyOn(own.api, 'status').mockImplementation(async () => {
      const report = await realStatus()
      if (!intercept) return report
      intercept = false
      markCaptured()
      await release
      return report
    })
    let view: ReturnType<typeof renderConsole> | undefined
    try {
      view = renderConsole(own, {}, `?view=runs&focus=${encodeURIComponent(originalId)}`)
      const detail = await screen.findByRole('region', {
        name: /job detail for Ontology run/i,
      })
      seedRunningJob(own.workspace, new Date(realNow() - 40_000))
      intercept = true
      window.dispatchEvent(new Event('focus'))
      await captured
      fireEvent.click(within(detail).getByRole('button', { name: 'Retry run' }))
      const childId = await waitForRetryChild(own, originalId)
      offset = 31_000
      expect(
        await screen.findByRole('button', { name: /Ontology run: .+ \(/ }, { timeout: 5000 }),
      ).toBeVisible()
      releaseStatus()
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(screen.getByRole('button', { name: /Ontology run: .+ \(/ })).toBeVisible()
      expect(screen.queryByRole('button', { name: /Build graph:/ })).toBeNull()
      await own.api.cancelJob(childId)
      await own.server.jobs.waitFor(childId)
    } finally {
      view?.unmount()
      await new Promise((resolve) => setTimeout(resolve, 100))
      clock.mockRestore()
      own.cleanup()
    }
  }, 90000)

  it('keeps a newer active retry when a delayed status response reports a finished job', async () => {
    const stub = createRunnerStub({ behaviour: 'setInterval(() => {}, 1000)' })
    let originalId = ''
    let finishedJob: Job | null = null
    const own = await bootConsole({
      build: true,
      sourceFiles: {
        'src/alpha/a.py': 'def alpha():\n    return 1\n',
        'src/beta/b.py': 'def beta():\n    return 2\n',
      },
      runnerStubDir: stub.dir,
      afterBuild: (workspace) => {
        originalId = seedPartialSwarmJob(workspace)
      },
    })
    const realNow = Date.now.bind(Date)
    let offset = 0
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
    const realStatus = own.api.status.bind(own.api)
    let intercept = false
    let markCaptured = (): void => {}
    const captured = new Promise<void>((resolve) => {
      markCaptured = resolve
    })
    let releaseStatus = (): void => {}
    const release = new Promise<void>((resolve) => {
      releaseStatus = resolve
    })
    vi.spyOn(own.api, 'status').mockImplementation(async () => {
      const report = await realStatus()
      if (!intercept) return report
      intercept = false
      markCaptured()
      await release
      return { ...report, job: finishedJob }
    })
    let view: ReturnType<typeof renderConsole> | undefined
    try {
      const store = new JobStore(join(own.workspace.cacheDir, DB_FILE))
      try {
        const record = store.get(originalId)
        if (record === null) throw new Error('seeded partial job missing')
        finishedJob = record
      } finally {
        store.close()
      }
      view = renderConsole(own, {}, `?view=runs&focus=${encodeURIComponent(originalId)}`)
      const detail = await screen.findByRole('region', {
        name: /job detail for Ontology run/i,
      })
      intercept = true
      window.dispatchEvent(new Event('focus'))
      await captured
      fireEvent.click(within(detail).getByRole('button', { name: 'Retry run' }))
      const childId = await waitForRetryChild(own, originalId)
      offset = 31_000
      expect(
        await screen.findByRole('button', { name: /Ontology run: .+ \(/ }, { timeout: 5000 }),
      ).toBeVisible()
      releaseStatus()
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(screen.getByRole('button', { name: /Ontology run: .+ \(/ })).toBeVisible()
      await own.api.cancelJob(childId)
      await own.server.jobs.waitFor(childId)
    } finally {
      view?.unmount()
      await new Promise((resolve) => setTimeout(resolve, 100))
      clock.mockRestore()
      own.cleanup()
    }
  }, 90000)
})

async function waitForRetryChild(own: ConsoleFixture, originalId: string): Promise<string> {
  let childId = ''
  await waitFor(
    () => {
      const store = new JobStore(join(own.workspace.cacheDir, DB_FILE))
      try {
        const child = store
          .list()
          .find((job) => job.parentJobId === originalId && job.state === 'running')
        expect(child).toBeDefined()
        childId = child?.id ?? ''
      } finally {
        store.close()
      }
    },
    { timeout: 15_000 },
  )
  return childId
}

function seedPartialSwarmJob(workspace: Parameters<typeof seedRunningJob>[0]): string {
  const startedAt = new Date('2026-12-16T00:00:00.000Z')
  const slices: JobSlice[] = [
    {
      key: 'ontology:agent-desk:Area/src/alpha',
      index: 0,
      title: 'alpha',
      phase: 'Succeeded',
      state: 'succeeded',
      itemId: null,
      module: null,
      targetFiles: [],
      attempts: 1,
      startedAt: '2026-12-16T00:00:01.000Z',
      finishedAt: '2026-12-16T00:00:03.000Z',
      durationMs: 2000,
      errorCode: null,
      reason: null,
      proposalId: 'P-001',
      originRunId: null,
    },
    {
      key: 'ontology:agent-desk:Area/src/beta',
      index: 1,
      title: 'beta',
      phase: 'Failed',
      state: 'failed',
      itemId: null,
      module: null,
      targetFiles: [],
      attempts: 2,
      startedAt: '2026-12-16T00:00:03.000Z',
      finishedAt: '2026-12-16T00:00:09.000Z',
      durationMs: 6000,
      errorCode: 'ATLAS_RUNNER_FAILED',
      reason: 'ATLAS_RUNNER_FAILED: the runner exited without a valid answer',
      proposalId: null,
      originRunId: null,
    },
  ]
  const store = new JobStore(join(workspace.cacheDir, DB_FILE))
  try {
    const job = store.createSwarmJob(
      {
        name: 'Ontology run',
        type: 'swarm',
        startedBy: 'cli',
        runner: 'opencode',
        model: 'test-model',
        task: 'ontology',
        runId: 'run-partial-original',
      },
      {
        phase: 'Starting 2 slices',
        total: 2,
        startedAt: startedAt.toISOString(),
        slices,
      },
    )
    store.finishSwarmJob(job.id, {
      state: 'partial',
      done: 1,
      total: 2,
      phase: 'Run partial',
      endedAt: '2026-12-16T00:00:09.000Z',
      error: {
        code: 'ATLAS_RUN_PARTIAL',
        message: 'The run finished with 1 failed slice',
        why: `Failed slices: ${slices[1]?.key ?? ''}; see each slice error code for the category`,
        fix: 'Fix what the slice error codes name, then run again',
        preserved: `the slice cache keeps 1 finished slice; a retry resumes ${slices[1]?.key ?? ''}`,
      },
      preserved: `the slice cache keeps 1 finished slice; a retry resumes ${slices[1]?.key ?? ''}`,
      slices,
    })
    return job.id
  } finally {
    store.close()
  }
}

function seedLiveSwarmJob(
  workspace: Parameters<typeof seedRunningJob>[0],
  startedAt: Date,
  options: { name?: string; keys?: [string, string] } = {},
): string {
  const name = options.name ?? 'Ontology run'
  const keys = options.keys ?? ['ontology:agent-desk:Area/alpha', 'ontology:agent-desk:Area/beta']
  const titleOf = (key: string): string => key.split('/').at(-1) ?? key
  const slices: JobSlice[] = [
    {
      key: keys[0],
      index: 0,
      title: titleOf(keys[0]),
      phase: 'Succeeded',
      state: 'succeeded',
      itemId: null,
      module: null,
      targetFiles: [],
      attempts: 1,
      startedAt: new Date(startedAt.getTime() + 1_000).toISOString(),
      finishedAt: new Date(startedAt.getTime() + 2_000).toISOString(),
      durationMs: 1000,
      errorCode: null,
      reason: null,
      proposalId: 'P-001',
      originRunId: null,
    },
    {
      key: keys[1],
      index: 1,
      title: titleOf(keys[1]),
      phase: 'Running',
      state: 'running',
      itemId: null,
      module: null,
      targetFiles: [],
      attempts: 1,
      startedAt: new Date(startedAt.getTime() + 2_000).toISOString(),
      finishedAt: null,
      durationMs: null,
      errorCode: null,
      reason: null,
      proposalId: null,
      originRunId: null,
    },
  ]
  const store = new JobStore(join(workspace.cacheDir, DB_FILE))
  try {
    const job = store.createSwarmJob(
      {
        name,
        type: 'swarm',
        startedBy: 'cli',
        runner: 'opencode',
        model: 'test-model',
      },
      {
        phase: 'Starting 2 slices',
        total: 2,
        startedAt: startedAt.toISOString(),
        slices,
      },
    )
    store.updateSwarmProgress(job.id, {
      phase: `Running ${keys[1]}`,
      done: 1,
      total: 2,
      slices,
    })
    return job.id
  } finally {
    store.close()
  }
}
