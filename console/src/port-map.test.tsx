// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { join } from 'node:path'
import { cleanup, configure, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { GraphStore } from '../../src/core/graph/store.ts'
import { savePortItem } from '../../src/core/registry/items.ts'
import { DB_FILE, type Workspace } from '../../src/core/workspace/config.ts'
import { bootConsole, type ConsoleFixture, renderConsole } from './test/harness.tsx'

// The console boots a real in-process server; under parallel load a fetch and
// its render can take longer than the one second Testing Library waits by default.
configure({ asyncUtilTimeout: 5000 })

afterEach(cleanup)

/** Add one node of a kind no console code knows, and enough rows to window. */
function seedGraph(workspace: Workspace): void {
  const store = new GraphStore(join(workspace.cacheDir, DB_FILE))
  try {
    const build = store.currentBuild()
    if (build === null) throw new Error('the fixture has no current build')
    store.writeGraph(
      build.id,
      [
        {
          id: 'nexuus-bot:Zodiac/orion-1',
          repo: 'nexuus-bot',
          kind: 'Zodiac',
          label: 'Orion constellation',
          props: {},
          provenance: 'parsed',
          extractor: 'fixture',
        },
        ...Array.from({ length: 300 }, (_, index) => ({
          id: `nexuus-bot:Bulk/node-${String(index).padStart(3, '0')}`,
          repo: 'nexuus-bot' as const,
          kind: 'Bulk',
          label: `Bulk node ${index}`,
          props: {},
          provenance: 'parsed' as const,
          extractor: 'fixture',
        })),
      ],
      [],
    )
  } finally {
    store.close()
  }
}

/** Tier facts written through the real store: one per tier plus a page beyond 500. */
function seedTierGraph(workspace: Workspace): void {
  // One seeded item tracing to the Tier 0 capability below (ticket 120).
  savePortItem(workspace.registryDir, {
    schemaVersion: 1,
    id: 'F-001',
    title: 'Inbox capability',
    area: 'inbox',
    parity: 'none',
    sourceNodeIds: ['agent-desk:Capability/inbox'],
    links: [],
    tickets: [],
  })
  const store = new GraphStore(join(workspace.cacheDir, DB_FILE))
  try {
    const build = store.currentBuild()
    if (build === null) throw new Error('the fixture has no current build')
    store.writeGraph(
      build.id,
      [
        {
          id: 'agent-desk:Capability/inbox',
          repo: 'agent-desk',
          kind: 'Capability',
          label: 'Inbox',
          props: { tier: 'tier0', section: 'inbox', counterpart: 'unknown' },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'agent-desk:Symbol/fetchInbox()',
          repo: 'agent-desk',
          kind: 'Symbol',
          label: 'fetchInbox()',
          file: 'src/app.py',
          line: 1,
          props: { tier2Kind: 'function' },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'agent-desk:File/src/multi.ts',
          repo: 'agent-desk',
          kind: 'File',
          label: 'multi.ts',
          file: 'src/multi.ts',
          props: {},
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'agent-desk:Capability/unknown',
          repo: 'agent-desk',
          kind: 'Capability',
          label: 'Unknown section',
          props: { tier: 'tier0', section: 'unknown', unknown: true, counterpart: 'unknown' },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'nexuus-bot:Capability/inbox',
          repo: 'nexuus-bot',
          kind: 'Capability',
          label: 'Inbox',
          props: { tier: 'tier0', section: 'inbox', counterpart: 'agent-desk:Capability/inbox' },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'agent-desk:Screen/inbox',
          repo: 'agent-desk',
          kind: 'Screen',
          label: 'Inbox screen',
          props: { href: '/inbox', label: 'Inbox screen' },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'agent-desk:Screen/root',
          repo: 'agent-desk',
          kind: 'Screen',
          label: 'Dashboard',
          props: { href: '/', label: 'Dashboard' },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'agent-desk:Action/_inbox_fetch',
          repo: 'agent-desk',
          kind: 'Action',
          label: '_inbox_fetch',
          file: 'src/multi.ts',
          props: {},
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'agent-desk:Symbol/mystery',
          repo: 'agent-desk',
          kind: 'Symbol',
          label: 'mystery',
          file: 'src/multi.ts',
          props: { tier2Kind: 'unknown' },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'agent-desk:DataPoint/fetchInbox__userId',
          repo: 'agent-desk',
          kind: 'DataPoint',
          label: 'userId',
          file: 'src/multi.ts',
          props: {
            tier: 'tier3',
            name: 'userId',
            origin: 'unknown',
            counterpart: 'unknown',
            matchStatus: 'unmatched',
          },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        ...Array.from({ length: 30 }, (_, index) => ({
          id: `agent-desk:DataPoint/hub-${String(index).padStart(2, '0')}`,
          repo: 'agent-desk' as const,
          kind: 'DataPoint',
          label: `hub point ${index}`,
          file: 'src/multi.ts',
          props: {
            tier: 'tier3',
            name: `hub${index}`,
            origin: 'unknown',
            counterpart: 'unknown',
            matchStatus: 'unmatched',
          },
          provenance: 'parsed' as const,
          extractor: 'fixture',
        })),
        ...Array.from({ length: 30 }, (_, index) => ({
          id: `agent-desk:Symbol/bulkSymbol${index}()`,
          repo: 'agent-desk' as const,
          kind: 'Symbol',
          label: `bulkSymbol${index}()`,
          file: 'src/multi.ts',
          line: 10 + index,
          props: {},
          provenance: 'parsed' as const,
          extractor: 'fixture',
        })),
        ...Array.from({ length: 550 }, (_, index) => ({
          id: `nexuus-bot:DataPoint/bulk-${String(index).padStart(3, '0')}`,
          repo: 'nexuus-bot' as const,
          kind: 'DataPoint',
          label: `Bulk point ${index}`,
          props: { tier: 'tier3' },
          provenance: 'parsed' as const,
          extractor: 'fixture',
        })),
      ],
      [
        {
          id: 'agent-desk:File/src/multi.ts|triggers|agent-desk:Symbol/fetchInbox()',
          source: 'agent-desk:File/src/multi.ts',
          target: 'agent-desk:Symbol/fetchInbox()',
          relation: 'triggers',
          props: { tier: 'tier1' },
          provenance: 'parsed',
          evidence: ['agent-desk:src/multi.ts:1'],
        },
        {
          id: 'agent-desk:Capability/inbox|contains|agent-desk:Screen/inbox',
          source: 'agent-desk:Capability/inbox',
          target: 'agent-desk:Screen/inbox',
          relation: 'contains',
          props: { tier: 'tier0' },
          provenance: 'parsed',
          evidence: ['agent-desk:src/multi.ts:1'],
        },
        {
          id: 'agent-desk:Capability/unknown|contains|agent-desk:Screen/root',
          source: 'agent-desk:Capability/unknown',
          target: 'agent-desk:Screen/root',
          relation: 'contains',
          props: { tier: 'tier0' },
          provenance: 'parsed',
          evidence: ['agent-desk:src/multi.ts:1'],
        },
        {
          id: 'agent-desk:Screen/inbox|contains|agent-desk:File/src/multi.ts',
          source: 'agent-desk:Screen/inbox',
          target: 'agent-desk:File/src/multi.ts',
          relation: 'contains',
          props: {},
          provenance: 'parsed',
          evidence: ['agent-desk:src/multi.ts:1'],
        },
        {
          id: 'agent-desk:Screen/inbox|triggers|agent-desk:Action/_inbox_fetch',
          source: 'agent-desk:Screen/inbox',
          target: 'agent-desk:Action/_inbox_fetch',
          relation: 'triggers',
          props: {},
          provenance: 'parsed',
          evidence: ['agent-desk:src/multi.ts:1'],
        },
        {
          id: 'agent-desk:File/src/multi.ts|contains|agent-desk:Action/_inbox_fetch',
          source: 'agent-desk:File/src/multi.ts',
          target: 'agent-desk:Action/_inbox_fetch',
          relation: 'contains',
          props: {},
          provenance: 'parsed',
          evidence: ['agent-desk:src/multi.ts:1'],
        },
        {
          id: 'agent-desk:File/src/multi.ts|contains|agent-desk:Symbol/fetchInbox()',
          source: 'agent-desk:File/src/multi.ts',
          target: 'agent-desk:Symbol/fetchInbox()',
          relation: 'contains',
          props: {},
          provenance: 'parsed',
          evidence: ['agent-desk:src/multi.ts:1'],
        },
        {
          id: 'agent-desk:File/src/multi.ts|contains|agent-desk:Symbol/mystery',
          source: 'agent-desk:File/src/multi.ts',
          target: 'agent-desk:Symbol/mystery',
          relation: 'contains',
          props: {},
          provenance: 'parsed',
          evidence: ['agent-desk:src/multi.ts:1'],
        },
        {
          id: 'agent-desk:Symbol/fetchInbox()|contains|agent-desk:DataPoint/fetchInbox__userId',
          source: 'agent-desk:Symbol/fetchInbox()',
          target: 'agent-desk:DataPoint/fetchInbox__userId',
          relation: 'contains',
          props: { tier: 'tier3' },
          provenance: 'parsed',
          evidence: ['agent-desk:src/multi.ts:1'],
        },
        {
          id: 'agent-desk:Capability/inbox|ports_to|nexuus-bot:Capability/inbox',
          source: 'agent-desk:Capability/inbox',
          target: 'nexuus-bot:Capability/inbox',
          relation: 'ports_to',
          props: { tier: 'tier0' },
          provenance: 'parsed',
          evidence: ['agent-desk:src/multi.ts:1'],
        },
        ...Array.from({ length: 30 }, (_, index) => ({
          id: `agent-desk:Symbol/fetchInbox()|contains|agent-desk:DataPoint/hub-${String(index).padStart(2, '0')}`,
          source: 'agent-desk:Symbol/fetchInbox()',
          target: `agent-desk:DataPoint/hub-${String(index).padStart(2, '0')}`,
          relation: 'contains',
          props: { tier: 'tier3' },
          provenance: 'parsed' as const,
          evidence: ['agent-desk:src/multi.ts:1'],
        })),
        ...Array.from({ length: 30 }, (_, index) => ({
          id: `agent-desk:File/src/multi.ts|contains|agent-desk:Symbol/bulkSymbol${index}()`,
          source: 'agent-desk:File/src/multi.ts',
          target: `agent-desk:Symbol/bulkSymbol${index}()`,
          relation: 'contains',
          props: {},
          provenance: 'parsed' as const,
          evidence: ['agent-desk:src/multi.ts:1'],
        })),
      ],
    )
  } finally {
    store.close()
  }
}

describe('the Port map list', () => {
  let fixture: ConsoleFixture
  let heightSpy: ReturnType<typeof vi.spyOn>
  let widthSpy: ReturnType<typeof vi.spyOn>

  beforeAll(async () => {
    // jsdom has no layout; the virtual list windows against these sizes.
    heightSpy = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(400)
    widthSpy = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800)
    fixture = await bootConsole({ build: true, afterBuild: seedGraph })
  }, 60000)

  afterAll(() => {
    fixture.cleanup()
    heightSpy.mockRestore()
    widthSpy.mockRestore()
  })

  // The flat-list tests opt into All tiers: the entry now opens on capabilities.
  async function openMap(): Promise<HTMLElement> {
    renderConsole(fixture)
    fireEvent.keyDown(window, { key: 'g' })
    fireEvent.keyDown(window, { key: 'm' })
    await screen.findByLabelText('Tier')
    fireEvent.change(screen.getByLabelText('Tier'), { target: { value: '' } })
    const list = await screen.findByRole('listbox', { name: 'Port map nodes' })
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    return list
  }

  function rowsOf(list: HTMLElement): HTMLElement[] {
    return within(list).getAllByRole('option')
  }

  it('lists files and symbols from both repositories', async () => {
    const list = await openMap()
    const repository = (await screen.findByLabelText('Repository')) as HTMLSelectElement
    const repos = Array.from(repository.options).map((option) => option.value)
    expect(repos).toEqual(expect.arrayContaining(['agent-desk', 'nexuus-bot']))
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    expect(
      rowsOf(list).every((row) =>
        /, (agent-desk|nexuus-bot)(, Tier [0-9][^,]*(, Tier [0-9][^,]*)*)?$/.test(
          row.getAttribute('aria-label') ?? '',
        ),
      ),
    ).toBe(true)
  })

  it('filters by repository and kind on the server', async () => {
    const list = await openMap()
    await screen.findByLabelText('Repository')
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    fireEvent.change(screen.getByLabelText('Repository'), { target: { value: 'nexuus-bot' } })
    await waitFor(() => {
      expect(
        rowsOf(list).every((row) => row.getAttribute('aria-label')?.endsWith(', nexuus-bot')),
      ).toBe(true)
    })
    fireEvent.change(screen.getByLabelText('Kind'), { target: { value: 'File' } })
    await waitFor(() => {
      const rows = rowsOf(list)
      expect(rows.length).toBeGreaterThan(0)
      expect(rows.every((row) => row.getAttribute('aria-label')?.includes(', File,'))).toBe(true)
    })
    // The active filters are chips in the top bar, removable one by one.
    const filters = screen.getByRole('list', { name: 'Active filters' })
    expect(within(filters).getByText('Repository: nexuus-bot')).toBeVisible()
    fireEvent.click(
      within(filters).getByRole('button', { name: 'Remove filter Repository: nexuus-bot' }),
    )
    await waitFor(() => expect(within(filters).queryByText('Repository: nexuus-bot')).toBeNull())
  })

  it('searches on the server', async () => {
    const list = await openMap()
    const search = await screen.findByLabelText('Search nodes')
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    fireEvent.change(search, { target: { value: 'route.ts' } })
    await waitFor(() => {
      const rows = rowsOf(list)
      expect(rows.length).toBeGreaterThan(0)
      expect(rows.every((row) => row.getAttribute('aria-label')?.includes('route.ts'))).toBe(true)
    })
  })

  it('shows the same total in the filter row and the status line, which says more loads on scroll', async () => {
    const list = await openMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    expect(await screen.findByText('309 nodes')).toBeVisible()
    expect(await screen.findByText('200 of 309 loaded, more load on scroll')).toBeVisible()
  })

  it('marks the selected row with a shape, not only a background tint', async () => {
    const list = await openMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(1))
    // The caret cell is the first cell: tier glyphs elsewhere in the row are not the marker.
    expect(rowsOf(list)[0]?.firstElementChild?.querySelector('svg')).not.toBeNull()
    expect(rowsOf(list)[1]?.firstElementChild?.querySelector('svg')).toBeNull()
    fireEvent.keyDown(window, { key: 'j' })
    await waitFor(() =>
      expect(rowsOf(list)[1]?.firstElementChild?.querySelector('svg')).not.toBeNull(),
    )
    expect(rowsOf(list)[0]?.firstElementChild?.querySelector('svg')).toBeNull()
  })

  it('loads the next page on scroll: 200 of 309 becomes 309 of 309', async () => {
    const list = await openMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    expect(await screen.findByText('200 of 309 loaded, more load on scroll')).toBeVisible()
    fireEvent.scroll(list)
    expect(await screen.findByText('309 of 309 loaded')).toBeVisible()
  })

  it('virtualises: only the visible window is in the DOM', async () => {
    const list = await openMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(5))
    expect(rowsOf(list).length).toBeLessThan(60)
    expect(within(list).queryByRole('option', { name: /Bulk node 199/ })).toBeNull()
  })

  it('moves with j and k, peeks with Space, and closes the peek with Space or Escape', async () => {
    const list = await openMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(1))
    expect(list).toHaveAttribute('aria-activedescendant', 'port-map-row-0')

    fireEvent.keyDown(window, { key: 'j' })
    expect(list).toHaveAttribute('aria-activedescendant', 'port-map-row-1')
    fireEvent.keyDown(window, { key: 'k' })
    expect(list).toHaveAttribute('aria-activedescendant', 'port-map-row-0')

    fireEvent.keyDown(window, { key: ' ' })
    const peek = await screen.findByRole('complementary', { name: 'Details' })
    // The panel opens before its detail loads: wait for the loaded content.
    expect(await within(peek).findByText('agent-desk')).toBeVisible()
    expect(within(peek).getByText('src/app.py')).toBeVisible()
    expect(within(peek).getAllByText('File').length).toBeGreaterThan(0)
    expect(within(peek).getAllByText('contains').length).toBeGreaterThan(0)
    expect(within(peek).getByText('app.py symbol')).toBeVisible()
    expect(within(peek).getByText(/^[0-9a-f]{7}$/)).toBeVisible()

    fireEvent.keyDown(window, { key: ' ' })
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Details' })).toBeNull())

    fireEvent.keyDown(window, { key: ' ' })
    await screen.findByRole('complementary', { name: 'Details' })
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('complementary', { name: 'Details' })).toBeNull())
  })

  it('opens the node as a page on Enter and comes back to the list', async () => {
    const list = await openMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    fireEvent.keyDown(window, { key: 'Enter' })
    const back = await screen.findByRole('button', { name: /Back to list/ })
    expect(screen.getByRole('main')).toHaveTextContent('src/app.py')
    fireEvent.click(back)
    expect(await screen.findByRole('listbox', { name: 'Port map nodes' })).toBeVisible()
  })

  it('shows the real counts in the rail: the graph total and the empty registry', async () => {
    renderConsole(fixture)
    const rail = screen.getByRole('navigation', { name: 'Port Atlas' })
    expect(await within(rail).findByRole('button', { name: /^Port map, 309$/ })).toBeVisible()
    expect(within(rail).getByRole('button', { name: 'Items, 0' })).toBeVisible()
    // A destination the server has no number for stays empty, never a fake zero.
    expect(within(rail).getByRole('button', { name: 'Tickets' })).toBeVisible()
  })

  it('is not first-run once a build exists: Overview is the real dashboard', async () => {
    renderConsole(fixture)
    fireEvent.keyDown(window, { key: 'g' })
    fireEvent.keyDown(window, { key: 'o' })
    // Ticket 103: Overview counts from /api/counts only, so the built
    // fixture shows the real graph total (309, as the rail does) and an
    // empty needs-you panel, with no build action offered.
    const graphTile = await screen.findByRole('button', { name: /Graph nodes, count 309/ })
    expect(graphTile).toBeVisible()
    expect(screen.getByText(/Nothing needs you right now/)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Build the graph' })).toBeNull()
    fireEvent.click(graphTile)
    expect(await screen.findByRole('heading', { level: 1, name: 'Port map' })).toBeVisible()
  })

  it('says what each empty screen holds once built, with no disabled action and no schedule', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    const expected: Record<string, { text: string; buttons: number }> = {
      // No 'o': ticket 103 made Overview a real dashboard once built, so
      // it has no built-empty sentence to hold here.
      i: {
        // Ticket 147: the built-empty Items state also directs to the
        // Port Map (select a file) and to Review (mined proposals).
        text: 'building or rebuilding the graph does not create them',
        buttons: 3,
      },
      b: {
        text: 'building or rebuilding the graph does not create them',
        buttons: 1,
      },
      f: {
        text: 'Flows show how a feature is used, step by step across both repositories.',
        buttons: 1,
      },
      c: {
        text: 'Entries are added here and ticked by agents with recorded proof.',
        buttons: 1,
      },
      t: {
        // Ticket 102: Tickets is a real read-only ledger once built, so its
        // built empty state is the browser's never-synced state. Ticket #15
        // gives it the Sync GitHub action (D10 list now empty).
        text: 'through gh and fill it',
        buttons: 1,
      },
      r: {
        // Ticket #97: Review is real once built, so its built empty state is
        // the decision queue first-run (no proposals and no pending notes),
        // with its one re-read action, not the old placeholder sentence.
        text: 'Swarm proposals land here when a run writes them to the proposal cache',
        buttons: 1,
      },
    }
    for (const [chord, { text, buttons }] of Object.entries(expected)) {
      fireEvent.keyDown(window, { key: 'g' })
      fireEvent.keyDown(window, { key: chord })
      const main = screen.getByRole('main')
      await waitFor(() => expect(main, chord).toHaveTextContent(text))
      expect(within(main).queryAllByRole('button'), chord).toHaveLength(buttons)
      expect(main.textContent ?? '', chord).not.toMatch(/not built|arrives|coming soon|\bsoon\b/i)
    }
    // Six real destinations over the in-process server outlast the 5s default.
  }, 30000)

  it('Runs, once built, lists the build job history and starts nothing', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    fireEvent.keyDown(window, { key: 'g' })
    fireEvent.keyDown(window, { key: 'n' })
    const main = screen.getByRole('main')
    await screen.findByRole('grid', { name: 'Job history' })
    await waitFor(() => expect(main).toHaveTextContent('Showing 1 to 1 of 1 jobs'))
    expect(main).toHaveTextContent('Succeeded')
    const buttons = within(main).getAllByRole('button')
    expect(buttons.some((button) => button.textContent?.includes('graph'))).toBe(false)
  })

  it('shows an unknown kind in the filters and the peek without console changes', async () => {
    const list = await openMap()
    await screen.findByLabelText('Kind')
    const kindSelect = screen.getByLabelText('Kind') as HTMLSelectElement
    expect(Array.from(kindSelect.options).map((option) => option.value)).toContain('Zodiac')
    fireEvent.change(kindSelect, { target: { value: 'Zodiac' } })
    await waitFor(() =>
      expect(rowsOf(list).map((row) => row.getAttribute('aria-label'))).toEqual([
        'Orion constellation, Zodiac, nexuus-bot',
      ]),
    )
    fireEvent.keyDown(window, { key: ' ' })
    const peek = await screen.findByRole('complementary', { name: 'Details' })
    // The panel opens before its detail loads: wait for the loaded content.
    expect(await within(peek).findByText('Zodiac')).toBeVisible()
    expect(within(peek).getByText('Orion constellation')).toBeVisible()
  }, 20000)

  it('keeps keyboard focus on the list after moving', async () => {
    const list = await openMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    fireEvent.keyDown(window, { key: 'j' })
    expect(document.activeElement).toBe(list)
  })

  it('shows no results with a clear action that restores the list', async () => {
    const list = await openMap()
    const search = await screen.findByLabelText('Search nodes')
    fireEvent.change(search, { target: { value: 'zzz-no-such-node' } })
    expect(
      await screen.findByRole('heading', { name: 'No nodes match these filters' }),
    ).toBeVisible()
    expect(screen.getByText(/Nothing matches search "zzz-no-such-node"/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    expect(search).toHaveValue('')
  })

  it('shows a skeleton shaped like the list while the first page loads', async () => {
    const slow = await bootConsole({ build: true, latencyMs: 150 })
    try {
      renderConsole(slow)
      fireEvent.keyDown(window, { key: 'g' })
      fireEvent.keyDown(window, { key: 'm' })
      expect(await screen.findByText('Loading the Port map list')).toBeVisible()
      // The seam fixture has no capabilities, so opt into the flat list to see rows.
      fireEvent.change(await screen.findByLabelText('Tier'), { target: { value: '' } })
      await screen.findAllByRole('option')
    } finally {
      cleanup()
      slow.cleanup()
    }
  }, 60000)

  it('opens a deep-linked File node page directly and round-trips its copied link', async () => {
    const deep = await bootConsole({ build: true, afterBuild: seedTierGraph })
    try {
      const writeText = vi.fn(async (_text: string) => undefined)
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
      const fileId = 'agent-desk:File/src/multi.ts'
      renderConsole(deep, {}, `?view=map&focus=${encodeURIComponent(fileId)}`)

      const breadcrumb = await screen.findByRole('navigation', { name: 'Breadcrumb' })
      expect(await within(breadcrumb).findByText('multi.ts')).toBeVisible()
      expect(screen.getByRole('button', { name: /Back to list/ })).toBeVisible()
      // Wait for the hidden list under the node page to load, so a URL write
      // from its selected row would have happened by now.
      await waitFor(() => {
        const list = document.querySelector('[role="listbox"][aria-label="Port map nodes"]')
        expect(list?.querySelectorAll('[role="option"]').length ?? 0).toBeGreaterThan(0)
      })
      expect(new URLSearchParams(window.location.search).get('focus')).toBe(fileId)

      fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
      const dialog = screen.getByRole('dialog', { name: 'Go to a destination' })
      fireEvent.click(within(dialog).getByRole('option', { name: /Copy link to multi.ts/ }))
      expect(await within(dialog).findByText('Link to multi.ts copied.')).toBeVisible()
      const copied = String(writeText.mock.calls[0]?.[0] ?? '')
      const search = new URL(copied).search
      expect(new URLSearchParams(search).get('view')).toBe('map')
      expect(new URLSearchParams(search).get('focus')).toBe(fileId)

      cleanup()
      renderConsole(deep, {}, search)
      const reopened = await screen.findByRole('navigation', { name: 'Breadcrumb' })
      expect(await within(reopened).findByText('multi.ts')).toBeVisible()
      expect(screen.getByRole('button', { name: /Back to list/ })).toBeVisible()
      await waitFor(() => {
        const list = document.querySelector('[role="listbox"][aria-label="Port map nodes"]')
        expect(list?.querySelectorAll('[role="option"]').length ?? 0).toBeGreaterThan(0)
      })
    } finally {
      cleanup()
      deep.cleanup()
    }
  }, 60000)

  it('falls back with an inline note for a stale focused node id, never an error page', async () => {
    const stale = await bootConsole({ build: true, afterBuild: seedTierGraph })
    try {
      renderConsole(stale, {}, '?view=map&focus=agent-desk%3AFile%2Fmissing.ts')
      expect(
        await screen.findByText(/linked node agent-desk:File\/missing\.ts is not in this graph/i),
      ).toBeVisible()
      expect(await screen.findByRole('listbox', { name: 'Port map nodes' })).toBeVisible()
      expect(screen.queryByText('The node did not load')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Retry loading' })).toBeNull()
      expect(screen.queryByRole('button', { name: /Back to list/ })).toBeNull()
    } finally {
      cleanup()
      stale.cleanup()
    }
  }, 60000)

  it('explains the screenless landing in plain words when the source has no capabilities (ticket 169)', async () => {
    const own = await bootConsole({ build: true })
    try {
      renderConsole(own)
      fireEvent.keyDown(window, { key: 'g' })
      fireEvent.keyDown(window, { key: 'm' })
      // The seam fixture graph has no screens, hence no capabilities: the
      // entry names that as expected and points at All files.
      expect(await screen.findByText(/has none by design/)).toBeVisible()
      expect(screen.getByText(/Select files from All files instead/)).toBeVisible()
      expect(
        screen.queryByText('No capabilities are recorded in the source repository.'),
      ).toBeNull()
    } finally {
      cleanup()
      own.cleanup()
    }
  }, 60000)

  it('shows the error panel with its code and Retry loading while the toolbar stays usable', async () => {
    const flaky = await bootConsole({ build: true })
    try {
      renderConsole(flaky)
      fireEvent.keyDown(window, { key: 'g' })
      fireEvent.keyDown(window, { key: 'm' })
      fireEvent.change(await screen.findByLabelText('Tier'), { target: { value: '' } })
      await screen.findByRole('listbox', { name: 'Port map nodes' })
      flaky.setOffline(true)
      const search = screen.getByLabelText('Search nodes')
      fireEvent.change(search, { target: { value: 'app' } })
      expect(await screen.findByText('CONSOLE_OFFLINE')).toBeVisible()
      expect(screen.getByRole('button', { name: 'Retry loading' })).toBeVisible()

      fireEvent.change(search, { target: { value: 'app.py' } })
      expect(search).toHaveValue('app.py')
      // The new request clears the panel while it runs, then fails again.
      await screen.findByText('CONSOLE_OFFLINE')

      flaky.setOffline(false)
      fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }))
      await waitFor(() => expect(screen.queryByText('CONSOLE_OFFLINE')).toBeNull())
      expect(screen.getAllByRole('option').length).toBeGreaterThan(0)
    } finally {
      cleanup()
      flaky.cleanup()
    }
  }, 60000)
})

