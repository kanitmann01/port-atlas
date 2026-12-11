// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { join } from 'node:path'
import { cleanup, configure, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { GraphStore } from '../../src/core/graph/store.ts'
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

  async function openMap(): Promise<HTMLElement> {
    renderConsole(fixture)
    fireEvent.keyDown(window, { key: 'g' })
    fireEvent.keyDown(window, { key: 'm' })
    return screen.findByRole('listbox', { name: 'Port map nodes' })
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
        /, (agent-desk|nexuus-bot)$/.test(row.getAttribute('aria-label') ?? ''),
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
    expect(rowsOf(list)[0]?.querySelector('svg')).not.toBeNull()
    expect(rowsOf(list)[1]?.querySelector('svg')).toBeNull()
    fireEvent.keyDown(window, { key: 'j' })
    await waitFor(() => expect(rowsOf(list)[1]?.querySelector('svg')).not.toBeNull())
    expect(rowsOf(list)[0]?.querySelector('svg')).toBeNull()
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
    expect(within(peek).getByText('contains')).toBeVisible()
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

  it('is not first-run once a build exists: Overview describes the build', async () => {
    renderConsole(fixture)
    fireEvent.keyDown(window, { key: 'g' })
    fireEvent.keyDown(window, { key: 'o' })
    expect(await screen.findByRole('heading', { name: 'The graph is built' })).toBeVisible()
    expect(screen.getByText(/The graph is built from agent-desk at/)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Build the graph' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open the Port map' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Port map' })).toBeVisible()
  })

  it('says what each empty screen holds once built, with no disabled action and no schedule', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    const expected: Record<string, { text: string; buttons: number }> = {
      o: { text: 'The overview shows how far the port has come and what needs you.', buttons: 1 },
      i: { text: 'The item registry is empty.', buttons: 0 },
      b: {
        text: "Cards group the port's items by status, so you can see what is moving and what is stuck.",
        buttons: 0,
      },
      f: {
        text: 'Flows show how a feature is used, step by step across both repositories.',
        buttons: 1,
      },
      c: {
        text: 'The checklist holds the requirements the port must meet, each ticked with evidence. Entries come from the port spec, ticked by agents with evidence.',
        buttons: 0,
      },
      t: {
        text: "Tickets trace the port's work to the GitHub issues and pull requests that ask for it.",
        buttons: 0,
      },
      r: {
        text: 'Proposed mappings pair each source node with the target node it may correspond to, for you to review.',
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
  })

  it('Runs, once built, offers the one real action: rebuilding the graph', async () => {
    renderConsole(fixture)
    await screen.findByRole('heading', { level: 1, name: 'Overview' })
    fireEvent.keyDown(window, { key: 'g' })
    fireEvent.keyDown(window, { key: 'n' })
    const main = screen.getByRole('main')
    await waitFor(() => expect(main).toHaveTextContent('Runs list each job the console starts'))
    const buttons = within(main).getAllByRole('button')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toHaveAccessibleName('Rebuild the graph')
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
      await screen.findAllByRole('option')
    } finally {
      cleanup()
      slow.cleanup()
    }
  }, 60000)

  it('shows the error panel with its code and Retry loading while the toolbar stays usable', async () => {
    const flaky = await bootConsole({ build: true })
    try {
      renderConsole(flaky)
      fireEvent.keyDown(window, { key: 'g' })
      fireEvent.keyDown(window, { key: 'm' })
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
