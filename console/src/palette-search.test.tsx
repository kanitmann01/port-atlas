// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, configure, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { GraphStore } from '../../src/core/graph/store.ts'
import { JobStore } from '../../src/core/jobs/store.ts'
import { savePortItem } from '../../src/core/registry/items.ts'
import { DB_FILE, type Workspace } from '../../src/core/workspace/config.ts'
import { githubIssuesPageSchema, mapGithubIssue } from '../../src/tracker/gh.ts'
import { repositoryKey } from '../../src/tracker/sync.ts'
import { TrackerStore } from '../../src/tracker/tickets.ts'
import { bootConsole, type ConsoleFixture, renderConsole } from './test/harness.tsx'

// The console boots a real in-process server; under parallel load a fetch and
// its render can take longer than the one second Testing Library waits by default.
configure({ asyncUtilTimeout: 5000 })

const FETCHED_AT = '2026-12-11T08:00:00.000Z'

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
})

function pressChord(letter: string): void {
  fireEvent.keyDown(window, { key: 'g' })
  fireEvent.keyDown(window, { key: letter })
}

function urlParam(name: string): string | null {
  return new URLSearchParams(window.location.search).get(name)
}

/**
 * One built workspace whose four search kinds all answer "desk": item
 * F-021 tracing a Tier 0 capability, the recorded ticket page (252 and 254
 * carry desk titles), a finished "Desk sweep" job, and capability, screen
 * and symbol nodes written through the real graph store.
 */
function seedAll(workspace: Workspace): void {
  savePortItem(workspace.registryDir, {
    schemaVersion: 1,
    id: 'F-021',
    title: 'Desk health signal',
    area: 'Ask',
    parity: 'partial',
    sourceNodeIds: ['agent-desk:Capability/desk'],
    links: [],
    tickets: [],
  })
  const raw = JSON.parse(
    readFileSync(join(process.cwd(), 'src', 'tracker', 'fixtures', 'issues-page1.json'), 'utf8'),
  ) as unknown
  const records = githubIssuesPageSchema.parse(raw).map((item) => mapGithubIssue(item, FETCHED_AT))
  const tracker = new TrackerStore(join(workspace.cacheDir, DB_FILE))
  try {
    tracker.upsertTickets(repositoryKey(workspace), records)
    tracker.saveSyncState({
      repository: repositoryKey(workspace),
      watermark: '2026-12-10T23:24:41Z',
      lastSyncAt: '2026-12-11T08:00:00Z',
      etag: null,
    })
  } finally {
    tracker.close()
  }
  const jobs = new JobStore(join(workspace.cacheDir, DB_FILE))
  try {
    const job = jobs.create({ name: 'Desk sweep', type: 'build', startedBy: 'command' })
    jobs.update(job.id, {
      state: 'succeeded',
      startedAt: '2026-12-13T00:00:00.000Z',
      endedAt: '2026-12-13T00:01:00.000Z',
      done: 3,
      total: 3,
    })
  } finally {
    jobs.close()
  }
  const graph = new GraphStore(join(workspace.cacheDir, DB_FILE))
  try {
    const build = graph.currentBuild()
    if (build === null) throw new Error('the fixture has no current build')
    graph.writeGraph(
      build.id,
      [
        {
          id: 'agent-desk:Capability/desk',
          repo: 'agent-desk',
          kind: 'Capability',
          label: 'Desk health',
          props: { tier: 'tier0', section: 'desk', counterpart: 'unknown' },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'agent-desk:Screen/desk',
          repo: 'agent-desk',
          kind: 'Screen',
          label: 'Desk home screen',
          props: { href: '/desk', label: 'Desk home screen' },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'agent-desk:Symbol/fetchDesk()',
          repo: 'agent-desk',
          kind: 'Symbol',
          label: 'fetchDesk()',
          file: 'src/app.py',
          line: 1,
          props: { tier2Kind: 'function' },
          provenance: 'parsed',
          extractor: 'fixture',
        },
      ],
      [],
    )
  } finally {
    graph.close()
  }
}

