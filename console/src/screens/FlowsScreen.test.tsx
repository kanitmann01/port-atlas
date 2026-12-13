// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { join } from 'node:path'
import { cleanup, configure, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { GraphStore } from '../../../src/core/graph/store.ts'
import { saveFlow } from '../../../src/core/registry/flows.ts'
import { DB_FILE, type Workspace } from '../../../src/core/workspace/config.ts'
import { bootConsole, type ConsoleFixture, renderConsole } from '../test/harness.tsx'

// The console boots a real in-process server; under parallel load a fetch and
// its render can take longer than the one second Testing Library waits by default.
configure({ asyncUtilTimeout: 5000 })

afterEach(cleanup)

const SIGN_IN = 'agent-desk:Flow/sign-in'
const RESET = 'agent-desk:Flow/reset-password'

/**
 * Flow material written through the real store, in the shape the flow records
 * builder registers (ticket 100, D23): Flow nodes, FlowStep nodes ordered by
 * their index prop, step_of edges to the flow, and references edges to the
 * nodes a step names. Edges are seeded out of step order on purpose.
 */
function seedFlows(workspace: Workspace): void {
  const store = new GraphStore(join(workspace.cacheDir, DB_FILE))
  try {
    const build = store.currentBuild()
    if (build === null) throw new Error('the fixture has no current build')
    store.writeGraph(
      build.id,
      [
        {
          id: SIGN_IN,
          repo: 'agent-desk',
          kind: 'Flow',
          label: 'Sign in',
          props: { kind: 'documented', stepCount: 3 },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: RESET,
          repo: 'agent-desk',
          kind: 'Flow',
          label: 'Reset password',
          props: { kind: 'documented', stepCount: 1 },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'agent-desk:FlowStep/sign-in/10',
          repo: 'agent-desk',
          kind: 'FlowStep',
          label: 'Submit the sign-in form',
          props: {
            index: 10,
            flowId: SIGN_IN,
            caseVariants: [{ kind: 'screen', name: 'sign-in screen' }],
            unknown: ['Really unknown thing'],
          },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'agent-desk:FlowStep/sign-in/1',
          repo: 'agent-desk',
          kind: 'FlowStep',
          label: 'Open the sign-in screen',
          props: { index: 1, flowId: SIGN_IN, caseVariants: [], unknown: [] },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'agent-desk:FlowStep/sign-in/2',
          repo: 'agent-desk',
          kind: 'FlowStep',
          label: 'Type the account name',
          props: { index: 2, flowId: SIGN_IN, caseVariants: [], unknown: [] },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'agent-desk:FlowStep/reset-password/1',
          repo: 'agent-desk',
          kind: 'FlowStep',
          label: 'Open the reset screen',
          props: { index: 1, flowId: RESET, caseVariants: [], unknown: ['Carrier pigeon'] },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'agent-desk:Screen/SignIn',
          repo: 'agent-desk',
          kind: 'Screen',
          label: 'Sign-in screen',
          props: {},
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'agent-desk:File/src/signin.ts',
          repo: 'agent-desk',
          kind: 'File',
          label: 'signin.ts',
          file: 'src/signin.ts',
          props: {},
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'nexuus-bot:Symbol/login()',
          repo: 'nexuus-bot',
          kind: 'Symbol',
          label: 'login()',
          props: { tier2Kind: 'function' },
          provenance: 'parsed',
          extractor: 'fixture',
        },
      ],
      [
        // Seeded out of order: display order must come from props.index.
        {
          id: `agent-desk:FlowStep/sign-in/10|step_of|${SIGN_IN}`,
          source: 'agent-desk:FlowStep/sign-in/10',
          target: SIGN_IN,
          relation: 'step_of',
          props: { index: 10 },
          provenance: 'parsed',
        },
        {
          id: `agent-desk:FlowStep/sign-in/2|step_of|${SIGN_IN}`,
          source: 'agent-desk:FlowStep/sign-in/2',
          target: SIGN_IN,
          relation: 'step_of',
          props: { index: 2 },
          provenance: 'parsed',
        },
        {
          id: `agent-desk:FlowStep/sign-in/1|step_of|${SIGN_IN}`,
          source: 'agent-desk:FlowStep/sign-in/1',
          target: SIGN_IN,
          relation: 'step_of',
          props: { index: 1 },
          provenance: 'parsed',
        },
        {
          id: `agent-desk:FlowStep/reset-password/1|step_of|${RESET}`,
          source: 'agent-desk:FlowStep/reset-password/1',
          target: RESET,
          relation: 'step_of',
          props: { index: 1 },
          provenance: 'parsed',
        },
        {
          id: 'agent-desk:FlowStep/sign-in/1|references|agent-desk:Screen/SignIn',
          source: 'agent-desk:FlowStep/sign-in/1',
          target: 'agent-desk:Screen/SignIn',
          relation: 'references',
          props: {},
          provenance: 'parsed',
        },
        {
          id: 'agent-desk:FlowStep/sign-in/2|references|agent-desk:File/src/signin.ts',
          source: 'agent-desk:FlowStep/sign-in/2',
          target: 'agent-desk:File/src/signin.ts',
          relation: 'references',
          props: {},
          provenance: 'parsed',
        },
        {
          id: 'agent-desk:FlowStep/sign-in/10|references|nexuus-bot:Symbol/login()',
          source: 'agent-desk:FlowStep/sign-in/10',
          target: 'nexuus-bot:Symbol/login()',
          relation: 'references',
          props: {},
          provenance: 'parsed',
        },
        {
          id: 'agent-desk:File/src/signin.ts|triggers|nexuus-bot:Symbol/login()',
          source: 'agent-desk:File/src/signin.ts',
          target: 'nexuus-bot:Symbol/login()',
          relation: 'triggers',
          props: { tier: 'tier1' },
          provenance: 'parsed',
        },
      ],
    )
  } finally {
    store.close()
  }
}

/** Enough flows to pass the 500 per read cap, plus the sign-in flow. */
function seedManyFlows(workspace: Workspace): void {
  seedFlows(workspace)
  const store = new GraphStore(join(workspace.cacheDir, DB_FILE))
  try {
    const build = store.currentBuild()
    if (build === null) throw new Error('the fixture has no current build')
    store.writeGraph(
      build.id,
      Array.from({ length: 501 }, (_, index) => ({
        id: `nexuus-bot:Flow/bulk-${String(index).padStart(3, '0')}`,
        repo: 'nexuus-bot' as const,
        kind: 'Flow',
        label: `Bulk flow ${index}`,
        props: { kind: 'documented', stepCount: 0 },
        provenance: 'parsed' as const,
        extractor: 'fixture',
      })),
      [],
    )
  } finally {
    store.close()
  }
}

describe('the Flows explorer', () => {
  let fixture: ConsoleFixture
  let heightSpy: ReturnType<typeof vi.spyOn>
  let widthSpy: ReturnType<typeof vi.spyOn>

  beforeAll(async () => {
    heightSpy = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(400)
    widthSpy = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800)
    fixture = await bootConsole({ build: true, afterBuild: seedFlows })
  }, 60000)

  afterAll(() => {
    fixture.cleanup()
    heightSpy.mockRestore()
    widthSpy.mockRestore()
  })

  async function openFlows(): Promise<HTMLElement> {
    renderConsole(fixture)
    fireEvent.keyDown(window, { key: 'g' })
    fireEvent.keyDown(window, { key: 'f' })
    return screen.findByRole('listbox', { name: 'Flows' })
  }

  function optionsOf(list: HTMLElement): HTMLElement[] {
    return within(list).getAllByRole('option')
  }

  it('lists flows from the map Flow material and states the shown count', async () => {
    const list = await openFlows()
    await waitFor(() => expect(optionsOf(list)).toHaveLength(2))
    expect(optionsOf(list).map((row) => row.getAttribute('aria-label'))).toEqual(
      expect.arrayContaining(['Sign in, Flow, agent-desk', 'Reset password, Flow, agent-desk']),
    )
    // The count stands in the filter row and in the shell status line.
    expect((await screen.findAllByText('2 of 2 flows')).length).toBeGreaterThan(0)
    expect(screen.getByLabelText('Search flows')).toBeVisible()
  }, 20000)

  it('shows the selected flow steps in index order with tier traces in words and glyphs', async () => {
    await openFlows()
    fireEvent.click(screen.getByRole('option', { name: 'Sign in, Flow, agent-desk' }))
    const steps = screen.getByRole('region', { name: 'Steps of Sign in' })
    expect(await within(steps).findByText('Open the sign-in screen')).toBeVisible()
    expect(await within(steps).findByText('Type the account name')).toBeVisible()
    expect(await within(steps).findByText('Submit the sign-in form')).toBeVisible()
    const text = steps.textContent ?? ''
    expect(text.indexOf('Open the sign-in screen')).toBeLessThan(
      text.indexOf('Type the account name'),
    )
    expect(text.indexOf('Type the account name')).toBeLessThan(
      text.indexOf('Submit the sign-in form'),
    )
    // Tier words come from the referenced nodes' server tier fields: the File
    // is a Tier 1 endpoint, the Symbol is Tier 2 (and Tier 1), and the Screen
    // carries no tier, so it is shown as unknown rather than guessed.
    expect(within(steps).getAllByText(/Tier 1 component/).length).toBeGreaterThan(0)
    expect(within(steps).getByText(/Tier 2 function/)).toBeVisible()
    expect(within(steps).getByText(/Tier unknown/)).toBeVisible()
    expect(within(steps).getByText(/Really unknown thing/)).toBeVisible()
    // Every known tier trace carries a glyph beside its words; the unknown
    // tier is words only, never a guessed glyph.
    const traces = within(steps).getAllByText(/Tier (1 component|2 function)/)
    for (const trace of traces) {
      expect(trace.parentElement?.querySelector('svg')).not.toBeNull()
    }
    expect(within(steps).queryByText(/Tier 0|Tier 3/)).toBeNull()
  })

  it('shows unmatched step names honestly when a step references nothing', async () => {
    await openFlows()
    fireEvent.click(screen.getByRole('option', { name: 'Reset password, Flow, agent-desk' }))
    const steps = screen.getByRole('region', { name: 'Steps of Reset password' })
    expect(await within(steps).findByText('Open the reset screen')).toBeVisible()
    expect(within(steps).getByText(/Carrier pigeon/)).toBeVisible()
  })

  it('links a step onward into the Port Map node page', async () => {
    await openFlows()
    fireEvent.click(screen.getByRole('option', { name: 'Sign in, Flow, agent-desk' }))
    const steps = screen.getByRole('region', { name: 'Steps of Sign in' })
    await within(steps).findByText('Open the sign-in screen')
    const link = within(steps).getByRole('button', { name: /Sign-in screen/ })
    link.focus()
    expect(document.activeElement).toBe(link)
    fireEvent.click(link)
    expect(await screen.findByRole('button', { name: /Back to list/ })).toBeVisible()
    expect(screen.getByRole('main')).toHaveTextContent('Sign-in screen')
  })

  it('moves through the picker with j and k and peeks with Space', async () => {
    const list = await openFlows()
    await waitFor(() => expect(optionsOf(list)).toHaveLength(2))
    list.focus()
    fireEvent.keyDown(window, { key: 'j' })
    await waitFor(() => expect(list.getAttribute('aria-activedescendant')).not.toBeNull())
    const active = list.getAttribute('aria-activedescendant')
    expect(active).toMatch(/^flow-row-/)
    // The second row in id order is sign-in; selecting it shows its steps.
    expect(await screen.findByRole('region', { name: 'Steps of Sign in' })).toBeVisible()
    fireEvent.keyDown(window, { key: ' ' })
    const peek = await screen.findByRole('complementary', { name: 'Details' })
    expect(await within(peek).findByText('Sign in')).toBeVisible()
  })

  it('reserves no-results for a search that matches nothing, with a clear action', async () => {
    await openFlows()
    const search = await screen.findByLabelText('Search flows')
    fireEvent.change(search, { target: { value: 'zzz-no-such-flow' } })
    expect(await screen.findByRole('heading', { name: 'No flows match this search' })).toBeVisible()
    expect(screen.getByText(/Nothing matches search "zzz-no-such-flow"/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    await waitFor(() => expect(search).toHaveValue(''))
    expect(await screen.findByRole('listbox', { name: 'Flows' })).toBeVisible()
  })

  it('reads a searched subset as a subset, not the whole', async () => {
    await openFlows()
    const search = await screen.findByLabelText('Search flows')
    fireEvent.change(search, { target: { value: 'Sign in' } })
    expect(await screen.findByText('1 of 1 flows match "Sign in"')).toBeVisible()
    expect(await screen.findByRole('region', { name: 'Steps of Sign in' })).toBeVisible()
  })

  it('shows the picker error with its code and recovers on retry', async () => {
    await openFlows()
    await screen.findAllByText('2 of 2 flows')
    fixture.setOffline(true)
    try {
      fireEvent.change(screen.getByLabelText('Search flows'), { target: { value: 'Sign' } })
      expect(await screen.findByText('CONSOLE_OFFLINE')).toBeVisible()
      expect(screen.getByRole('heading', { name: 'The flows list did not load' })).toBeVisible()
      expect(screen.getByRole('button', { name: 'Retry loading' })).toBeVisible()
    } finally {
      fixture.setOffline(false)
    }
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }))
    await waitFor(() => expect(screen.queryByText('CONSOLE_OFFLINE')).toBeNull())
    expect(await screen.findByText('1 of 1 flows match "Sign"')).toBeVisible()
  }, 60000)

  it('shows the steps error when a step read fails, then recovers', async () => {
    await openFlows()
    await screen.findAllByText('2 of 2 flows')
    fixture.setOffline(true)
    try {
      fireEvent.click(screen.getByRole('option', { name: 'Sign in, Flow, agent-desk' }))
      expect(await screen.findByText('CONSOLE_OFFLINE')).toBeVisible()
      expect(screen.getByRole('heading', { name: 'The flow steps did not load' })).toBeVisible()
    } finally {
      fixture.setOffline(false)
    }
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }))
    const steps = screen.getByRole('region', { name: 'Steps of Sign in' })
    expect(await within(steps).findByText('Open the sign-in screen')).toBeVisible()
  }, 60000)

  it('states the 500 per read cap on a full page and reaches the rest by narrowing', async () => {
    const many = await bootConsole({ build: true, afterBuild: seedManyFlows })
    try {
      renderConsole(many)
      fireEvent.keyDown(window, { key: 'g' })
      fireEvent.keyDown(window, { key: 'f' })
      expect(await screen.findByText(/Showing 500 of 503 flows/)).toBeVisible()
      expect(screen.getByText(/at most 500/)).toBeVisible()
      expect(screen.getByText(/Narrow the search to reach the rest/)).toBeVisible()
      fireEvent.change(screen.getByLabelText('Search flows'), { target: { value: 'Sign in' } })
      expect(await screen.findByText('1 of 1 flows match "Sign in"')).toBeVisible()
      const steps = screen.getByRole('region', { name: 'Steps of Sign in' })
      expect(await within(steps).findByText('Open the sign-in screen')).toBeVisible()
    } finally {
      cleanup()
      many.cleanup()
    }
  }, 60000)

  it('shows a skeleton shaped like the picker while flows load', async () => {
    const slow = await bootConsole({ build: true, latencyMs: 200, afterBuild: seedFlows })
    try {
      renderConsole(slow)
      fireEvent.keyDown(window, { key: 'g' })
      fireEvent.keyDown(window, { key: 'f' })
      expect(await screen.findByText('Loading the flows list')).toBeVisible()
      await screen.findByRole('listbox', { name: 'Flows' })
    } finally {
      cleanup()
      slow.cleanup()
    }
  }, 60000)

  it('is first-run with no build, offering the one build action', async () => {
    const fresh = await bootConsole({ build: false })
    try {
      renderConsole(fresh)
      fireEvent.keyDown(window, { key: 'g' })
      fireEvent.keyDown(window, { key: 'f' })
      expect(await screen.findByRole('heading', { name: 'No flows recorded' })).toBeVisible()
      const main = screen.getByRole('main')
      const buttons = within(main).getAllByRole('button')
      expect(buttons).toHaveLength(1)
      expect(buttons[0]).toHaveAccessibleName('Build the graph')
    } finally {
      cleanup()
      fresh.cleanup()
    }
  }, 60000)

  it('names what the build registers when a build has no flows yet', async () => {
    const built = await bootConsole({ build: true })
    try {
      renderConsole(built)
      fireEvent.keyDown(window, { key: 'g' })
      fireEvent.keyDown(window, { key: 'f' })
      expect(await screen.findByRole('heading', { name: 'No flows recorded' })).toBeVisible()
      const main = screen.getByRole('main')
      expect(main).toHaveTextContent(
        'Flows show how a feature is used, step by step across both repositories.',
      )
      expect(main).toHaveTextContent(/FlowStep/)
      const buttons = within(main).getAllByRole('button')
      expect(buttons).toHaveLength(1)
      expect(buttons[0]).toHaveAccessibleName('Rebuild the graph')
    } finally {
      cleanup()
      built.cleanup()
    }
  }, 60000)

  it('tells parsed from confirmed flows apart with a chip and a provenance filter (ticket #18)', async () => {
    saveFlow(fixture.workspace.registryDir, {
      schemaVersion: 1,
      id: 'agent-desk:Flow/accepted-checkout',
      name: 'Accepted checkout',
      kind: 'ticket-spec',
      sourceDocument: { repository: 'agent-desk', path: 'docs/PRD.md', startLine: 1, endLine: 2 },
      provenance: 'confirmed',
      steps: [
        {
          index: 1,
          text: 'Open checkout',
          evidence: { repository: 'agent-desk', path: 'docs/PRD.md', startLine: 1, endLine: 2 },
          mentions: [],
        },
      ],
    })
    const list = await openFlows()
    await waitFor(() => expect(optionsOf(list)).toHaveLength(3))
    const accepted = screen.getByRole('option', { name: 'Accepted checkout, Flow, agent-desk' })
    expect(accepted).toHaveTextContent('Confirmed')
    expect(screen.getByRole('option', { name: 'Sign in, Flow, agent-desk' })).toHaveTextContent(
      'Parsed',
    )

    fireEvent.change(screen.getByLabelText('Provenance'), { target: { value: 'confirmed' } })
    await waitFor(() => expect(optionsOf(list)).toHaveLength(1))
    expect(optionsOf(list)[0]?.getAttribute('aria-label')).toBe(
      'Accepted checkout, Flow, agent-desk',
    )
    const steps = screen.getByRole('region', { name: 'Steps of Accepted checkout' })
    expect(await within(steps).findByText('Open checkout')).toBeVisible()
    expect(steps).toHaveTextContent('Confirmed')

    fireEvent.change(screen.getByLabelText('Provenance'), { target: { value: 'parsed' } })
    await waitFor(() => expect(optionsOf(list)).toHaveLength(2))
  }, 30000)

  it('preserves the stale banner over the explorer', async () => {
    const stale = await bootConsole({ build: true, stale: true, afterBuild: seedFlows })
    try {
      renderConsole(stale)
      fireEvent.keyDown(window, { key: 'g' })
      fireEvent.keyDown(window, { key: 'f' })
      expect(await screen.findByText('The graph is stale.')).toBeVisible()
      expect(await screen.findByRole('listbox', { name: 'Flows' })).toBeVisible()
      expect(screen.getByRole('button', { name: 'Rebuild graph' })).toBeVisible()
    } finally {
      cleanup()
      stale.cleanup()
    }
  }, 60000)
})
