// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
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
import { assignQueuedItem, enqueueItem } from '../../../src/core/queue/store.ts'
import { savePortItem } from '../../../src/core/registry/items.ts'
import type { Workspace } from '../../../src/core/workspace/config.ts'
import type { PortItem, ProofRecord } from '../../../src/shared/contracts.ts'
import type { StatusReport } from '../api/types.ts'
import type { ScreenProps } from '../shell/screen-props.ts'
import { bootConsole, type ConsoleFixture, installDomStubs } from '../test/harness.tsx'
import { BoardBrowser } from './BoardBrowser.tsx'
import { BoardScreen } from './BoardScreen.tsx'

// The console boots a real in-process server; under parallel load a fetch and
// its render can take longer than the one second Testing Library waits by default.
configure({ asyncUtilTimeout: 5000 })

const ISO = '2026-12-13T00:00:00.000Z'

afterEach(cleanup)

function criteria() {
  return {
    revision: 1,
    entries: [
      {
        id: 'zoom-follows-pointer',
        tier: 'tier2' as const,
        currentBehaviour: 'Zoom centres on the canvas centre',
        expectedBehaviour: 'Zoom centres on the pointer',
        evidence: ['agent-desk:File/zoom.py'],
      },
    ],
    advisorNotes: [],
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

function proof(overrides: Partial<ProofRecord> = {}): ProofRecord {
  return {
    behaviourChecks: [
      { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-260 test output' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [
      {
        tier: 'tier2',
        sourceBehaviour: 'old wording',
        targetDifference: 'new wording',
        reason: 'localise',
      },
    ],
    leanness: { singleUseHelpers: ['zoom-helper'], productionLoc: 10, testLoc: 5 },
    ...overrides,
  }
}

function boardItem(fields: Partial<PortItem> & { id: string }): PortItem {
  return {
    schemaVersion: 1,
    title: `Item ${fields.id}`,
    area: 'Ask',
    parity: 'partial',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [{ number: 260, kind: 'pr' }],
    criteria: criteria(),
    ...fields,
  }
}

/** Seed registry items and queue state in the fixture workspace, through the core stores. */
function seedBoard(workspace: Workspace): void {
  const registryDir = workspace.registryDir
  savePortItem(registryDir, boardItem({ id: 'F-001', proof: proof() }))
  savePortItem(registryDir, boardItem({ id: 'F-002', area: 'Zoom' }))
  savePortItem(
    registryDir,
    boardItem({
      id: 'F-003',
      proof: proof({
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 1 },
        ownerConfirmation: { by: 'Dana', at: ISO },
      }),
    }),
  )
  for (const id of ['F-001', 'F-003']) {
    enqueueItem({ registryDir, itemId: id, now: () => new Date(ISO) })
  }
  assignQueuedItem({
    registryDir,
    itemId: 'F-001',
    agentId: 'agent-a',
    sourcePath: join(registryDir, 'source'),
    targetPath: join(registryDir, 'target'),
    now: () => new Date(ISO),
  })
}

function statusReport(overrides: Partial<StatusReport> = {}): StatusReport {
  return {
    workspace: '/unused',
    build: { id: 'build-1', builtAt: ISO, substrate: 'graphify' },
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
    destination: 'board',
    onNavigate: vi.fn(),
    density: 'default',
    onSummary: vi.fn(),
    onChips: vi.fn(),
    ...overrides,
  }
}

describe('the board screen (real in-process handler)', () => {
  let fixture: ConsoleFixture

  afterAll(() => {
    fixture?.cleanup()
  })

  it('shows derived columns and card facts, carries no gate action, and links to proof detail', async () => {
    fixture = await bootConsole({ afterBuild: seedBoard })
    const onOpenProof = vi.fn()
    render(<BoardBrowser {...screenProps(fixture, { onOpenProof })} />)

    // Blocked column: returned proof with unapproved exception and leanness.
    const blocked = await screen.findByRole('region', { name: /Blocked/ })
    expect(blocked.textContent).toContain('F-001')
    expect(blocked.textContent).toContain('exception "new wording" is not approved')
    expect(blocked.textContent).toContain('agent-a')
    expect(blocked.textContent).toContain('Exceptions 1 (1 unapproved)')

    // Waiting and done columns carry their cards; empty columns say so.
    expect(screen.getByRole('region', { name: /Waiting/ }).textContent).toContain('F-002')
    expect(screen.getByRole('region', { name: /Done/ }).textContent).toContain('F-003')
    expect(screen.getByRole('region', { name: /Being checked/ }).textContent).toContain(
      'No item here',
    )

    // Ticket #96: no gate action can be taken from a card summary. The
    // in-card gate buttons are gone from every card.
    expect(screen.queryByRole('button', { name: /Approve exception/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Approve leanness breach/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Confirm done/ })).toBeNull()
    // Board help text points to the proof detail.
    expect(document.body.textContent).toContain('No gate action can be taken from a card')
    expect(document.body.textContent).toContain('proof detail')

    // Each card links to the proof detail full-screen route instead.
    fireEvent.click(screen.getByRole('button', { name: 'Open proof detail for F-001' }))
    expect(onOpenProof).toHaveBeenCalledWith('F-001')
    fireEvent.click(screen.getByRole('button', { name: 'Open proof detail for F-002' }))
    expect(onOpenProof).toHaveBeenCalledWith('F-002')
  }, 60000)

  it('shows the derived board columns only, never a lifecycle tag on a card', async () => {
    render(<BoardBrowser {...screenProps(fixture)} />)
    await screen.findByRole('region', { name: /Waiting/ })
    // Board cards carry the derived column (heading and reason) only: no
    // lifecycle StatusTag (its `data-status` marker) renders anywhere here.
    expect(document.querySelectorAll('[data-status]')).toHaveLength(0)
    expect(screen.queryByText('In review')).toBeNull()
    expect(screen.queryByText('In port')).toBeNull()
  }, 60000)

  it('filters by Tier 0 area and names the emptied columns', async () => {
    render(<BoardBrowser {...screenProps(fixture)} />)
    await screen.findByRole('region', { name: /Waiting/ })
    const select = screen.getByLabelText('Area') as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'Zoom' } })
    await waitFor(() => {
      expect(screen.getByRole('region', { name: /Waiting/ }).textContent).toContain('F-002')
    })
    expect(screen.getByRole('region', { name: /Blocked/ }).textContent).toContain(
      'No item is Blocked in area Zoom.',
    )
    fireEvent.change(select, { target: { value: 'all' } })
    await waitFor(() => {
      // F-001 stays blocked: no gate action on this surface moves it.
      expect(screen.getByRole('region', { name: /Blocked/ }).textContent).toContain('F-001')
    })
  }, 60000)

  it('moves card focus with the keyboard', async () => {
    render(<BoardBrowser {...screenProps(fixture)} />)
    await screen.findByRole('region', { name: /Waiting/ })
    const cards = document.querySelectorAll('[data-board-card]')
    expect(cards.length).toBeGreaterThan(1)
    ;(cards[0] as HTMLElement).focus()
    const secondId = cards[1]?.getAttribute('data-board-card')
    fireEvent.keyDown(cards[0] as HTMLElement, { key: 'ArrowDown' })
    await waitFor(() =>
      expect(document.activeElement?.getAttribute('data-board-card')).toBe(secondId),
    )
  }, 60000)

  it('shows the first-run state when the graph is not built', () => {
    render(
      <BoardScreen
        {...screenProps(fixture, {
          status: statusReport({ build: null }),
        })}
      />,
    )
    expect(screen.getByText('No cards yet')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Build the graph' })).toBeEnabled()
  })

  it('groups cards into Tier 0 area swimlanes inside each column', async () => {
    render(<BoardBrowser {...screenProps(fixture)} />)
    const waiting = await screen.findByRole('region', { name: /Waiting/ })
    const zoomLane = waiting.querySelector('[data-area-lane="Zoom"]')
    expect(zoomLane?.textContent).toContain('F-002')
    expect(within(waiting).getByRole('heading', { name: /Zoom/ })).toBeVisible()
    const blocked = screen.getByRole('region', { name: /Blocked/ })
    expect(blocked.querySelector('[data-area-lane="Ask"]')?.textContent).toContain('F-001')
    const done = screen.getByRole('region', { name: /Done/ })
    expect(done.querySelector('[data-area-lane="Ask"]')?.textContent).toContain('F-003')
  }, 60000)

  it('shows id, name, tiers, proof and criteria state, exceptions, holder and ticket, with no parity badge', async () => {
    render(<BoardBrowser {...screenProps(fixture)} />)
    await screen.findByRole('region', { name: /Blocked/ })
    const card = document.querySelector('[data-board-card="F-001"]')
    expect(card?.textContent).toContain('Item F-001')
    expect(card?.textContent).toContain('F-001')
    expect(card?.textContent).toContain(
      'Tier conformance: tier0 matched, tier1 matched, tier2 matched, tier3 matched',
    )
    expect(card?.textContent).toContain('Proof: 1 passed, 0 failed')
    expect(card?.textContent).toContain('Criteria revision 1: gate passes')
    expect(card?.textContent).toContain('Exception tier2: new wording (unapproved)')
    expect(card?.textContent).toContain('Holder: agent-a')
    expect(card?.textContent).toContain('Who: not set')
    expect(card?.textContent).toContain(`Tickets #${260}`)
    // Ticket #20 realignment: no parity badge on any board card.
    expect(document.querySelectorAll('[data-parity]')).toHaveLength(0)
    expect(screen.queryByText('Partial')).toBeNull()
  }, 60000)

  it('seeds the shared area filter from the URL and writes it back under the Items key', async () => {
    const onUrlParams = vi.fn()
    render(<BoardBrowser {...screenProps(fixture, { urlParams: { area: 'Zoom' }, onUrlParams })} />)
    const waiting = await screen.findByRole('region', { name: /Waiting/ })
    await waitFor(() => expect(waiting.textContent).toContain('F-002'))
    expect(screen.getByRole('region', { name: /Blocked/ }).textContent).toContain(
      'No item is Blocked in area Zoom.',
    )
    await waitFor(() => expect(onUrlParams).toHaveBeenCalledWith({ q: null, area: 'Zoom' }))
  }, 60000)

  it('shows a filter-emptied board naming the filter, with a clear action that restores cards', async () => {
    render(<BoardBrowser {...screenProps(fixture)} />)
    await screen.findByRole('region', { name: /Waiting/ })
    fireEvent.change(screen.getByLabelText('Search cards'), {
      target: { value: 'no-such-card' },
    })
    expect(await screen.findByText('No cards match these filters')).toBeVisible()
    expect(document.body.textContent).toContain('Nothing matches search "no-such-card".')
    expect(screen.queryByRole('region', { name: /Waiting/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    const waiting = await screen.findByRole('region', { name: /Waiting/ })
    await waitFor(() => expect(waiting.textContent).toContain('F-002'))
  }, 60000)

  it('names the search filter in an emptied column', async () => {
    render(<BoardBrowser {...screenProps(fixture)} />)
    await screen.findByRole('region', { name: /Waiting/ })
    fireEvent.change(screen.getByLabelText('Search cards'), { target: { value: 'F-002' } })
    await waitFor(() => {
      expect(screen.getByRole('region', { name: /Blocked/ }).textContent).toContain(
        'No item is Blocked matching search "F-002".',
      )
    })
    expect(screen.getByRole('region', { name: /Waiting/ }).textContent).toContain('F-002')
  }, 60000)

  it('shows the stale notice above the board', async () => {
    render(<BoardBrowser {...screenProps(fixture, { status: statusReport({ stale: true }) })} />)
    expect(await screen.findByText(/derived board columns may be out of date/i)).toBeVisible()
    expect(await screen.findByRole('region', { name: /Waiting/ })).toBeVisible()
  }, 60000)
})

describe('the board loading and error states', () => {
  it('shows a skeleton while the board loads', async () => {
    installDomStubs()
    const slow = await bootConsole({ latencyMs: 800, afterBuild: seedBoard })
    try {
      render(<BoardBrowser {...screenProps(slow)} />)
      expect(screen.getByRole('status', { name: 'Loading the board' })).toBeVisible()
      expect(await screen.findByRole('region', { name: /Waiting/ })).toBeVisible()
    } finally {
      slow.cleanup()
    }
  }, 60000)

  it('shows an error with retry, and recovers when the server answers again', async () => {
    const failing = await bootConsole({ afterBuild: seedBoard })
    try {
      failing.setOffline(true)
      render(<BoardBrowser {...screenProps(failing)} />)
      expect(await screen.findByText('This view did not load')).toBeVisible()
      failing.setOffline(false)
      fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }))
      expect(await screen.findByRole('region', { name: /Waiting/ })).toBeVisible()
    } finally {
      failing.cleanup()
    }
  }, 60000)

  it('shows the graph-built empty state with no items, and no build-to-mine wording', async () => {
    const empty = await bootConsole()
    try {
      const onNavigate = vi.fn()
      render(
        <BoardBrowser
          {...screenProps(empty, { onNavigate, status: statusReport({ nodes: 7 }) })}
        />,
      )
      expect(await screen.findByText('No cards yet')).toBeVisible()
      expect(document.body.textContent).toContain('The graph is built (7 nodes)')
      expect(document.body.textContent).toContain(
        'building or rebuilding the graph does not create them',
      )
      expect(document.body.textContent).not.toContain('Build the graph to mine them')
      expect(screen.queryByRole('button', { name: 'Build the graph' })).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Open Items' }))
      expect(onNavigate).toHaveBeenCalledWith('items')
    } finally {
      empty.cleanup()
    }
  }, 60000)
})