describe('palette, / search and URL state (ticket 21)', () => {
  let fixture: ConsoleFixture

  beforeAll(async () => {
    fixture = await bootConsole({ build: true, afterBuild: seedAll })
  }, 120000)

  afterAll(() => fixture.cleanup())

  async function openItems(): Promise<void> {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    pressChord('i')
    await screen.findByRole('grid', { name: 'Work queue items' })
  }

  function openPalette(): HTMLElement {
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    return screen.getByRole('dialog', { name: 'Go to a destination' })
  }

  function openSearch(): { dialog: HTMLElement; input: HTMLElement } {
    fireEvent.keyDown(window, { key: '/' })
    const dialog = screen.getByRole('dialog', {
      name: 'Search items, tickets, runs and graph nodes',
    })
    return { dialog, input: within(dialog).getByRole('combobox') }
  }

  it('orders the palette by context and acts on the focused record from the keyboard', async () => {
    await openItems()
    const dialog = openPalette()
    const options = within(dialog).getAllByRole('option')
    // Contextual actions on the focused item come before the destinations.
    expect(options[0]).toHaveAccessibleName(/Open F-021/)
    expect(options[1]).toHaveAccessibleName(/Peek at F-021/)
    expect(within(dialog).getByText(/never set a status/)).toBeVisible()
    // Safeguard: no option writes a status, marks done or approves anything.
    for (const option of options) {
      expect(option.getAttribute('aria-label') ?? option.textContent ?? '').not.toMatch(
        /mark.*done|set.*status|approve|confirm done/i,
      )
      expect(option.textContent ?? '').not.toMatch(/\bdone\b/i)
    }
    // The current destination (Items) is the first destination row.
    const destinationOptions = options.slice(4)
    expect(destinationOptions[0]).toHaveAccessibleName(/Items/)
    expect(destinationOptions).toHaveLength(10)

    const input = within(dialog).getByRole('combobox')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(urlParam('focus')).toBe('F-021'))
    expect(screen.getByRole('main')).toHaveTextContent('Desk health signal')
  }, 30000)

  it('copies a link to the focused record and says so in the palette', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await openItems()
    const dialog = openPalette()
    fireEvent.click(within(dialog).getByRole('option', { name: /Copy link to F-021/ }))
    expect(await within(dialog).findByText('Link to F-021 copied.')).toBeVisible()
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('view=items'))
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('focus=F-021'))
    expect(screen.getByRole('dialog', { name: 'Go to a destination' })).toBeVisible()
  }, 30000)

  it('searches items, tickets, runs and graph nodes grouped by kind, with tier and trace words', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    const { dialog, input } = openSearch()
    fireEvent.change(input, { target: { value: 'desk' } })
    expect(await within(dialog).findByText('Items (1)')).toBeVisible()
    expect(await within(dialog).findByText(/Tickets \(\d+\)/)).toBeVisible()
    expect(await within(dialog).findByText('Runs (1)')).toBeVisible()
    expect(await within(dialog).findByText('Graph nodes: Capability (1)')).toBeVisible()
    expect(within(dialog).getByRole('option', { name: /F-021: Desk health signal/ })).toBeVisible()
    expect(within(dialog).getByRole('option', { name: /Desk sweep/ })).toBeVisible()
    // Graph-node results keep their tier and old-to-new traceability.
    expect(within(dialog).getByText(/Tier 0 capability/)).toBeVisible()
    expect(within(dialog).getByText(/Linked item F-021/)).toBeVisible()
  }, 30000)

  it('opens a search result on its screen with the record focused in the URL', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    const { dialog, input } = openSearch()
    fireEvent.change(input, { target: { value: 'desk' } })
    const ticket = await within(dialog).findByRole('option', { name: new RegExp(`#${254}:`) })
    fireEvent.click(ticket)
    expect(await screen.findByRole('heading', { level: 1, name: 'Tickets' })).toBeVisible()
    await waitFor(() => expect(urlParam('focus')).toBe('254'))
    expect(urlParam('view')).toBe('tickets')
    expect(
      await screen.findByText(`#${254}: Desk health signal follow-ups (from #${252} reviews)`),
    ).toBeVisible()
  }, 30000)

  it('keeps the query on no-results, across close and reopen', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    const { dialog, input } = openSearch()
    fireEvent.change(input, { target: { value: 'zzqx-nothing' } })
    expect(await within(dialog).findByText(/No results for "zzqx-nothing"/)).toBeVisible()
    expect(input).toHaveValue('zzqx-nothing')
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const reopened = openSearch()
    expect(reopened.input).toHaveValue('zzqx-nothing')
  }, 30000)

  it('shows the search error state with a retry that recovers', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    const { dialog, input } = openSearch()
    fixture.setOffline(true)
    fireEvent.change(input, { target: { value: 'desk' } })
    expect(await within(dialog).findByText('Search did not load')).toBeVisible()
    fixture.setOffline(false)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry search' }))
    expect(await within(dialog).findByText('Items (1)')).toBeVisible()
  }, 30000)

  it('restores a tickets link: tab and focused ticket from the URL', async () => {
    renderConsole(fixture, {}, '?view=tickets&tab=open&focus=254')
    expect(await screen.findByRole('heading', { level: 1, name: 'Tickets' })).toBeVisible()
    await screen.findByRole('grid', { name: 'Tickets ledger' })
    await waitFor(() => expect(urlParam('tab')).toBe('open'))
    await waitFor(() => expect(urlParam('focus')).toBe('254'))
    expect(
      await screen.findByText(`#${254}: Desk health signal follow-ups (from #${252} reviews)`),
    ).toBeVisible()
  }, 30000)

  it('restores an items link: search text and focused item from the URL', async () => {
    renderConsole(fixture, {}, '?view=items&q=desk&focus=F-021')
    await screen.findByRole('grid', { name: 'Work queue items' })
    expect(screen.getByLabelText('Search items')).toHaveValue('desk')
    expect(await screen.findByRole('complementary', { name: 'Selected item F-021' })).toBeVisible()
    await waitFor(() => expect(urlParam('focus')).toBe('F-021'))
  }, 30000)

  it('falls back with an inline note for a stale focused ticket, not an error page', async () => {
    renderConsole(fixture, {}, '?view=tickets&focus=999999')
    expect(await screen.findByRole('heading', { level: 1, name: 'Tickets' })).toBeVisible()
    await screen.findByRole('grid', { name: 'Tickets ledger' })
    expect(
      await screen.findByText(new RegExp(`linked ticket #${999999} is not in this view`)),
    ).toBeVisible()
  }, 30000)

  it('falls back to Overview with an inline note for invalid link values', async () => {
    renderConsole(fixture, {}, '?view=nope&tab=sideways')
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeVisible()
    const note = await screen.findByRole('note')
    expect(note).toHaveTextContent(/not valid here/)
  }, 30000)

  it('writes the view to the URL as it changes, and the copied link restores it', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    pressChord('t')
    await screen.findByRole('grid', { name: 'Tickets ledger' })
    fireEvent.click(screen.getByRole('row', { name: new RegExp(`#${254}:`) }))
    await waitFor(() => expect(urlParam('focus')).toBe('254'))
    expect(urlParam('view')).toBe('tickets')
    const link = window.location.search
    cleanup()
    renderConsole(fixture, {}, link)
    await screen.findByRole('grid', { name: 'Tickets ledger' })
    expect(
      await screen.findByText(`#${254}: Desk health signal follow-ups (from #${252} reviews)`),
    ).toBeVisible()
  }, 30000)

  it('shows the search skeleton while the reads are in flight', async () => {
    const slow = await bootConsole({ build: true, latencyMs: 500 })
    try {
      renderConsole(slow)
      await screen.findByRole('heading', { level: 1, name: 'Overview' })
      const { dialog, input } = openSearch()
      fireEvent.change(input, { target: { value: 'desk' } })
      expect(await within(dialog).findByRole('status', { name: 'Searching' })).toBeVisible()
    } finally {
      cleanup()
      slow.cleanup()
    }
  }, 90000)

  it('reads as first-run before any build, in both palette and search, with an action', async () => {
    const empty = await bootConsole()
    try {
      renderConsole(empty)
      await screen.findByRole('heading', { level: 1, name: 'Overview' })
      const palette = openPalette()
      expect(within(palette).getByText(/No graph is built yet/)).toBeVisible()
      fireEvent.keyDown(window, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      const { dialog, input } = openSearch()
      fireEvent.change(input, { target: { value: 'desk' } })
      expect(await within(dialog).findByText(/No graph is built yet/)).toBeVisible()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Go to Overview' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(screen.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible()
    } finally {
      cleanup()
      empty.cleanup()
    }
  }, 90000)
})
