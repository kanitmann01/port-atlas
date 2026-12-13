// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { savePortItem } from '../../../src/core/registry/items.ts'
import { DB_FILE, type Workspace } from '../../../src/core/workspace/config.ts'
import type { PortItem } from '../../../src/shared/contracts.ts'
import { githubIssuesPageSchema, mapGithubIssue } from '../../../src/tracker/gh.ts'
import { repositoryKey } from '../../../src/tracker/sync.ts'
import { TrackerStore } from '../../../src/tracker/tickets.ts'
import type { ApiClient } from '../api/client.ts'
import type { StatusReport } from '../api/types.ts'
import type { ScreenProps } from '../shell/screen-props.ts'
import { bootConsole, type ConsoleFixture, renderConsole } from '../test/harness.tsx'
import { TicketsScreen } from './TicketsScreen.tsx'

// The console boots a real in-process server; under parallel load a fetch and
// its render can take longer than the one second Testing Library waits by default.
configure({ asyncUtilTimeout: 5000 })

const FETCHED_AT = '2026-12-11T08:00:00.000Z'
const LAST_SYNC = '2026-12-11T08:00:00Z'

afterEach(cleanup)

function item(fields: Partial<PortItem> & { id: string }): PortItem {
  return {
    schemaVersion: 1,
    title: `Item ${fields.id}`,
    area: 'Ask',
    parity: 'partial',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [],
    ...fields,
  }
}

/**
 * Seed exactly what a sync leaves behind, from the recorded gh page (never a
 * live call): ticket 254 open and linked (F-001 by registry linkage, F-012 by body
 * marker), the rest closed or merged and unlinked, with a saved sync state.
 */
function seedTickets(workspace: Workspace): void {
  savePortItem(
    workspace.registryDir,
    item({ id: 'F-001', title: 'Desk health signal', tickets: [{ number: 254, kind: 'issue' }] }),
  )
  const raw = JSON.parse(
    readFileSync(join(process.cwd(), 'src', 'tracker', 'fixtures', 'issues-page1.json'), 'utf8'),
  ) as unknown
  const records = githubIssuesPageSchema
    .parse(raw)
    .map((rawItem) => mapGithubIssue(rawItem, FETCHED_AT))
    .map((record) => (record.number === 254 ? { ...record, itemIds: ['F-012'] } : record))
  const store = new TrackerStore(join(workspace.cacheDir, DB_FILE))
  try {
    store.upsertTickets(repositoryKey(workspace), records)
    store.saveSyncState({
      repository: repositoryKey(workspace),
      watermark: '2026-12-10T23:24:41Z',
      lastSyncAt: LAST_SYNC,
      etag: null,
    })
  } finally {
    store.close()
  }
}

/** Seed the one hostile record: a real gh shape whose body attacks the peek. */
function seedHostile(workspace: Workspace): void {
  const raw = JSON.parse(
    readFileSync(
      join(process.cwd(), 'src', 'tracker', 'fixtures', 'issue-hostile-body.json'),
      'utf8',
    ),
  ) as unknown
  const records = githubIssuesPageSchema
    .parse([raw])
    .map((item) => mapGithubIssue(item, FETCHED_AT))
  const store = new TrackerStore(join(workspace.cacheDir, DB_FILE))
  try {
    store.upsertTickets(repositoryKey(workspace), records)
    store.saveSyncState({
      repository: repositoryKey(workspace),
      watermark: '2026-12-10T14:46:08Z',
      lastSyncAt: LAST_SYNC,
      etag: null,
    })
  } finally {
    store.close()
  }
}

function statusReport(overrides: Partial<StatusReport> = {}): StatusReport {
  return {
    workspace: '/unused',
    build: { id: 'build-1', builtAt: FETCHED_AT, substrate: 'graphify' },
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
    destination: 'tickets',
    onNavigate: vi.fn(),
    density: 'default',
    onSummary: vi.fn(),
    onChips: vi.fn(),
    ...overrides,
  }
}

async function renderTickets(fixture: ConsoleFixture, overrides: Partial<ScreenProps> = {}) {
  const props = screenProps(fixture, overrides)
  const view = render(<TicketsScreen {...props} />)
  await screen.findByRole('grid', { name: 'Tickets ledger' })
  const rowFor = (number: number): HTMLElement =>
    screen.getByRole('row', { name: new RegExp(`#${number}:`) })
  return { props, view, rowFor }
}

function expectNoCreateAction(container: HTMLElement): void {
  const buttons = within(container)
    .queryAllByRole('button')
    .map((button) => button.textContent)
  for (const label of buttons) {
    expect(label ?? '', 'no create control is offered (D24)').not.toMatch(/create|new ticket/i)
  }
}

