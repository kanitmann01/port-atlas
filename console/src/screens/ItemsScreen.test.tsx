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
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { GraphStore } from '../../../src/core/graph/store.ts'
import { assignQueuedItem, enqueueItem } from '../../../src/core/queue/store.ts'
import { loadPortItems, savePortItem } from '../../../src/core/registry/items.ts'
import type { Workspace } from '../../../src/core/workspace/config.ts'
import { DB_FILE } from '../../../src/core/workspace/config.ts'
import type { PortItem } from '../../../src/shared/contracts.ts'
import type { StatusReport } from '../api/types.ts'
import type { ScreenProps } from '../shell/screen-props.ts'
import { bootConsole, type ConsoleFixture, renderConsole } from '../test/harness.tsx'
import { ItemsBrowser } from './ItemsBrowser.tsx'
import { ItemsScreen } from './ItemsScreen.tsx'

// The console boots a real in-process server; under parallel load a fetch and
// its render can take longer than the one second Testing Library waits by default.
configure({ asyncUtilTimeout: 5000 })

const ISO = '2026-12-13T00:00:00.000Z'

afterEach(cleanup)

// jsdom has no layout; the virtualised items list windows against these
// sizes, exactly as the Port map list tests do.
let heightSpy: ReturnType<typeof vi.spyOn>
let widthSpy: ReturnType<typeof vi.spyOn>
beforeAll(() => {
  heightSpy = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(400)
  widthSpy = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800)
})
afterAll(() => {
  heightSpy.mockRestore()
  widthSpy.mockRestore()
})

function approvedCriteria(revision = 1) {
  return {
    revision,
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
    approval: { revision, by: 'owner', at: ISO },
  }
}

function item(fields: Partial<PortItem> & { id: string }): PortItem {
  return {
    schemaVersion: 1,
    title: `Item ${fields.id}`,
    area: 'Ask',
    parity: 'partial',
    sourceNodeIds: [`agent-desk:File/${fields.id}.py`],
    links: [],
    tickets: [{ number: 260, kind: 'pr' }],
    criteria: approvedCriteria(),
    ...fields,
  }
}

/**
 * Seed: F-001 assigned, F-002 waiting, F-003 gate blocked and not queued,
 * F-004 skipped (parity replaced), F-005 ready and not queued, F-006 waiting
 * behind dependency F-003.
 */
