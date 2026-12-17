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
import { migrateLegacyProofQualification } from '../../../src/core/board/qualification.ts'
import { saveChecklistRecord } from '../../../src/core/checklist/store.ts'
import { EventLog } from '../../../src/core/events/log.ts'
import { JobStore } from '../../../src/core/jobs/store.ts'
import { assignQueuedItem, enqueueItem } from '../../../src/core/queue/store.ts'
import { savePortItem } from '../../../src/core/registry/items.ts'
import { writeProposalFixture } from '../../../src/core/review/fixture.test-utils.ts'
import { DB_FILE, type Workspace } from '../../../src/core/workspace/config.ts'
import type { PortItem, ProofRecord } from '../../../src/shared/contracts.ts'
import { legacyProofQualification } from '../../../src/testing/acceptance-fixture.ts'
import { githubIssuesPageSchema, mapGithubIssue } from '../../../src/tracker/gh.ts'
import { repositoryKey } from '../../../src/tracker/sync.ts'
import { TrackerStore } from '../../../src/tracker/tickets.ts'
import type { StatusReport } from '../api/types.ts'
import type { ScreenProps } from '../shell/screen-props.ts'
import { bootConsole, type ConsoleFixture, renderConsole } from '../test/harness.tsx'
import { OverviewCharts } from './OverviewCharts.tsx'
import { OverviewScreen } from './OverviewScreen.tsx'

// The console boots a real in-process server; under parallel load a fetch and
// its render can take longer than the one second Testing Library waits by default.
configure({ asyncUtilTimeout: 5000 })

const ISO = '2026-12-13T00:00:00.000Z'
const FETCHED_AT = '2026-12-11T08:00:00.000Z'

afterEach(cleanup)

function criteria(overrides: Partial<NonNullable<PortItem['criteria']>> = {}) {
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
    ...overrides,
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
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
    qualification: legacyProofQualification(),
    ...overrides,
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
    tickets: [],
    ...fields,
  }
}