describe('the tickets screen (real in-process handler)', () => {
  let fixture: ConsoleFixture

  afterAll(() => {
    fixture?.cleanup()
  })

  it('renders the dense ledger in number order with tab counts and the last sync time in words', async () => {
    fixture = await bootConsole({ build: true, afterBuild: seedTickets })
    const { view, rowFor } = await renderTickets(fixture)

    const ids = screen.getAllByRole('row').map((row) => row.getAttribute('data-grid-row'))
    expect(ids).toEqual(['219', '236', '243', '252', '253', '254'])

    // Stated behaviour on the surface: order and truncation.
    expect(document.body.textContent).toContain('number ascending')
    expect(document.body.textContent).toContain('cells truncate')

    // Tab counts come from the store counts in the same response.
    expect(screen.getByRole('button', { name: 'All (6)' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Open (1)' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Closed (5)' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Not linked (5)' })).toBeVisible()

    // The last sync time is labelled in words, with its age and the stale
    // consequence: this ledger is only as fresh as that sync.
    expect(document.body.textContent).toContain(`Last synced at ${LAST_SYNC}`)
    expect(document.body.textContent).toMatch(/\bago\b/)
    expect(document.body.textContent).toContain('may be out of date')

    // A linked row and an unlinked row read honestly in the table.
    expect(rowFor(254).textContent).toContain('F-001')
    expect(rowFor(254).textContent).toContain('Open')
    expect(rowFor(219).textContent).toContain('Not linked')
    // The close reason is its own column: 219 closed completed, 253 merged.
    expect(screen.getByText('Close reason')).toBeVisible()
    expect(rowFor(219).textContent).toContain('completed')
    expect(rowFor(253).textContent).toContain('Merged')
    // Ticket state never feeds Done, stated beside the counts.
    expect(document.body.textContent).toContain('never feed Done')
    // The sync action is on the screen itself (ticket #15).
    expect(screen.getByRole('button', { name: 'Sync GitHub' })).toBeVisible()

    expectNoCreateAction(view.container)
  }, 60000)

  it('opens a row to the synced detail, marking linked items and naming the unlinked state', async () => {
    const { rowFor } = await renderTickets(fixture)

    fireEvent.click(rowFor(254))
    const detail = await screen.findByRole('region', { name: /ticket 254 detail/i })
    expect(detail.textContent).toContain('Desk health signal follow-ups')
    expect(detail.textContent).toContain('Follow-ups recorded from the code/UI review')
    const linked = await screen.findByRole('region', { name: /linked port items for ticket 254/i })
    expect(linked.textContent).toContain('Linked port items')
    expect(linked.textContent).toContain('F-001')
    expect(linked.textContent).toContain('F-012')
    expect(linked.textContent).toContain('linked item')
    expect(within(detail).getByRole('link', { name: /github\.com.*254/ })).toBeVisible()
    // Timestamps from the synced record, in words.
    expect(detail.textContent).toContain('Created')
    expect(detail.textContent).toContain('Updated')

    fireEvent.click(rowFor(219))
    await screen.findByRole('region', { name: /ticket 219 detail/i })
    const unlinked = await screen.findByRole('region', {
      name: /linked port items for ticket 219/i,
    })
    expect(unlinked.textContent).toContain('Not linked to any port item')
  }, 60000)

  it('opens the link dry run from the detail, showing the marker and gate blockers while writing nothing (ticket #27)', async () => {
    const { rowFor } = await renderTickets(fixture)
    fireEvent.click(rowFor(219))
    const section = await screen.findByRole('region', { name: /link item dry run for ticket 219/i })
    expect(section.textContent).toContain('never makes an item planned or Done')

    // F-001 exists in this seed with no criteria recorded, so the gate
    // blocker is named by the preview.
    fireEvent.change(screen.getByLabelText('Link item id'), { target: { value: 'F-001' } })
    fireEvent.click(screen.getByRole('button', { name: 'Preview link dry run' }))

    await waitFor(() => {
      expect(section.textContent).toContain('<!-- port-atlas: F-001 -->')
    })
    expect(section.textContent).toContain('not marked yet')
    expect(section.textContent).toContain('acceptance criteria are not recorded for this item')
    expect(section.textContent).toContain('Would-run gh (not executed)')
    expect(section.textContent).toContain('Nothing was created or linked')
    expect(section.textContent).toContain('linked count 0')

    // The synced store is unchanged: the dry run edited no ticket body.
    const store = new TrackerStore(join(fixture.workspace.cacheDir, DB_FILE))
    try {
      const record = store.getTicket(repositoryKey(fixture.workspace), 219)
      expect(record?.body).not.toContain('port-atlas:')
      expect(record?.itemIds).toEqual([])
    } finally {
      store.close()
    }
  }, 60000)

  it('filters by tab and search, and the no-results state clears them', async () => {
    await renderTickets(fixture)

    fireEvent.click(screen.getByRole('button', { name: 'Open (1)' }))
    await waitFor(() => {
      expect(screen.getAllByRole('row').map((row) => row.getAttribute('data-grid-row'))).toEqual([
        '254',
      ])
    })

    fireEvent.click(screen.getByRole('button', { name: 'Closed (5)' }))
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(5))

    fireEvent.click(screen.getByRole('button', { name: 'Not linked (5)' }))
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(5))

    fireEvent.change(screen.getByLabelText('Search tickets'), {
      target: { value: 'onboarding' },
    })
    await waitFor(() => {
      expect(screen.getAllByRole('row').map((row) => row.getAttribute('data-grid-row'))).toEqual([
        '236',
        '253',
      ])
    })

    fireEvent.change(screen.getByLabelText('Search tickets'), {
      target: { value: 'no-such-ticket' },
    })
    const empty = await screen.findByRole('region', { name: /no tickets match/i })
    expect(empty.textContent).toContain('no-such-ticket')
    expect(empty.textContent).toContain('6 tickets exist')
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(6))
  }, 60000)

  it('moves selection by keyboard from the grid into the detail', async () => {
    const { rowFor } = await renderTickets(fixture)
    const first = rowFor(219)
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(await screen.findByRole('region', { name: /ticket 236 detail/i })).toBeVisible()
    expect(document.activeElement).toBe(rowFor(236))
    fireEvent.keyDown(rowFor(236), { key: 'End' })
    expect(await screen.findByRole('region', { name: /ticket 254 detail/i })).toBeVisible()
  }, 60000)

  it('keeps the read-only boundary: a sync action, but no create control anywhere', async () => {
    const { view } = await renderTickets(fixture)
    expectNoCreateAction(view.container)
    expect(screen.getByRole('button', { name: 'Sync GitHub' })).toBeVisible()
    expect(document.body.textContent).toContain('read-only')
  }, 60000)

  it('shows the first-run Sync GitHub state when no build exists (ticket #15)', async () => {
    const startBuild = vi.fn()
    const startSync = vi.fn()
    const view = render(
      <TicketsScreen
        {...screenProps(fixture, {
          status: statusReport({ build: null }),
          startBuild,
          startSync,
        })}
      />,
    )
    expect(await screen.findByRole('heading', { name: 'No tickets synced' })).toBeVisible()
    const sync = within(view.container).getByRole('button', { name: 'Sync GitHub' })
    expect(sync).toBeEnabled()
    fireEvent.click(sync)
    expect(startSync).toHaveBeenCalledTimes(1)
    expect(startBuild).not.toHaveBeenCalled()
  }, 60000)

  it('shows the built-but-empty state with its Sync GitHub action', async () => {
    const empty = await bootConsole({ build: true })
    const startSync = vi.fn()
    try {
      const view = render(<TicketsScreen {...screenProps(empty, { startSync })} />)
      const state = await screen.findByRole('region', { name: /no tickets synced/i })
      expect(state.textContent).toContain('Sync GitHub')
      fireEvent.click(within(view.container).getByRole('button', { name: 'Sync GitHub' }))
      expect(startSync).toHaveBeenCalledTimes(1)
    } finally {
      empty.cleanup()
    }
  }, 60000)

  it('shows skeleton rows while the first read is in flight', async () => {
    const slow = await bootConsole({ latencyMs: 400, build: true, afterBuild: seedTickets })
    try {
      render(<TicketsScreen {...screenProps(slow)} />)
      expect(screen.getByRole('status', { name: /loading tickets/i })).toBeVisible()
      await screen.findByRole('grid', { name: 'Tickets ledger' })
    } finally {
      slow.cleanup()
    }
  }, 60000)

  it('shows the error state with retry when the read fails, then recovers', async () => {
    const startSync = vi.fn()
    fixture.setOffline(true)
    try {
      render(<TicketsScreen {...screenProps(fixture, { startSync })} />)
      const panel = await screen.findByRole('region', { name: /did not load/i })
      expect(panel.textContent).toContain('Retry loading')
      // The error state also carries the sync retry (ticket #15).
      fireEvent.click(screen.getByRole('button', { name: 'Retry sync' }))
      expect(startSync).toHaveBeenCalledTimes(1)
      fixture.setOffline(false)
      fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }))
      await screen.findByRole('grid', { name: 'Tickets ledger' })
    } finally {
      fixture.setOffline(false)
    }
  }, 60000)

  it('exposes typed client reads over the real handler (list and one ticket)', async () => {
    const api: ApiClient = fixture.api
    const ledger = await api.tickets()
    expect(ledger.tickets.map((row) => row.number)).toEqual([219, 236, 243, 252, 253, 254])
    expect(ledger.counts).toMatchObject({ all: 6, open: 1, closed: 5, linked: 1, notLinked: 5 })
    expect(ledger.sync?.lastSyncAt).toBe(LAST_SYNC)
    const detail = await api.ticket(254)
    expect(detail.ticket.number).toBe(254)
    expect(detail.ticket.linkedItems).toEqual(['F-001', 'F-012'])
    await expect(api.ticket(9999)).rejects.toMatchObject({ code: 'CONSOLE_TICKET_NOT_FOUND' })
  }, 60000)

  it('filters by kind and label beside the tabs, with counts on every choice', async () => {
    await renderTickets(fixture)

    // Kind facets from the recorded page: 3 issues, 3 pull requests.
    expect(screen.getByRole('combobox', { name: 'Kind' })).toBeVisible()
    fireEvent.change(screen.getByLabelText('Kind'), { target: { value: 'pr' } })
    await waitFor(() => {
      expect(screen.getAllByRole('row').map((row) => row.getAttribute('data-grid-row'))).toEqual([
        '243',
        '252',
        '253',
      ])
    })

    // Labels combine with the kind: no pull request carries needs-triage.
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'needs-triage' } })
    const empty = await screen.findByRole('region', { name: /no tickets match/i })
    expect(empty.textContent).toContain('pull request')
    expect(empty.textContent).toContain('needs-triage')
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(6))

    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'ready-for-agent' } })
    await waitFor(() => {
      expect(screen.getAllByRole('row').map((row) => row.getAttribute('data-grid-row'))).toEqual([
        '219',
      ])
    })
    // The tab counts still describe the whole store under the filters.
    expect(screen.getByRole('button', { name: 'All (6)' })).toBeVisible()
  }, 60000)

  it('peeks the hostile synced body as sanitised Markdown: script, handler and javascript link inert', async () => {
    const hostile = await bootConsole({ build: true, afterBuild: seedHostile })
    try {
      const { rowFor } = await renderTickets(hostile)
      fireEvent.click(rowFor(219))
      const detail = await screen.findByRole('region', { name: /ticket 219 detail/i })
      await waitFor(() => {
        expect(detail.textContent).toContain('sanitised Markdown')
      })
      expect(detail.textContent).toContain('Title kept as text')
      expect(detail.querySelector('script')).toBeNull()
      expect(detail.querySelector('img')).toBeNull()
      const hrefs = [...detail.querySelectorAll('a')].map((anchor) => anchor.getAttribute('href'))
      expect(hrefs.every((href) => href?.startsWith('https://') === true)).toBe(true)
      expect(detail.textContent).not.toContain('<!--')
    } finally {
      hostile.cleanup()
    }
  }, 60000)

  it('syncs from the Tickets screen through the server job over a stub gh, refreshing ledger and top bar', async () => {
    const syncFixture = await bootConsole({
      build: true,
      withGhStub: true,
      env: {
        ATLAS_GH_FIRST_PAGE: join(process.cwd(), 'src', 'tracker', 'fixtures', 'issues-page1.json'),
      },
    })
    try {
      renderConsole(syncFixture)
      expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeVisible()
      expect(screen.getByText('No sync yet')).toBeVisible()
      fireEvent.keyDown(window, { key: 'g' })
      fireEvent.keyDown(window, { key: 't' })
      const sync = await screen.findByRole('button', { name: 'Sync GitHub' })
      fireEvent.click(sync)

      // The stub gh page lands through the real job: the ledger fills...
      await screen.findByRole('grid', { name: 'Tickets ledger' })
      const ids = screen.getAllByRole('row').map((row) => row.getAttribute('data-grid-row'))
      expect(ids).toEqual(['219', '236', '243', '252', '253', '254'])
      // ...and the top bar stops saying No sync yet.
      expect(await screen.findByText(/Synced \d+[smhd] ago/)).toBeVisible()
      expect(screen.queryByText('No sync yet')).toBeNull()

      // The stub gh saw exactly the configured target repository, read-only.
      const calls = readFileSync(syncFixture.seam.callsFile, 'utf8')
        .trim()
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as { argv: string[] })
      const ghCalls = calls.filter((call) => call.argv[0] === 'api')
      expect(ghCalls).toHaveLength(1)
      expect(ghCalls[0]?.argv).toEqual([
        'api',
        '--include',
        'repos/kanitmann01/nexuus-bot/issues?state=all&per_page=100',
      ])
    } finally {
      // Windows can hold the just-closed sync database a moment longer under
      // load; one settle and retry keeps teardown from failing the test.
      try {
        syncFixture.cleanup()
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 500))
        syncFixture.cleanup()
      }
    }
  }, 60000)
})