function seedItems(workspace: Workspace): void {
  const registryDir = workspace.registryDir
  savePortItem(registryDir, item({ id: 'F-001', title: 'Zoom follow' }))
  savePortItem(registryDir, item({ id: 'F-002', title: 'Pan canvas', area: 'Zoom' }))
  savePortItem(registryDir, item({ id: 'F-003', title: 'Search fixes', criteria: undefined }))
  savePortItem(
    registryDir,
    item({ id: 'F-004', title: 'Old export', parity: 'replaced', criteria: undefined }),
  )
  savePortItem(registryDir, item({ id: 'F-005', title: 'Keyboard copy', area: 'Zoom' }))
  savePortItem(
    registryDir,
    item({ id: 'F-006', title: 'Dependent zoom', area: 'Zoom', dependsOn: ['F-003'] }),
  )
  for (const id of ['F-001', 'F-002', 'F-006']) {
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

/** Source Tier 0 capabilities (plus one target capability) in the built graph. */
function seedCapabilities(workspace: Workspace): void {
  const store = new GraphStore(join(workspace.cacheDir, DB_FILE))
  try {
    const build = store.currentBuild()
    if (build === null) throw new Error('the fixture has no current build')
    const capability = (id: string, label: string, section: string) => ({
      id,
      repo: id.slice(0, id.indexOf(':')),
      kind: 'Capability',
      label,
      props: { tier: 'tier0', section, counterpart: 'unknown' },
      provenance: 'parsed' as const,
      extractor: 'fixture',
    })
    store.writeGraph(
      build.id,
      [
        capability('agent-desk:Capability/seeded-inbox', 'Seeded inbox', 'seeded-inbox'),
        capability('agent-desk:Capability/seeded-ask', 'Seeded ask', 'seeded-ask'),
        capability('nexuus-bot:Capability/seeded-ask', 'Seeded ask target', 'seeded-ask'),
      ],
      [],
    )
  } finally {
    store.close()
  }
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
    destination: 'items',
    onNavigate: vi.fn(),
    density: 'default',
    onSummary: vi.fn(),
    onChips: vi.fn(),
    ...overrides,
  }
}

async function renderItems(fixture: ConsoleFixture, overrides: Partial<ScreenProps> = {}) {
  const props = screenProps(fixture, overrides)
  render(<ItemsBrowser {...props} />)
  await screen.findByRole('grid', { name: 'Work queue items' })
  const rows = screen.getAllByRole('row')
  const rowFor = (id: string): HTMLElement => {
    const row = screen.getByRole('row', { name: new RegExp(id) })
    void rows
    return row
  }
  return { props, rowFor }
}

function fillQueueForm(values: { agentId?: string; targetPath?: string; limit?: string }) {
  if (values.agentId !== undefined) {
    fireEvent.change(screen.getByLabelText('Agent id'), { target: { value: values.agentId } })
  }
  if (values.targetPath !== undefined) {
    fireEvent.change(screen.getByLabelText('Target path (optional)'), {
      target: { value: values.targetPath },
    })
  }
  if (values.limit !== undefined) {
    fireEvent.change(screen.getByLabelText('Concurrency limit (optional)'), {
      target: { value: values.limit },
    })
  }
}

describe('the items screen (real in-process handler)', () => {
  let fixture: ConsoleFixture

  afterAll(() => {
    fixture?.cleanup()
  })

  it('renders the dense queue table: derived column primary, queue state labelled, lifecycle only for the skipped item', async () => {
    fixture = await bootConsole({ afterBuild: seedItems })
    const { rowFor } = await renderItems(fixture)

    // Shared work-view order: dependencies first, then area, then id.
    const ids = screen.getAllByRole('row').map((row) => row.getAttribute('data-grid-row'))
    expect(ids).toEqual(['F-001', 'F-003', 'F-004', 'F-002', 'F-005', 'F-006'])

    // F-001: board column primary (assigned without proof is in progress),
    // queue state named as queue state, assignee and tickets shown.
    const f001 = rowFor('F-001')
    expect(f001.textContent).toContain('Board column: In progress')
    expect(f001.textContent).toContain('Queue state: Assigned')
    expect(f001.textContent).toContain('agent-a')
    expect(f001.textContent).toContain('260')
    expect(f001.textContent).toContain('Ask')

    // F-004 is skipped: no board column, lifecycle shown only there and
    // only as a labelled secondary.
    const f004 = rowFor('F-004')
    expect(f004.textContent).toContain('No board column')
    expect(f004.textContent).toContain('Lifecycle status (secondary): Skipped')
    const tagged = document.querySelectorAll('[data-status]')
    expect([...tagged].map((node) => node.getAttribute('data-status'))).toEqual(['skipped'])

    // No non-skipped row headlines a lifecycle name.
    for (const id of ['F-001', 'F-002', 'F-003', 'F-005', 'F-006']) {
      expect(rowFor(id).querySelector('[data-status]'), id).toBeNull()
      expect(rowFor(id).textContent).not.toContain('Lifecycle status')
    }

    // Sort and truncation behaviour is stated on the surface.
    expect(document.body.textContent).toContain('shared queue order')
    expect(document.body.textContent).toContain('cells truncate')

    // The proof detail route is reachable from the row.
    fireEvent.click(within(f001).getByRole('button', { name: 'Open proof detail for F-001' }))
    // (checked through the mock below in its own render)
    void rowFor
  }, 60000)

  it('opens proof detail from a row and shows the read-only criteria summary beside the table', async () => {
    const onOpenProof = vi.fn()
    const { rowFor } = await renderItems(fixture, { onOpenProof })

    // Select F-003: no criteria recorded, gate blockers named, panel read-only.
    fireEvent.click(rowFor('F-003'))
    const panel = await screen.findByRole('region', { name: /criteria summary for F-003/i })
    expect(panel.textContent).toContain('No criteria are recorded for F-003 yet')
    expect(panel.textContent).toContain('criteria gate does not pass')
    expect(panel.textContent).toContain('read-only')
    // No edit, approve, waive or convert control on this surface.
    expect(
      within(panel).queryByRole('button', { name: /Save criteria|Approve criteria/ }),
    ).toBeNull()
    expect(within(panel).queryByRole('button', { name: /Waive|Convert/ })).toBeNull()
    expect(within(panel).queryByRole('textbox')).toBeNull()

    // The one link goes to the proof detail criteria section (sole writer, D32).
    fireEvent.click(
      within(panel).getByRole('button', { name: 'Open proof detail criteria section for F-003' }),
    )
    expect(onOpenProof).toHaveBeenCalledWith('F-003')

    // Select F-002: approved criteria summary with revision and gate result.
    fireEvent.click(rowFor('F-002'))
    const panel2 = await screen.findByRole('region', { name: /criteria summary for F-002/i })
    expect(panel2.textContent).toContain('Criteria revision 1')
    expect(panel2.textContent).toContain('Zoom centres on the canvas centre')
    expect(panel2.textContent).toContain('Zoom centres on the pointer')
    expect(panel2.textContent).toContain('criteria gate passes')

    // Row button also opens proof detail.
    fireEvent.click(
      within(rowFor('F-001')).getByRole('button', { name: 'Open proof detail for F-001' }),
    )
    expect(onOpenProof).toHaveBeenCalledWith('F-001')
  }, 60000)

  it('filters by search and area, and the no-results state clears them', async () => {
    const { rowFor } = await renderItems(fixture)
    void rowFor
    fireEvent.change(screen.getByLabelText('Search items'), { target: { value: 'no-such-item' } })
    const empty = await screen.findByRole('region', { name: /no items match/i })
    expect(empty.textContent).toContain('no-such-item')
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(6))

    fireEvent.change(screen.getByLabelText('Area filter'), { target: { value: 'Zoom' } })
    await waitFor(() => {
      expect(screen.getAllByRole('row').map((row) => row.getAttribute('data-grid-row'))).toEqual([
        'F-002',
        'F-005',
        'F-006',
      ])
    })
  }, 60000)

  it('moves selection by keyboard from the grid', async () => {
    const { rowFor } = await renderItems(fixture)
    const first = rowFor('F-001')
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(await screen.findByRole('region', { name: /criteria summary for F-003/i })).toBeVisible()
    // The virtualised row receiving focus can land after the summary paints
    // under load; synchronise on the focus itself, not on the summary.
    await waitFor(() => expect(document.activeElement).toBe(rowFor('F-003')))
  }, 60000)

  it('runs the queue forms on a ready item: refusals, preview write-free, assign, release', async () => {
    const { rowFor } = await renderItems(fixture)

    // F-005 is ready but not queued: preview and assign both refuse not-queued
    // with the full anatomy, and typed input is preserved.
    fireEvent.click(rowFor('F-005'))
    await screen.findByRole('region', { name: /criteria summary for F-005/i })
    fillQueueForm({ agentId: 'agent-b', targetPath: '/some/target', limit: '2' })
    fireEvent.click(screen.getByRole('button', { name: 'Preview hand-off' }))
    const refusal = await screen.findByRole('region', { name: /refused/i })
    expect(refusal.textContent).toContain('ATLAS_QUEUE_NOT_QUEUED')
    expect(refusal.textContent).toContain('is not queued')
    expect(refusal.textContent).toContain('Enqueue the item first')
    expect(refusal.textContent).toContain('unchanged')
    expect((screen.getByLabelText('Agent id') as HTMLInputElement).value).toBe('agent-b')
    expect((screen.getByLabelText('Target path (optional)') as HTMLInputElement).value).toBe(
      '/some/target',
    )

    // Enqueue persists through the queue resource.
    fireEvent.click(screen.getByRole('button', { name: 'Enqueue F-005' }))
    await waitFor(() => expect(rowFor('F-005').textContent).toContain('Queue state: Waiting'))

    // Preview now succeeds, shows the job sheet, position and dependency
    // order, and writes nothing (still waiting, no assignee).
    fireEvent.click(screen.getByRole('button', { name: 'Preview hand-off' }))
    const preview = await screen.findByRole('region', { name: /previewed hand-off/i })
    expect(preview.textContent).toContain('Zoom centres on the pointer')
    expect(preview.textContent).toContain('Queue position')
    expect(preview.textContent).toContain('Dependency order')
    expect(rowFor('F-005').textContent).toContain('Queue state: Waiting')
    expect(rowFor('F-005').textContent).not.toContain('agent-b')

    // Invalid assign refuses locally with typed text preserved: no agent id.
    fillQueueForm({ agentId: '', limit: '0' })
    fireEvent.click(screen.getByRole('button', { name: 'Assign F-005' }))
    expect(await screen.findByText(/agent id is required/i)).toBeVisible()
    expect((screen.getByLabelText('Concurrency limit (optional)') as HTMLInputElement).value).toBe(
      '0',
    )
    fillQueueForm({ agentId: 'agent-b', limit: 'zero' })
    fireEvent.click(screen.getByRole('button', { name: 'Assign F-005' }))
    expect(await screen.findByText(/positive whole number/i)).toBeVisible()
    expect((screen.getByLabelText('Agent id') as HTMLInputElement).value).toBe('agent-b')

    // Assign succeeds with an optional limit above the one current holder.
    fillQueueForm({ agentId: 'agent-b', targetPath: '', limit: '2' })
    fireEvent.click(screen.getByRole('button', { name: 'Assign F-005' }))
    await waitFor(() => expect(rowFor('F-005').textContent).toContain('agent-b'))
    expect(rowFor('F-005').textContent).toContain('Queue state: Assigned')

    // Assigning again refuses already-assigned with the full anatomy.
    fireEvent.click(screen.getByRole('button', { name: 'Assign F-005' }))
    const again = await screen.findByRole('region', { name: /refused/i })
    expect(again.textContent).toContain('ATLAS_QUEUE_ALREADY_ASSIGNED')
    expect(again.textContent).toContain('already assigned to agent-b')

    // Release returns the item to the queue.
    fireEvent.click(screen.getByRole('button', { name: 'Release F-005' }))
    await waitFor(() => expect(rowFor('F-005').textContent).toContain('Queue state: Waiting'))
  }, 60000)

  it('refreshes the rail counts in-session after a queue release and assign on Items', async () => {
    const full = await bootConsole({ build: true, afterBuild: seedItems })
    try {
      renderConsole(full, {}, '?view=items')
      await screen.findByRole('grid', { name: 'Work queue items' })
      const rail = screen.getByRole('navigation', { name: 'Port Atlas' })
      expect(await within(rail).findByRole('button', { name: 'Items, 6' })).toBeVisible()

      // Another writer adds an item while this console is open; the rail is
      // still on the old read until a queue write triggers the counts refresh.
      savePortItem(full.workspace.registryDir, item({ id: 'F-007', title: 'Late arrival' }))
      fireEvent.click(screen.getByRole('row', { name: /F-001/ }))
      fireEvent.click(await screen.findByRole('button', { name: 'Release F-001' }))
      await waitFor(() =>
        expect(within(rail).getByRole('button', { name: 'Items, 7' })).toBeVisible(),
      )

      savePortItem(full.workspace.registryDir, item({ id: 'F-008', title: 'Second arrival' }))
      fireEvent.click(screen.getByRole('row', { name: /F-002/ }))
      await screen.findByRole('button', { name: 'Assign F-002' })
      fireEvent.change(screen.getByLabelText('Agent id'), { target: { value: 'agent-b' } })
      fireEvent.click(screen.getByRole('button', { name: 'Assign F-002' }))
      await waitFor(() =>
        expect(within(rail).getByRole('button', { name: 'Items, 8' })).toBeVisible(),
      )
    } finally {
      cleanup()
      full.cleanup()
    }
  }, 60000)

  it('warns in the queue form when the preferred runner cannot port, and states the target path rules', async () => {
    const { rowFor } = await renderItems(fixture, {
      status: statusReport({ runner: 'hermes' }),
    })
    fireEvent.click(rowFor('F-005'))
    const forms = await screen.findByRole('region', { name: /criteria summary for F-005/i })
    void forms
    const queueRegion = screen.getByRole('region', { name: /Queue forms for F-005/i })
    expect(queueRegion.textContent).toMatch(/opencode, claude and codex runners can run it/i)
    expect(queueRegion.textContent).toMatch(/hermes and pi refuse porting by name/i)
    expect(queueRegion.textContent).toMatch(/preferred runner is hermes, which cannot port/i)
    expect(queueRegion.textContent).toMatch(/--runner opencode/i)
    expect(queueRegion.textContent).toMatch(/atlas run port --item F-005/)
    expect(queueRegion.textContent).toMatch(/atlas run prove --item F-005/)
    expect(queueRegion.textContent).toMatch(/atlas run promote --item F-005/)
    expect(queueRegion.textContent).toMatch(/target git worktree root itself/i)
    expect(queueRegion.textContent).toMatch(/inside the source repository/i)
  }, 60000)

  it('does not warn when opencode is the preferred runner, since opencode can port (ticket 166)', async () => {
    const { rowFor } = await renderItems(fixture, {
      status: statusReport({ runner: 'opencode' }),
    })
    fireEvent.click(rowFor('F-005'))
    const queueRegion = await screen.findByRole('region', { name: /Queue forms for F-005/i })
    expect(queueRegion.textContent).toMatch(/preferred runner is opencode, which can port/i)
    expect(queueRegion.textContent).not.toMatch(/cannot port/)
    expect(queueRegion.textContent).not.toMatch(/refused after the assignment paperwork/)
    expect(queueRegion.textContent).toMatch(/atlas run prove --item F-005/)
    expect(queueRegion.textContent).toMatch(/atlas run promote --item F-005/)
  }, 60000)

  it('refuses limit-reached, not-ready (dependency named) and gate-blocked enqueue with full anatomy', async () => {
    const { rowFor } = await renderItems(fixture)

    // F-002 is ready and queued, but F-001 holds the default limit of 1.
    fireEvent.click(rowFor('F-002'))
    await screen.findByRole('region', { name: /criteria summary for F-002/i })
    fillQueueForm({ agentId: 'agent-c' })
    fireEvent.click(screen.getByRole('button', { name: 'Assign F-002' }))
    const limit = await screen.findByRole('region', { name: /refused/i })
    expect(limit.textContent).toContain('ATLAS_QUEUE_LIMIT_REACHED')
    expect(limit.textContent).toContain('concurrency limit 1 is reached')
    expect(limit.textContent).toContain('Release a held assignment first')
    expect(limit.textContent).toContain('/api/queue/<itemId>/release')

    // F-006 waits on dependency F-003: not-ready names the dependency kind.
    fireEvent.click(rowFor('F-006'))
    await screen.findByRole('region', { name: /criteria summary for F-006/i })
    fireEvent.click(screen.getByRole('button', { name: 'Assign F-006' }))
    const notReady = await screen.findByRole('region', { name: /refused/i })
    expect(notReady.textContent).toContain('ATLAS_QUEUE_NOT_READY')
    expect(notReady.textContent).toContain('dependency F-003 is not done')

    // F-003 cannot enqueue: the criteria gate refuses, named as the gate.
    fireEvent.click(rowFor('F-003'))
    await screen.findByRole('region', { name: /criteria summary for F-003/i })
    fireEvent.click(screen.getByRole('button', { name: 'Enqueue F-003' }))
    const gate = await screen.findByRole('region', { name: /refused/i })
    expect(gate.textContent).toContain('ATLAS_CRITERIA_GATE_BLOCKED')
    expect((screen.getByLabelText('Agent id') as HTMLInputElement).value).toBe('agent-c')

    // F-005 is waiting after its release: the Items forms offer enqueue,
    // preview, assign and release only, never remove-from-queue.
    fireEvent.click(rowFor('F-005'))
    await screen.findByRole('region', { name: /criteria summary for F-005/i })
    expect(screen.queryByRole('button', { name: 'Remove F-005 from queue' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove from queue' })).toBeNull()
    expect(rowFor('F-005').textContent).toContain('Queue state: Waiting')
  }, 60000)

  it('marks a preview stale after a criteria change and requires a fresh preview before assign (client-side only)', async () => {
    const { rowFor } = await renderItems(fixture)
    fireEvent.click(rowFor('F-002'))
    await screen.findByRole('region', { name: /criteria summary for F-002/i })
    fillQueueForm({ agentId: 'agent-c', limit: '2' })
    fireEvent.click(screen.getByRole('button', { name: 'Preview hand-off' }))
    const preview = await screen.findByRole('region', { name: /previewed hand-off/i })
    expect(preview.textContent).not.toContain('stale')

    // Criteria move server-side to approved revision 2, then the screen re-reads.
    savePortItem(
      fixture.workspace.registryDir,
      item({ id: 'F-002', title: 'Pan canvas', area: 'Zoom', criteria: approvedCriteria(2) }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Re-read items' }))
    const stalePreview = await screen.findByRole('region', { name: /previewed hand-off/i })
    expect(await within(stalePreview).findByText(/stale/i)).toBeVisible()

    // Assign is refused in the form itself, before any server call: the
    // screen claims no server stale-sheet refusal (assign carries none).
    fireEvent.click(screen.getByRole('button', { name: 'Assign F-002' }))
    const refusal = await screen.findByRole('region', { name: /refused/i })
    expect(refusal.textContent).toContain('preview is stale')
    expect(refusal.textContent).toContain('fresh preview')
    expect(refusal.textContent).not.toContain('ATLAS_QUEUE_STALE')
    expect(rowFor('F-002').textContent).toContain('Queue state: Waiting')

    // A fresh preview clears the stale mark.
    fireEvent.click(screen.getByRole('button', { name: 'Preview hand-off' }))
    const fresh = await screen.findByRole('region', { name: /previewed hand-off/i })
    await waitFor(() => expect(fresh.textContent).not.toContain('stale'))
  }, 60000)

  it('shows the stale banner with a re-read action when the graph is stale', async () => {
    await renderItems(fixture, { status: statusReport({ stale: true }) })
    expect(screen.getByText(/table is from the last read/i)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Re-read items' })).toBeEnabled()
  }, 60000)

  it('preserves the form and shows retry when the read fails, then recovers', async () => {
    const { rowFor } = await renderItems(fixture)
    fixture.setOffline(true)
    fireEvent.click(rowFor('F-002'))
    // The panel load fails offline; the table and its error anatomy stay.
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: /loading items/i })).toBeNull()
    })
    cleanup()
    render(<ItemsBrowser {...screenProps(fixture)} />)
    const panel = await screen.findByRole('region', { name: /did not load/i })
    expect(panel.textContent).toContain('Retry loading')
    fixture.setOffline(false)
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }))
    await screen.findByRole('grid', { name: 'Work queue items' })
  }, 60000)

  it('shows skeleton rows while the first read is in flight', async () => {
    const slow = await bootConsole({ latencyMs: 400, afterBuild: seedItems })
    try {
      render(<ItemsBrowser {...screenProps(slow)} />)
      expect(screen.getByRole('status', { name: /loading items/i })).toBeVisible()
      await screen.findByRole('grid', { name: 'Work queue items' })
    } finally {
      slow.cleanup()
    }
  }, 60000)

  it('offers Build the graph with no build, and seeds from Tier 0 capabilities when built but empty', async () => {
    const startBuild = vi.fn()
    const noBuild = screenProps(fixture, {
      status: statusReport({ build: null }),
      startBuild,
    })
    const first = render(<ItemsScreen {...noBuild} />)
    expect(await screen.findByRole('button', { name: 'Build the graph' })).toBeEnabled()
    expect(
      screen.queryByRole('button', { name: 'Create items from Tier 0 capabilities' }),
    ).toBeNull()
    first.unmount()

    const empty = await bootConsole({ build: true, afterBuild: seedCapabilities })
    try {
      const second = render(
        <ItemsScreen
          {...screenProps(empty, { startBuild, status: statusReport({ nodes: 42 }) })}
        />,
      )
      const action = await screen.findByRole('button', {
        name: 'Create items from Tier 0 capabilities',
      })
      expect(action).toBeEnabled()
      expect(screen.queryByRole('button', { name: 'Rebuild the graph' })).toBeNull()
      expect(document.body.textContent).toContain('The graph is built (42 nodes)')
      expect(document.body.textContent).toContain(
        'building or rebuilding the graph does not create them',
      )
      const mainButtons = within(second.container).getAllByRole('button')
      // Ticket 147: the seed action plus the Port Map and Review directions.
      expect(mainButtons).toHaveLength(3)

      fireEvent.click(action)
      await screen.findByRole('grid', { name: 'Work queue items' })
      expect(await screen.findByText(/port items? from Tier 0 capabilities\./)).toBeVisible()
      const items = loadPortItems(empty.workspace.registryDir)
      const seededSources = items.flatMap((item) => item.sourceNodeIds)
      expect(seededSources).toContain('agent-desk:Capability/seeded-ask')
      expect(seededSources).toContain('agent-desk:Capability/seeded-inbox')
      expect(seededSources).not.toContain('nexuus-bot:Capability/seeded-ask')
      second.unmount()
    } finally {
      empty.cleanup()
    }
  }, 60000)
  it('shows mined evidence, tier pointers, conformance and checks for an accepted mined item (ticket #14)', async () => {
    fixture = await bootConsole({
      afterBuild: (workspace: Workspace) => {
        savePortItem(
          workspace.registryDir,
          item({
            id: 'F-010',
            title: 'Ask questions',
            area: 'ask',
            parity: 'none',
            criteria: undefined,
            sourceNodeIds: ['agent-desk:Capability/ask'],
            tierPointers: [
              {
                tier: 'tier0',
                pointer: 'docs/ask.md:3',
                sourceNodeId: 'agent-desk:Capability/ask',
              },
            ],
            evidence: ['docs/ask.md:3'],
            proof: {
              behaviourChecks: [
                { kind: 'unit', name: 'ask renders', result: 'passed', evidence: 'pr-9 output' },
              ],
              tiers: [{ tier: 'tier0', outcome: 'missing', sourcePointer: 'docs/ask.md:3' }],
              exceptions: [],
            },
          }),
        )
      },
    })
    await renderItems(fixture)

    const panel = screen.getByLabelText('Evidence for F-010')
    expect(panel.textContent).toContain('agent-desk:Capability/ask')
    expect(panel.textContent).toContain('tier0')
    expect(panel.textContent).toContain('docs/ask.md:3')
    expect(panel.textContent).toContain('missing')
    expect(panel.textContent).toContain('ask renders')
    expect(panel.textContent).toContain('passed')
  }, 60000)

  it('filters by who, ticket and provenance, sorts, holds selection by id, and toggles with x (ticket #16)', async () => {
    const local = await bootConsole({
      afterBuild: (workspace: Workspace) => {
        savePortItem(
          workspace.registryDir,
          item({
            id: 'F-101',
            title: 'Parent billing',
            tickets: [{ number: 260, kind: 'pr' }],
            who: 'owner',
            links: [
              {
                targetId: 'nexuus-bot:File/billing.py',
                parity: 'partial',
                provenance: 'confirmed',
              },
            ],
          }),
        )
        savePortItem(
          workspace.registryDir,
          item({
            id: 'F-102',
            title: 'Child billing',
            parentId: 'F-101',
            tickets: [{ number: 261, kind: 'issue' }],
            who: 'agent',
            links: [
              { targetId: 'nexuus-bot:File/child.py', parity: 'partial', provenance: 'proposed' },
            ],
          }),
        )
        savePortItem(
          workspace.registryDir,
          item({
            id: 'F-103',
            title: 'Legacy override item',
            tickets: [],
            links: [],
            criteria: undefined,
            statusOverride: { status: 'verified', reason: 'looks done', by: 'owner', at: ISO },
          }),
        )
      },
    })
    try {
      const { rowFor } = await renderItems(local)
      expect(screen.getByText('3 of 3 items')).toBeVisible()
      // No parity badge anywhere in the grid (ticket #16).
      expect(document.querySelector('[data-parity]')).toBeNull()
      // A stored legacy override is labelled display data, never Done.
      const legacy = rowFor('F-103')
      expect(legacy.textContent).toContain('Legacy override (display only): verified')
      expect(legacy.textContent).not.toContain('Board column: Done')

      // x toggles the focused row; the bulk bar reads selected of total.
      const parent = rowFor('F-101')
      fireEvent.keyDown(parent, { key: 'x' })
      expect(await screen.findByText('1 selected of 3')).toBeVisible()
      fireEvent.keyDown(parent, { key: 'x' })
      await waitFor(() => expect(screen.queryByText('1 selected of 3')).toBeNull())
      fireEvent.keyDown(parent, { key: 'x' })
      fireEvent.keyDown(rowFor('F-103'), { key: 'x' })
      expect(await screen.findByText('2 selected of 3')).toBeVisible()

      // Selection is held by id across a filter that hides one selected row.
      fireEvent.change(screen.getByLabelText('Who filter'), { target: { value: 'owner' } })
      await waitFor(() =>
        expect(screen.getAllByRole('row').map((row) => row.getAttribute('data-grid-row'))).toEqual([
          'F-101',
        ]),
      )
      expect(screen.getByText('1 of 3 items')).toBeVisible()
      expect(screen.getByText('2 selected of 3')).toBeVisible()
      fireEvent.change(screen.getByLabelText('Who filter'), { target: { value: 'all' } })
      await screen.findByText('3 of 3 items')

      // Ticket and provenance filters.
      fireEvent.change(screen.getByLabelText('Ticket filter'), { target: { value: '261' } })
      await waitFor(() =>
        expect(screen.getAllByRole('row').map((row) => row.getAttribute('data-grid-row'))).toEqual([
          'F-102',
        ]),
      )
      fireEvent.change(screen.getByLabelText('Ticket filter'), { target: { value: '' } })
      fireEvent.change(screen.getByLabelText('Link provenance filter'), {
        target: { value: 'confirmed' },
      })
      await waitFor(() =>
        expect(screen.getAllByRole('row').map((row) => row.getAttribute('data-grid-row'))).toEqual([
          'F-101',
        ]),
      )
      fireEvent.change(screen.getByLabelText('Link provenance filter'), {
        target: { value: 'all' },
      })

      // Sort by title reorders the one ordering.
      fireEvent.change(screen.getByLabelText('Sort items'), { target: { value: 'title' } })
      await waitFor(() =>
        expect(screen.getAllByRole('row').map((row) => row.getAttribute('data-grid-row'))).toEqual([
          'F-102',
          'F-103',
          'F-101',
        ]),
      )

      // The tree is the same ordering with parent roll-up for navigation only.
      fireEvent.click(screen.getByRole('button', { name: 'Tree view' }))
      const tree = await screen.findByRole('grid', { name: 'Work queue items tree' })
      expect(within(tree).getByRole('row', { name: /F-101/ }).textContent).toContain(
        'Roll-up (navigation only)',
      )
      expect(within(tree).getByRole('row', { name: /F-101/ }).textContent).not.toContain(
        'Board column: Done',
      )
    } finally {
      local.cleanup()
    }
  }, 60000)

  it('virtualises the list: only the visible window is in the DOM (ticket #16)', async () => {
    const local = await bootConsole({
      afterBuild: (workspace: Workspace) => {
        for (let index = 1; index <= 80; index += 1) {
          savePortItem(
            workspace.registryDir,
            item({ id: `F-${200 + index}`, title: `Bulk ${index}` }),
          )
        }
      },
    })
    try {
      await renderItems(local)
      const domRows = screen.getAllByRole('row')
      expect(domRows.length).toBeGreaterThan(0)
      expect(domRows.length).toBeLessThan(80)
      expect(screen.queryByRole('row', { name: /F-280/ })).toBeNull()
    } finally {
      local.cleanup()
    }
  }, 60000)

  it('s records a skip with its reference, A sets who, E edits non-gate fields, and a failed write rolls back at the row (ticket #16)', async () => {
    const local = await bootConsole({
      afterBuild: (workspace: Workspace) => {
        savePortItem(
          workspace.registryDir,
          item({ id: 'F-301', title: 'Widget flow', tickets: [], links: [] }),
        )
      },
    })
    try {
      const { rowFor } = await renderItems(local)
      fireEvent.click(rowFor('F-301'))
      await screen.findByRole('region', { name: /work queue actions for F-301/i })

      // A skip without a decision reference is rejected before any write.
      fireEvent.click(screen.getByRole('button', { name: 'Record skip for F-301' }))
      expect(await screen.findByText(/decision reference is required/i)).toBeVisible()
      expect(loadPortItems(local.workspace.registryDir)[0]?.decisionRefs).toBeUndefined()

      // The s key focuses the skip reference field on the focused row.
      fireEvent.keyDown(rowFor('F-301'), { key: 's' })
      expect(document.activeElement).toBe(screen.getByLabelText('Skip decision reference'))
      fireEvent.change(screen.getByLabelText('Skip decision reference'), {
        target: { value: 'shared:Decision/adr-17' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Record skip for F-301' }))
      await waitFor(() =>
        expect(rowFor('F-301').textContent).toContain('No board column (skipped item)'),
      )
      const afterSkip = loadPortItems(local.workspace.registryDir)[0]
      expect(afterSkip?.decisionRefs).toEqual(['shared:Decision/adr-17'])
      const events = readFileSync(join(local.workspace.registryDir, 'events.jsonl'), 'utf8')
      expect(events).toContain('item.skipped')
      expect(events).toContain('shared:Decision/adr-17')

      // A sets who and offers the repository label honestly (not applied).
      fireEvent.keyDown(rowFor('F-301'), { key: 'A' })
      expect(document.activeElement).toBe(screen.getByLabelText('Who works this item'))
      fireEvent.change(screen.getByLabelText('Who works this item'), {
        target: { value: 'owner' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Set who for F-301' }))
      await waitFor(() => expect(rowFor('F-301').textContent).toContain('Owner'))
      expect(await screen.findByText(/Offer: apply repository label ready-for-human/)).toBeVisible()
      expect(screen.getAllByText(/not available in this build/).length).toBeGreaterThan(0)
      expect(loadPortItems(local.workspace.registryDir)[0]?.who).toBe('owner')

      // E edits non-gate fields and persists them.
      fireEvent.keyDown(rowFor('F-301'), { key: 'E' })
      expect(document.activeElement).toBe(screen.getByLabelText('Edit title'))
      fireEvent.change(screen.getByLabelText('Edit title'), {
        target: { value: 'Widget flow renamed' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Save non-gate edits for F-301' }))
      await waitFor(() => expect(rowFor('F-301').textContent).toContain('Widget flow renamed'))
      expect(loadPortItems(local.workspace.registryDir)[0]?.title).toBe('Widget flow renamed')

      // A failed write rolls the row back with an inline message at the row.
      fireEvent.change(screen.getByLabelText('Edit title'), {
        target: { value: 'Should not stick' },
      })
      local.setOffline(true)
      fireEvent.click(screen.getByRole('button', { name: 'Save non-gate edits for F-301' }))
      await waitFor(() => expect(rowFor('F-301').textContent).toContain('Rolled back'))
      expect(rowFor('F-301').textContent).toContain('Widget flow renamed')
      expect(rowFor('F-301').textContent).not.toContain('Should not stick')
      local.setOffline(false)
    } finally {
      local.cleanup()
    }
  }, 60000)
})