/** The same seeded world as the server counts test: one source per count. */
function seedOverview(workspace: Workspace): void {
  const registryDir = workspace.registryDir
  savePortItem(
    registryDir,
    item({
      id: 'F-001',
      title: 'Done with an approved exception',
      tickets: [{ number: 254, kind: 'issue' }],
      criteria: criteria(),
      proof: proof({
        exceptions: [
          {
            tier: 'tier2',
            sourceBehaviour: 'old wording',
            targetDifference: 'new wording',
            reason: 'localise',
            approver: 'owner',
          },
        ],
        ownerConfirmation: { by: 'owner', at: ISO },
      }),
    }),
  )
  savePortItem(
    registryDir,
    item({
      id: 'F-002',
      title: 'Proof awaiting confirmation',
      criteria: criteria(),
      proof: proof(),
    }),
  )
  savePortItem(
    registryDir,
    item({
      id: 'F-003',
      title: 'Blocked returned proof',
      criteria: criteria(),
      proof: proof({
        behaviourChecks: [
          { kind: 'unit', name: 'zoom works', result: 'failed', evidence: 'pr-261 output' },
        ],
      }),
    }),
  )
  savePortItem(
    registryDir,
    item({
      id: 'F-004',
      title: 'Advisor note pending',
      criteria: criteria({ advisorNotes: [{ id: 'note-1', text: 'watch the pan race' }] }),
    }),
  )
  savePortItem(
    registryDir,
    item({
      id: 'F-005',
      title: 'Criteria not approved',
      criteria: criteria({ approval: undefined }),
    }),
  )
  savePortItem(registryDir, item({ id: 'F-006', title: 'Plain waiting item' }))
  for (const id of ['F-001', 'F-002', 'F-003']) {
    migrateLegacyProofQualification({
      registryDir,
      itemId: id,
      identity: 'owner',
      by: 'owner',
      now: () => new Date(ISO),
    })
  }
  for (const id of ['F-001', 'F-002']) {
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
  saveChecklistRecord(registryDir, {
    schemaVersion: 1,
    entries: [
      {
        id: 'check-1',
        title: 'Done entry',
        itemId: 'F-001',
        criteriaRevision: 1,
        doneWhen: 'done',
        proofRef: 'pr-260 test output',
        status: 'done',
        rev: 1,
      },
      {
        id: 'check-2',
        title: 'Open entry',
        criteriaRevision: 0,
        doneWhen: '',
        status: 'open',
        rev: 1,
      },
      {
        id: 'check-3',
        title: 'Another open entry',
        criteriaRevision: 0,
        doneWhen: '',
        status: 'open',
        rev: 1,
      },
    ],
  })
  const jobs = new JobStore(join(workspace.cacheDir, DB_FILE))
  try {
    const failed = jobs.create({ name: 'Build graph', type: 'build', startedBy: 'command' })
    jobs.update(failed.id, {
      state: 'failed',
      startedAt: ISO,
      endedAt: ISO,
      error: { code: 'TEST_FAILED', message: 'seeded failure' },
    })
  } finally {
    jobs.close()
  }
  const raw = JSON.parse(
    readFileSync(join(process.cwd(), 'src', 'tracker', 'fixtures', 'issues-page1.json'), 'utf8'),
  ) as unknown
  const records = githubIssuesPageSchema
    .parse(raw)
    .map((rawItem) => mapGithubIssue(rawItem, FETCHED_AT))
  const tickets = new TrackerStore(join(workspace.cacheDir, DB_FILE))
  try {
    tickets.upsertTickets(repositoryKey(workspace), records)
    tickets.saveSyncState({
      repository: repositoryKey(workspace),
      watermark: '2026-12-10T23:24:41Z',
      lastSyncAt: '2026-12-11T08:00:00Z',
      etag: null,
    })
  } finally {
    tickets.close()
  }
  writeProposalFixture(workspace.cacheDir, {
    runId: 'run-overview',
    id: 'P-001',
    kind: 'feature',
    createdAt: ISO,
    title: 'Ask panel for zoom',
  })
  writeProposalFixture(workspace.cacheDir, {
    runId: 'run-overview',
    id: 'P-002',
    kind: 'ontology',
    createdAt: ISO,
    types: [{ name: 'Screen', definition: 'A product surface' }],
    relations: [],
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
    destination: 'overview',
    onNavigate: vi.fn(),
    density: 'default',
    onSummary: vi.fn(),
    onChips: vi.fn(),
    ...overrides,
  }
}

async function renderOverview(fixture: ConsoleFixture, overrides: Partial<ScreenProps> = {}) {
  const props = screenProps(fixture, overrides)
  const view = render(<OverviewScreen {...props} />)
  await screen.findByRole('button', { name: /Verified items, lifecycle status, count 1/ })
  return { props, view }
}

function pressChord(letter: string): void {
  fireEvent.keyDown(window, { key: 'g' })
  fireEvent.keyDown(window, { key: letter })
}

describe('the overview dashboard (real in-process handler)', () => {
  let fixture: ConsoleFixture

  beforeAll(async () => {
    fixture = await bootConsole({ build: true, afterBuild: seedOverview })
  }, 120000)

  afterAll(() => {
    fixture?.cleanup()
  })

  it('shows real counts only, each labelled by its vocabulary, with excepted-beside-done', async () => {
    await renderOverview(fixture)
    const text = document.body.textContent ?? ''

    // Lifecycle vocabulary, counted over the 6 seeded items.
    expect(
      screen.getByRole('button', { name: /Unassessed items, lifecycle status, count 3/ }),
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: /In review items, lifecycle status, count 2/ }),
    ).toBeVisible()
    const verified = screen.getByRole('button', {
      name: /Verified items, lifecycle status, count 1/,
    })
    expect(verified).toBeVisible()
    expect(verified.textContent).toContain('Excepted-but-done: 1')

    // Board vocabulary in its own slots: blocked is 1 here, never the
    // lifecycle in-review number 2 above.
    expect(
      screen.getByRole('button', { name: /Blocked cards, board column, count 1/ }),
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: /Being checked cards, board column, count 1/ }),
    ).toBeVisible()
    expect(screen.getByRole('button', { name: /Done cards, board column, count 1/ })).toBeVisible()
    expect(
      screen.getByRole('button', { name: /Waiting cards, board column, count 3/ }),
    ).toBeVisible()
    expect(text).toContain('never shares a slot with a board column')

    // The other vocabularies, each named as its own.
    expect(
      screen.getByRole('button', { name: /Assigned entries, queue state, count 1/ }),
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: /Ready entries, queue state, count 2/ }),
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: /Done entries, checklist entry status, count 1/ }),
    ).toBeVisible()
    expect(text).toContain('1 of 3')
    expect(
      screen.getByRole('button', { name: /Pending proposals, proposal decision, count 2/ }),
    ).toBeVisible()
    expect(screen.getByRole('button', { name: /Jobs in total, job state, count 2/ })).toBeVisible()
    expect(
      screen.getByRole('button', { name: /All synced tickets, ticket state, count 6/ }),
    ).toBeVisible()
    expect(
      screen.getByRole('button', { name: /Not linked tickets, ticket state, count 5/ }),
    ).toBeVisible()

    // Flows has no count source in /api/counts: honest absence, no number.
    expect(text).toMatch(/Flows[^\n]*no count source/i)
    expect(screen.getByRole('button', { name: /Flows, not counted yet/ })).toBeVisible()

    // As-of labelling from the counts read itself.
    expect(text).toMatch(/Counts read at \d{4}-\d{2}-\d{2}T/)
    expect(text).toContain('derived without ticket facts')
  }, 60000)

  it('lists what needs the owner, from work-view derivations, each opening its proof detail', async () => {
    const { props } = await renderOverview(fixture)
    const panel = screen.getByRole('region', { name: /Needs you/ })
    expect(within(panel).getByRole('button', { name: /F-002/ })).toBeVisible()
    expect(within(panel).getByRole('button', { name: /F-003/ })).toBeVisible()
    expect(within(panel).getByRole('button', { name: /F-004/ })).toBeVisible()
    expect(within(panel).getByRole('button', { name: /F-005/ })).toBeVisible()
    expect(within(panel).queryByRole('button', { name: /F-001/ })).toBeNull()
    expect(within(panel).queryByRole('button', { name: /F-006/ })).toBeNull()
    expect(panel.textContent).toContain('owner confirmation is missing')
    expect(panel.textContent).toContain('note-1')

    fireEvent.click(within(panel).getByRole('button', { name: /F-003/ }))
    expect(props.onOpenProof).toHaveBeenCalledWith('F-003')
    fireEvent.click(within(panel).getByRole('button', { name: /F-004/ }))
    expect(props.onOpenProof).toHaveBeenCalledWith('F-004')
  }, 60000)

  it('links every tile into the screen it counts', async () => {
    const { props } = await renderOverview(fixture)
    const onNavigate = props.onNavigate as ReturnType<typeof vi.fn>
    fireEvent.click(screen.getByRole('button', { name: /Blocked cards, board column/ }))
    expect(onNavigate).toHaveBeenCalledWith('board')
    fireEvent.click(screen.getByRole('button', { name: /Verified items, lifecycle status/ }))
    expect(onNavigate).toHaveBeenCalledWith('items')
    fireEvent.click(screen.getByRole('button', { name: /Assigned entries, queue state/ }))
    expect(onNavigate).toHaveBeenCalledWith('items')
    fireEvent.click(screen.getByRole('button', { name: /Done entries, checklist entry status/ }))
    expect(onNavigate).toHaveBeenCalledWith('checklist')
    fireEvent.click(screen.getByRole('button', { name: /Pending proposals, proposal decision/ }))
    expect(onNavigate).toHaveBeenCalledWith('review')
    fireEvent.click(screen.getByRole('button', { name: /Jobs in total, job state/ }))
    expect(onNavigate).toHaveBeenCalledWith('runs')
    fireEvent.click(screen.getByRole('button', { name: /All synced tickets, ticket state/ }))
    expect(onNavigate).toHaveBeenCalledWith('tickets')
    fireEvent.click(screen.getByRole('button', { name: /Graph nodes/ }))
    expect(onNavigate).toHaveBeenCalledWith('map')
    fireEvent.click(screen.getByRole('button', { name: /Flows, not counted yet/ }))
    expect(onNavigate).toHaveBeenCalledWith('flows')
  }, 60000)

  it('walks tile and needs-you links into the real screens in the full console', async () => {
    renderConsole(fixture)
    const blocked = await screen.findByRole('button', {
      name: /Blocked cards, board column, count 1/,
    })
    fireEvent.click(blocked)
    expect(await screen.findByRole('heading', { level: 1, name: 'Board' })).toBeVisible()

    pressChord('o')
    const pending = await screen.findByRole('button', {
      name: /Pending proposals, proposal decision, count 2/,
    })
    fireEvent.click(pending)
    expect(await screen.findByRole('heading', { level: 1, name: 'Review' })).toBeVisible()

    pressChord('o')
    const needsF002 = await screen.findByRole('button', { name: /F-002/ })
    fireEvent.click(needsF002)
    await waitFor(() =>
      expect(
        screen.getByRole('heading', { level: 1, name: /Proof record for F-002/ }),
      ).toBeVisible(),
    )
  }, 120000)

  it('shows first-run naming what fills each slot, with the one build action', async () => {
    const startBuild = vi.fn()
    const view = render(
      <OverviewScreen
        {...screenProps(fixture, { status: statusReport({ build: null }), startBuild })}
      />,
    )
    expect(await screen.findByRole('heading', { name: 'No port data yet' })).toBeVisible()
    const text = document.body.textContent ?? ''
    for (const slot of [
      'Lifecycle status',
      'Board column',
      'Queue',
      'Checklist',
      'Job state',
      'Synced tickets',
      'Proposal',
      'Graph nodes',
      'Flows',
      'Scope chart',
      'Burn chart',
    ]) {
      expect(text, slot).toContain(slot)
    }
    expect(within(view.container).getAllByRole('button')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Build the graph' }))
    expect(startBuild).toHaveBeenCalledTimes(1)
  }, 60000)

  it('shows skeleton count cards while the first read is in flight', async () => {
    const slow = await bootConsole({ latencyMs: 400, build: true, afterBuild: seedOverview })
    try {
      render(<OverviewScreen {...screenProps(slow)} />)
      expect(screen.getByRole('status', { name: /loading overview counts/i })).toBeVisible()
      await screen.findByRole('button', { name: /Verified items, lifecycle status, count 1/ })
    } finally {
      slow.cleanup()
    }
  }, 120000)

  it('shows counts absent rather than invented when the read fails, then recovers on retry', async () => {
    fixture.setOffline(true)
    try {
      render(<OverviewScreen {...screenProps(fixture)} />)
      const panel = await screen.findByRole('region', { name: /did not load/i })
      expect(panel.textContent).toContain('Retry loading')
      expect(screen.queryByRole('button', { name: /Verified items, lifecycle status/ })).toBeNull()
      fixture.setOffline(false)
      fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }))
      await screen.findByRole('button', { name: /Verified items, lifecycle status, count 1/ })
    } finally {
      fixture.setOffline(false)
    }
  }, 60000)

  it('labels stale counts with their last read and a refresh that re-reads', async () => {
    await renderOverview(fixture, { status: statusReport({ stale: true }) })
    const banner = await screen.findByRole('region', { name: /Counts may be stale/ })
    expect(banner.textContent).toMatch(/last read at \d{4}-\d{2}-\d{2}T/)
    expect(banner.textContent).toContain('Refresh counts')
    fireEvent.click(within(banner).getByRole('button', { name: 'Refresh counts' }))
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Verified items, lifecycle status, count 1/ }),
      ).toBeVisible(),
    )
  }, 60000)
  it('shows scope history from recorded queue events, burn first-run, definitions on focus, and stale wording', async () => {
    const { props } = await renderOverview(fixture, {
      status: statusReport({ stale: true }),
    })
    const scope = await screen.findByRole('region', { name: 'Scope chart' })
    expect(scope.textContent).toContain('leaf items only')
    expect(scope.textContent).toContain('As of 2026-12-13T00:00:00.000Z')
    expect(scope.textContent).toContain('graph is stale')
    // The seeded queue events put F-001 in progress and F-002 waiting at one time.
    expect(
      within(scope).getByRole('img', {
        name: /Last point: Waiting 1, In progress 1, Being checked 0, Blocked 0, Done 0/,
      }),
    ).toBeVisible()
    expect(within(scope).getByText('In progress: 1')).toBeVisible()
    const table = within(scope).getByRole('table', { name: /Scope chart data/ })
    expect(table.textContent).toContain('2026-12-13T00:00:00.000Z')

    // The definition takes keyboard focus and carries its title for hover or focus.
    const definition = within(scope)
      .getAllByText(/Done counts only items whose proof record/)
      .find((element) => element.getAttribute('tabindex') === '0')
    expect(definition).toBeDefined()
    if (definition === undefined) throw new Error('scope definition line not found')
    expect(definition).toHaveAttribute(
      'title',
      expect.stringContaining('linked, planned or checked items are not done'),
    )
    expect(definition).toHaveAttribute('tabindex', '0')
    definition.focus()
    expect(document.activeElement).toBe(definition)

    // No swarm or porting run is recorded, so burn shows first-run, never an empty axis.
    const burn = screen.getByRole('region', { name: 'Burn chart' })
    expect(within(burn).getByRole('heading', { name: 'No burn history yet' })).toBeVisible()
    expect(within(burn).queryByRole('img')).toBeNull()
    expect(within(burn).getByText(/cost observability only/)).toBeVisible()
    // The burn definition and population name porting runs beside swarm runs (ticket 163).
    expect(within(burn).getByText(/token spend per run over time/)).toBeVisible()
    expect(burn.textContent).toContain('swarm and porting runs with recorded token usage')
    fireEvent.click(within(burn).getByRole('button', { name: 'Open Runs' }))
    expect(props.onNavigate).toHaveBeenCalledWith('runs')
  }, 60000)

  it('shows done and burn points from a seeded fixture event log through the real server', async () => {
    const seeded = await bootConsole({
      build: true,
      afterBuild: (workspace) => {
        const registryDir = workspace.registryDir
        savePortItem(registryDir, item({ id: 'F-001', title: 'Chart leaf' }))
        savePortItem(registryDir, item({ id: 'F-002', title: 'Chart parent' }))
        savePortItem(registryDir, item({ id: 'F-003', title: 'Chart child', parentId: 'F-002' }))
        const log = new EventLog(join(registryDir, 'events.jsonl'))
        log.append({
          kind: 'queue.enqueued',
          subjectId: 'F-001',
          actor: 'owner',
          time: '2026-12-01T00:00:00.000Z',
        })
        log.append({
          kind: 'board.returned',
          subjectId: 'F-001',
          actor: 'agent-a',
          time: '2026-12-02T00:00:00.000Z',
          after: { failedChecks: [], exceptions: 0 },
        })
        log.append({
          kind: 'board.doneConfirmed',
          subjectId: 'F-001',
          actor: 'owner',
          time: '2026-12-03T00:00:00.000Z',
        })
        log.append({
          kind: 'board.doneConfirmed',
          subjectId: 'F-003',
          actor: 'owner',
          time: '2026-12-04T00:00:00.000Z',
        })
        log.append({
          kind: 'run.finished',
          subjectId: 'run-chart',
          actor: 'swarm',
          time: '2026-12-05T00:00:00.000Z',
          tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 42 },
        })
        // Porting spend joins the same burn series under its payload run id (ticket 163).
        log.append({
          kind: 'porting.finished',
          subjectId: 'F-001',
          actor: 'agent-a',
          time: '2026-12-06T00:00:00.000Z',
          after: {
            runId: 'run-port-chart',
            runner: 'claude',
            model: 'test-model',
            tokens: 7,
            outcome: 'succeeded',
          },
          tokens: { input: 4, output: 3, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 7 },
        })
      },
    })
    try {
      render(<OverviewScreen {...screenProps(seeded)} />)
      const scope = await screen.findByRole('region', { name: 'Scope chart' })
      // F-001 and its leaf child F-003 are both confirmed; parent F-002 never counts.
      expect(await within(scope).findByRole('img', { name: /Done 2/ })).toBeVisible()
      const scopeTable = within(scope).getByRole('table', { name: /Scope chart data/ })
      expect(scopeTable.textContent).toContain('2026-12-03T00:00:00.000Z')
      const burn = screen.getByRole('region', { name: 'Burn chart' })
      expect(await within(burn).findByRole('img', { name: /Burn chart, 2 runs/ })).toBeVisible()
      expect(
        within(burn).getByRole('img', { name: /Last run run-port-chart used 7 tokens/ }),
      ).toBeVisible()
      const burnTable = within(burn).getByRole('table', { name: /Burn chart data/ })
      expect(burnTable.textContent).toContain('run-chart')
      expect(burnTable.textContent).toContain('42')
      expect(burnTable.textContent).toContain('run-port-chart')
      expect(burnTable.textContent).toContain('7')
      expect(burn.textContent).toContain('As of 2026-12-06T00:00:00.000Z')
    } finally {
      seeded.cleanup()
    }
  }, 120000)

  it('shows a chart error with retry, then recovers, when the charts read fails', async () => {
    fixture.setOffline(true)
    try {
      render(
        <OverviewCharts api={fixture.api} stale={false} graphVersion={0} onNavigate={vi.fn()} />,
      )
      const panel = await screen.findByRole('region', {
        name: /scope and burn charts did not load/i,
      })
      expect(panel.textContent).toContain('Retry loading')
      expect(screen.queryByRole('region', { name: 'Scope chart' })).toBeNull()
      fixture.setOffline(false)
      fireEvent.click(within(panel).getByRole('button', { name: 'Retry loading' }))
      expect(await screen.findByRole('region', { name: 'Scope chart' })).toBeVisible()
    } finally {
      fixture.setOffline(false)
    }
  }, 60000)
})