describe('the Port map tiers', () => {
  let fixture: ConsoleFixture
  let heightSpy: ReturnType<typeof vi.spyOn>
  let widthSpy: ReturnType<typeof vi.spyOn>

  beforeAll(async () => {
    heightSpy = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(400)
    widthSpy = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800)
    fixture = await bootConsole({ build: true, afterBuild: seedTierGraph })
  }, 60000)

  afterAll(() => {
    fixture.cleanup()
    heightSpy.mockRestore()
    widthSpy.mockRestore()
  })

  async function openMap(): Promise<HTMLElement> {
    renderConsole(fixture)
    fireEvent.keyDown(window, { key: 'g' })
    fireEvent.keyDown(window, { key: 'm' })
    return screen.findByRole('listbox', { name: 'Port map nodes' })
  }

  /** The capability entry, opted into the flat All tiers list. */
  async function openFlatMap(): Promise<HTMLElement> {
    await openMap()
    fireEvent.change(screen.getByLabelText('Tier'), { target: { value: '' } })
    const list = await screen.findByRole('listbox', { name: 'Port map nodes' })
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    return list
  }

  function rowsOf(list: HTMLElement): HTMLElement[] {
    return within(list).getAllByRole('option')
  }

  /** The Inside-this-node section, where child rows duplicate connection chips by design. */
  async function insideSection(): Promise<HTMLElement> {
    const heading = await screen.findByRole('heading', { name: 'Inside this node' })
    const section = heading.closest('section')
    if (section === null) throw new Error('the inside-this-node section is missing')
    return section
  }

  it('shows the tier facet in words with counts and groups the list by tier', async () => {
    const list = await openFlatMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    const tierSelect = screen.getByLabelText('Tier') as HTMLSelectElement
    const options = Array.from(tierSelect.options)
    // Capabilities is the default first option, All tiers second (ticket 122).
    expect(options[0]?.value).toBe('capabilities')
    expect(options[0]?.textContent).toBe('Capabilities')
    expect(options[1]?.value).toBe('')
    expect(options[1]?.textContent).toBe('All tiers')
    expect(options.map((option) => option.value)).toEqual(
      expect.arrayContaining(['tier0', 'tier1', 'tier2', 'tier2:function', 'tier3']),
    )
    const tier1Option = options.find((option) => option.value === 'tier1')
    expect(tier1Option?.textContent).toBe('Tier 1 component (2)')

    // Groups come from the tiers the list rows carry, in tier order: the Tier 1
    // header is named in words and carries the tier glyph, and the Tier 2
    // group follows it.
    const tier1Header = within(list).getAllByText('Tier 1 component')[0]
    expect(tier1Header?.parentElement?.querySelector('svg')).not.toBeNull()
    const text = list.textContent ?? ''
    expect(text.indexOf('Tier 0 capability')).toBeLessThan(text.indexOf('Tier 1 component'))
    expect(text.indexOf('Tier 1 component')).toBeLessThan(text.indexOf('Tier 2'))
    expect(rowsOf(list)[0]?.getAttribute('aria-label')).toContain('Tier 0 capability')
  })

  it('filters by Tier 1 through the list route and removes the tier chip', async () => {
    const list = await openFlatMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    fireEvent.change(screen.getByLabelText('Tier'), { target: { value: 'tier1' } })
    await waitFor(() => expect(rowsOf(list)).toHaveLength(2))
    expect(rowsOf(list).every((row) => row.getAttribute('aria-label')?.includes('Tier 1'))).toBe(
      true,
    )
    expect(await screen.findByText('2 of 2 in Tier 1 component loaded')).toBeVisible()

    const filters = screen.getByRole('list', { name: 'Active filters' })
    expect(within(filters).getByText('Tier: Tier 1 component')).toBeVisible()
    fireEvent.click(
      within(filters).getByRole('button', { name: 'Remove filter Tier: Tier 1 component' }),
    )
    // Removing the tier chip returns to the capability entry (ticket 122).
    await waitFor(() => {
      expect((screen.getByLabelText('Tier') as HTMLSelectElement).value).toBe('capabilities')
      expect(rowsOf(list)).toHaveLength(2)
    })
  })

  it('names the linked port item in the node detail and opens its proof detail', async () => {
    const list = await openMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    fireEvent.change(screen.getByLabelText('Search nodes'), {
      target: { value: 'Capability/inbox' },
    })
    await waitFor(() => expect(rowsOf(list)).toHaveLength(1))
    fireEvent.keyDown(window, { key: ' ' })
    const peek = await screen.findByRole('complementary', { name: 'Details' })
    expect(await within(peek).findByText('Port item F-001')).toBeVisible()
    fireEvent.click(within(peek).getByRole('button', { name: 'Open proof detail for F-001' }))
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Proof record for F-001' })).toBeVisible(),
    )
  }, 60000)

  it('filters Tier 2 by its tier2Kind subclass', async () => {
    const list = await openFlatMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    fireEvent.change(screen.getByLabelText('Tier'), { target: { value: 'tier2:function' } })
    await waitFor(() => expect(rowsOf(list)).toHaveLength(1))
    expect(rowsOf(list)[0]?.getAttribute('aria-label')).toContain('fetchInbox()')
    expect(rowsOf(list)[0]?.getAttribute('aria-label')).toContain('Tier 2 function')
  })

  it('adds its own filtered empty state for the tier filter, with a clear action', async () => {
    const list = await openFlatMap()
    await screen.findByLabelText('Tier')
    fireEvent.change(screen.getByLabelText('Tier'), { target: { value: 'tier0' } })
    fireEvent.change(screen.getByLabelText('Search nodes'), { target: { value: 'zzz-no-node' } })
    expect(
      await screen.findByRole('heading', { name: 'No nodes match these filters' }),
    ).toBeVisible()
    expect(screen.getByText(/tier Tier 0 capability/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    expect((screen.getByLabelText('Tier') as HTMLSelectElement).value).toBe('capabilities')
  })

  it('reaches the tier filter by keyboard and keeps list keys working', async () => {
    const list = await openFlatMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    const tierSelect = screen.getByLabelText('Tier')
    tierSelect.focus()
    expect(document.activeElement).toBe(tierSelect)
    list.focus()
    fireEvent.keyDown(window, { key: 'j' })
    expect(list).toHaveAttribute('aria-activedescendant', 'port-map-row-1')
  })

  it('states the shown count against the tier filter past a full 500 page', async () => {
    const list = await openFlatMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    fireEvent.change(screen.getByLabelText('Tier'), { target: { value: 'tier3' } })
    // 550 bulk points plus the seeded userId and 30 hub points.
    expect(await screen.findByText(/200 of 581 in Tier 3 data points loaded/)).toBeVisible()
    fireEvent.scroll(list)
    expect(await screen.findByText(/400 of 581 in Tier 3 data points loaded/)).toBeVisible()
    fireEvent.scroll(list)
    expect(await screen.findByText('581 of 581 in Tier 3 data points loaded')).toBeVisible()
  }, 30000)

  it('shows the error panel when the tier filter request fails, then recovers', async () => {
    const list = await openFlatMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    fixture.setOffline(true)
    try {
      fireEvent.change(screen.getByLabelText('Tier'), { target: { value: 'tier1' } })
      expect(await screen.findByText('CONSOLE_OFFLINE')).toBeVisible()
      expect(screen.getByRole('button', { name: 'Retry loading' })).toBeVisible()
    } finally {
      fixture.setOffline(false)
    }
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }))
    await waitFor(() => expect(screen.queryByText('CONSOLE_OFFLINE')).toBeNull())
    await waitFor(() => expect(rowsOf(list)).toHaveLength(2))
  }, 60000)

  it('preserves the stale banner over the tiered list', async () => {
    const stale = await bootConsole({ build: true, stale: true, afterBuild: seedTierGraph })
    try {
      renderConsole(stale)
      fireEvent.keyDown(window, { key: 'g' })
      fireEvent.keyDown(window, { key: 'm' })
      expect(await screen.findByText('The graph is stale.')).toBeVisible()
      await screen.findByLabelText('Tier')
    } finally {
      cleanup()
      stale.cleanup()
    }
  }, 60000)

  it('preserves first-run with no build', async () => {
    const fresh = await bootConsole({ build: false })
    try {
      renderConsole(fresh)
      fireEvent.keyDown(window, { key: 'g' })
      fireEvent.keyDown(window, { key: 'm' })
      expect(await screen.findByRole('button', { name: 'Build the graph' })).toBeVisible()
    } finally {
      cleanup()
      fresh.cleanup()
    }
  }, 60000)

  it('opens on source capabilities with counts, counterpart chip and item state', async () => {
    const list = await openMap()
    await waitFor(() => expect(rowsOf(list)).toHaveLength(2))
    const tierSelect = screen.getByLabelText('Tier') as HTMLSelectElement
    expect(tierSelect.value).toBe('capabilities')
    expect(screen.getByText('2 capabilities')).toBeVisible()
    expect(screen.getByText(/nodes in the graph/)).toBeVisible()
    expect(screen.getByText(/A node can sit in more than one tier/)).toBeVisible()

    // Capitalised label, exact counts, ports-to chip, seeded status and Open item.
    expect(within(list).getByRole('button', { name: 'Inbox' })).toBeVisible()
    expect(within(list).getByText('1 screen, 1 action, 1 file')).toBeVisible()
    expect(within(list).getByText('Ports to Inbox')).toBeVisible()
    expect(within(list).getByText('Unassessed')).toBeVisible()
    expect(within(list).getByRole('button', { name: 'Open item F-001' })).toBeVisible()

    // Unknown section pinned last, glossed, with no dead primary action.
    const labels = rowsOf(list).map((row) => row.getAttribute('aria-label'))
    expect(labels[0]).toContain('Inbox')
    expect(labels[1]).toContain('Unknown section')
    expect(
      within(list).getByText(/Unknown section: screens whose address has no section name/),
    ).toBeVisible()
    expect(within(list).getByText(/How selection works: open a capability/)).toBeVisible()
    expect(within(list).getByText('No counterpart recorded')).toBeVisible()
    expect(within(list).getByText('No port item yet')).toBeVisible()
    expect(within(list).getAllByRole('button', { name: /^Open item/ })).toHaveLength(1)
  }, 60000)

  it('opens a seeded capability item from its row', async () => {
    const list = await openMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    fireEvent.click(within(list).getByRole('button', { name: 'Open item F-001' }))
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Proof record for F-001' })).toBeVisible(),
    )
  }, 60000)

  it('drills down one hop per page with breadcrumb, Back and crumb returns', async () => {
    const list = await openMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    fireEvent.click(within(list).getByRole('button', { name: 'Inbox' }))

    // Level 1: the capability page lists its screens, one hop in.
    const breadcrumb = await screen.findByRole('navigation', { name: 'Breadcrumb' })
    expect(within(breadcrumb).getByText('Port map')).toBeVisible()
    expect(breadcrumb.querySelector('[aria-current="page"]')?.textContent).toBe('Inbox')
    expect(await screen.findByRole('button', { name: /Back to list/ })).toBeVisible()
    expect(await screen.findByRole('heading', { name: /Screens \(1\)/ })).toBeVisible()
    expect(await within(await insideSection()).findByText('1 action, 1 file')).toBeVisible()
    fireEvent.click(
      await within(await insideSection()).findByRole('button', { name: 'Inbox screen' }),
    )

    // Level 2: the screen page lists triggered actions and module files.
    await waitFor(() =>
      expect(
        screen
          .getByRole('navigation', { name: 'Breadcrumb' })
          .querySelector('[aria-current="page"]')?.textContent,
      ).toBe('Inbox screen'),
    )
    expect(screen.getByRole('button', { name: 'Back' })).toBeVisible()
    expect(await screen.findByRole('heading', { name: /Actions triggered \(1\)/ })).toBeVisible()
    expect(await screen.findByRole('heading', { name: /Files \(1\)/ })).toBeVisible()
    expect(screen.getByText('src/multi.ts')).toBeVisible()

    // Level 3: the action page is honest about the missing action-to-function edge.
    fireEvent.click(
      await within(await insideSection()).findByRole('button', { name: '_inbox_fetch' }),
    )
    expect(
      await screen.findByRole('heading', { name: /Files this action was read from \(1\)/ }),
    ).toBeVisible()
    expect(screen.getByText(/no direct link from an action to a function/)).toBeVisible()
    expect(screen.getByText('1 function in this file')).toBeVisible()

    // Back goes one level up; a crumb returns to its level; Back at level 1 leaves.
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(await screen.findByRole('heading', { name: /Actions triggered \(1\)/ })).toBeVisible()
    fireEvent.click(
      within(screen.getByRole('navigation', { name: 'Breadcrumb' })).getByRole('button', {
        name: 'Inbox',
      }),
    )
    expect(
      await within(await insideSection()).findByRole('button', { name: 'Inbox screen' }),
    ).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /Back to list/ }))
    expect(await screen.findByRole('listbox', { name: 'Port map nodes' })).toBeVisible()
  }, 60000)

  it('lists file contents functions first and unclassified last, with the Part-of line', async () => {
    const list = await openMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    fireEvent.click(within(list).getByRole('button', { name: 'Inbox' }))
    fireEvent.click(
      await within(await insideSection()).findByRole('button', { name: 'Inbox screen' }),
    )
    fireEvent.click(await within(await insideSection()).findByRole('button', { name: 'multi.ts' }))

    expect(await screen.findByText(/Part of Inbox \/ Port item Unassessed/)).toBeVisible()
    expect(screen.queryByRole('button', { name: /^Open item/ })).toBeNull()
    expect(await screen.findByRole('heading', { name: 'Functions' })).toBeVisible()
    expect(screen.getByRole('heading', { name: 'Unclassified' })).toBeVisible()
    const text = screen.getByRole('main').textContent ?? ''
    expect(text.indexOf('fetchInbox()')).toBeLessThan(text.indexOf('mystery'))
    expect(screen.getByText(/Line 1 . 0 calls . 0 called by . 31 data points/)).toBeVisible()

    // The connections of the file cap their chips at 25 with a Show all pager.
    const connectionsHeading = screen.getByRole('heading', { name: /^Connections/ })
    const connections = connectionsHeading.closest('section')
    if (connections === null) throw new Error('the connections section is missing')
    expect(within(connections).getAllByRole('button', { name: /bulkSymbol/ })).toHaveLength(25)
    expect(within(connections).getByRole('button', { name: 'Show all 30' })).toBeVisible()
    expect(within(connections).getByText(/drawn map is not built yet/)).toBeVisible()

    // Opening the function lists its data points with origin and match state.
    fireEvent.click(
      await within(await insideSection()).findByRole('button', { name: 'fetchInbox()' }),
    )
    expect(await screen.findByRole('heading', { name: /Contents \(31\)/ })).toBeVisible()
    expect(screen.getByText(/userId · origin unknown · unmatched/)).toBeVisible()
    const symbolConnections = screen
      .getByRole('heading', { name: /^Connections/ })
      .closest('section')
    if (symbolConnections === null) throw new Error('the connections section is missing')
    expect(within(symbolConnections).getByText(/Contains data points/)).toBeVisible()
    expect(within(symbolConnections).getByText(/count-only here/)).toBeVisible()
    expect(within(symbolConnections).queryByRole('button', { name: 'userId' })).toBeNull()
    fireEvent.click(within(symbolConnections).getByRole('button', { name: 'Show all 31' }))
    expect(await screen.findByRole('button', { name: 'userId' })).toBeVisible()
  }, 60000)

  it('says so in a sentence when a level holds nothing, and filters the level by search', async () => {
    const list = await openMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    fireEvent.click(within(list).getByRole('button', { name: 'Inbox' }))
    fireEvent.click(
      await within(await insideSection()).findByRole('button', { name: 'Inbox screen' }),
    )
    fireEvent.click(await within(await insideSection()).findByRole('button', { name: 'multi.ts' }))
    fireEvent.click(await within(await insideSection()).findByRole('button', { name: 'mystery' }))
    expect(await screen.findByText('No data points are recorded in this function.')).toBeVisible()

    fireEvent.change(screen.getByLabelText('Search this level'), {
      target: { value: 'zzz-nope' },
    })
    expect(await screen.findByText('Nothing matches "zzz-nope" at this level.')).toBeVisible()
  }, 60000)

  it('shows the noisy-tier notice with a way back to capabilities', async () => {
    await openFlatMap()
    fireEvent.change(screen.getByLabelText('Tier'), { target: { value: 'tier3' } })
    const note = await screen.findByRole('note')
    expect(note).toHaveTextContent(/leaves of the graph/)
    fireEvent.click(within(note).getByRole('button', { name: 'Start from capabilities' }))
    await waitFor(() =>
      expect((screen.getByLabelText('Tier') as HTMLSelectElement).value).toBe('capabilities'),
    )
    expect(await screen.findByRole('button', { name: 'Inbox' })).toBeVisible()
  }, 60000)

  it('searches the whole graph only when asked, capped and without data points', async () => {
    const list = await openMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    fireEvent.click(screen.getByLabelText('Search the whole graph'))
    fireEvent.change(screen.getByLabelText('Search nodes'), { target: { value: 'fetchInbox' } })
    expect(await screen.findByRole('heading', { name: 'Symbol (1)' })).toBeVisible()

    fireEvent.change(screen.getByLabelText('Search nodes'), { target: { value: 'userId' } })
    expect(await screen.findByText(/data points excluded/)).toBeVisible()
  }, 60000)

  it('opens the All files root by folder when drill-down cannot reach a file', async () => {
    const list = await openMap()
    await waitFor(() => expect(rowsOf(list).length).toBeGreaterThan(0))
    fireEvent.click(screen.getByRole('button', { name: 'All files' }))
    const folders = await screen.findByRole('list', { name: 'Folders' })
    fireEvent.click(within(folders).getByRole('button', { name: /^src/ }))
    expect(await screen.findByRole('button', { name: 'All folders' })).toBeVisible()
    expect(await screen.findByRole('button', { name: /multi\.ts/ })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'All folders' }))
    expect(await screen.findByRole('list', { name: 'Folders' })).toBeVisible()
  }, 60000)
})
