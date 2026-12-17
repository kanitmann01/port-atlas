// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventLog } from '../../../src/core/events/log.ts'
import { savePortItem } from '../../../src/core/registry/items.ts'
import { writeProposalFixture } from '../../../src/core/review/fixture.test-utils.ts'
import type { Workspace } from '../../../src/core/workspace/config.ts'
import type { PortItem } from '../../../src/shared/contracts.ts'
import type { StatusReport } from '../api/types.ts'
import type { ScreenProps } from '../shell/screen-props.ts'
import { type BootOptions, bootConsole, type ConsoleFixture } from '../test/harness.tsx'
import { ReviewScreen } from './ReviewScreen.tsx'

configure({ asyncUtilTimeout: 5000 })

const ISO = '2026-12-13T00:00:00.000Z'
const RUN = 'run-20261211T100000Z-aaaa'
const KEY1 = `${RUN}/P-001`
const KEY2 = `${RUN}/P-002`
const KEY3 = `${RUN}/P-003`
const KEY4 = `${RUN}/P-004`
const KEY5 = `${RUN}/P-005`

afterEach(cleanup)

function featureProposal(workspace: Workspace, id: string, title: string): void {
  writeProposalFixture(workspace.cacheDir, {
    runId: RUN,
    id,
    kind: 'feature',
    createdAt: '2026-12-11T10:00:00.000Z',
    title,
    confidence: 0.8,
  })
}

function advisorProposal(workspace: Workspace, itemId: string): void {
  const dir = join(workspace.cacheDir, 'proposals', 'advisor', RUN)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'P-001.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        id: 'P-001',
        runId: RUN,
        kind: 'advisor',
        item: itemId,
        title: 'Watch the zoom path',
        module: 'agent-desk:Module/zoom',
        slice: 'advisor:agent-desk:Area/(root)',
        notes: [
          { id: 'note-1', text: 'watch the pan race' },
          { id: 'note-2', text: 'resize drops state' },
        ],
        sourceEvidence: ['agent-desk:File/zoom.py'],
        rationale: 'The zoom path looks tangled.',
        quotedExcerpts: ['def zoom():\n    pass\n'],
        decision: 'pending',
        createdAt: '2026-12-11T10:00:00.000Z',
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
}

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

function seedQueue(workspace: Workspace): void {
  featureProposal(workspace, 'P-001', 'Ask panel')
  featureProposal(workspace, 'P-002', 'Second panel')
  featureProposal(workspace, 'P-003', 'Third panel')
  featureProposal(workspace, 'P-004', 'Fourth panel')
  writeProposalFixture(workspace.cacheDir, {
    runId: RUN,
    id: 'P-005',
    kind: 'ontology',
    createdAt: '2026-12-11T10:00:00.000Z',
    types: [{ name: 'Screen', definition: 'A product surface' }],
    relations: [],
  })
  savePortItem(
    workspace.registryDir,
    item({
      id: 'F-003',
      title: 'Pan and zoom',
      criteria: {
        revision: 1,
        entries: [
          {
            id: 'zoom-follows-pointer',
            tier: 'tier2',
            currentBehaviour: 'Zoom centres on the canvas centre',
            expectedBehaviour: 'Zoom centres on the pointer',
            evidence: ['agent-desk:File/zoom.py'],
          },
        ],
        advisorNotes: [
          { id: 'note-1', text: 'watch pan' },
          {
            id: 'note-2',
            text: 'watch resize',
            disposition: { kind: 'waived', by: 'owner', at: ISO, reason: 'covered' },
          },
        ],
      },
    }),
  )
}

async function boot(
  seed: (workspace: Workspace) => void,
  options: BootOptions = {},
): Promise<ConsoleFixture> {
  return bootConsole({ afterBuild: seed, ...options })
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
    destination: 'review',
    onNavigate: vi.fn(),
    density: 'default',
    onSummary: vi.fn(),
    onChips: vi.fn(),
    ...overrides,
  }
}

function renderReview(fixture: ConsoleFixture, overrides: Partial<ScreenProps> = {}) {
  const onOpenProof = vi.fn()
  const result = render(<ReviewScreen {...screenProps(fixture, { onOpenProof, ...overrides })} />)
  return { ...result, onOpenProof }
}

function eventKinds(fixture: ConsoleFixture): string[] {
  return new EventLog(join(fixture.workspace.registryDir, 'events.jsonl'))
    .read()
    .map((event) => event.kind)
}

describe('the review screen (real in-process handler)', () => {
  it('shows evidence before decisions, walks all six actions, and persists across re-reads', async () => {
    const fixture = await boot(seedQueue)
    try {
      const { onOpenProof } = renderReview(fixture)
      expect(await screen.findByText('Ask panel')).toBeVisible()

      // Evidence before the first decision action, provenance in words.
      expect(screen.getAllByText(/AI proposed/).length).toBeGreaterThan(0)
      expect(screen.getAllByText(/The slice shows one window/).length).toBeGreaterThan(0)
      const excerpt = screen.getAllByText(/class App:/)[0] as HTMLElement
      const acceptFirst = screen.getByRole('button', { name: `Accept proposal ${KEY1}` })
      expect(
        excerpt.compareDocumentPosition(acceptFirst) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
      expect(screen.getByText(/Feature 4/)).toBeVisible()
      expect(screen.getByText(/Ontology 1/)).toBeVisible()

      // The advisor index enriches the gate-blocking note and routes to proof detail.
      // Its copy names the attach-on-accept Review does since ticket 162 (ticket 169).
      expect(screen.getByText(/attaches its notes to the item/)).toBeVisible()
      expect(screen.getByText(/criteria when criteria already exist/)).toBeVisible()
      expect(screen.queryByText(/takes no criteria action/)).toBeNull()
      expect(screen.getByText(/watch pan/)).toBeVisible()
      expect(screen.getByText(/Disposition: pending/)).toBeVisible()
      expect(screen.queryByText(/watch resize/)).toBeNull()
      expect(
        screen.queryByRole('button', { name: /Waive advisor|Convert advisor|Approve criteria/ }),
      ).toBeNull()
      fireEvent.click(
        screen.getByRole('button', { name: 'Open proof detail criteria for F-003 note note-1' }),
      )
      expect(onOpenProof).toHaveBeenCalledWith('F-003')

      // Edit a feature proposal before deciding: the title persists.
      fireEvent.click(screen.getByRole('button', { name: `Edit proposal ${KEY1}` }))
      fireEvent.change(screen.getByLabelText(`Title for proposal ${KEY1}`), {
        target: { value: 'Renamed panel' },
      })
      fireEvent.change(screen.getByLabelText(`Note for proposal ${KEY1}`), {
        target: { value: 'Only the main window' },
      })
      fireEvent.click(screen.getByRole('button', { name: `Save edit for proposal ${KEY1}` }))
      expect(await screen.findByText('Renamed panel')).toBeVisible()
      expect((await fixture.api.reviewQueue()).items.map((item) => item.title)).toContain(
        'Renamed panel',
      )

      // A duplicate without a named target is refused locally, text preserved.
      fireEvent.click(screen.getByRole('button', { name: `Mark proposal ${KEY2} as duplicate` }))
      expect(await screen.findByText(/names the proposal it duplicates/)).toBeVisible()

      // Duplicate P-002 of P-003, then reject P-003 and snooze P-004.
      fireEvent.change(screen.getByLabelText(`Duplicate target for proposal ${KEY2}`), {
        target: { value: KEY3 },
      })
      fireEvent.click(screen.getByRole('button', { name: `Mark proposal ${KEY2} as duplicate` }))
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: `Accept proposal ${KEY2}` })).toBeNull(),
      )
      fireEvent.click(screen.getByRole('button', { name: `Reject proposal ${KEY3}` }))
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: `Accept proposal ${KEY3}` })).toBeNull(),
      )
      fireEvent.click(screen.getByRole('button', { name: `Snooze proposal ${KEY4}` }))
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: `Accept proposal ${KEY4}` })).toBeNull(),
      )

      // Edit the ontology note, accept it, then exercise the named-filter empty.
      fireEvent.click(screen.getByRole('button', { name: `Edit proposal ${KEY5}` }))
      fireEvent.change(screen.getByLabelText(`Note for proposal ${KEY5}`), {
        target: { value: 'Only the main window type' },
      })
      fireEvent.click(screen.getByRole('button', { name: `Save edit for proposal ${KEY5}` }))
      fireEvent.click(screen.getByRole('button', { name: `Accept proposal ${KEY5}` }))
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: `Accept proposal ${KEY5}` })).toBeNull(),
      )
      expect(screen.queryByText(`Note for proposal ${KEY5}`)).toBeNull()

      // Accept the renamed feature: the decided empty names the count.
      fireEvent.click(screen.getByRole('button', { name: `Accept proposal ${KEY1}` }))
      expect(await screen.findByText('No undecided proposals')).toBeVisible()
      expect(screen.getByText(/5 decided/)).toBeVisible()
      // The fixture entries record no discovered features, so the notice
      // stays free of a feature claim here; the mined-accept test below
      // covers the DF-001 wording.

      const queue = await fixture.api.reviewQueue()
      expect(queue.total).toBe(0)
      expect(queue.decidedCount).toBe(5)
      const kinds = eventKinds(fixture)
      expect(kinds).toContain('review.accepted')
      expect(kinds).toContain('review.rejected')
      expect(kinds).toContain('review.duplicate')
      expect(kinds).toContain('review.snoozed')
      expect(kinds).toContain('review.edited')
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('names the discovered feature an accepted mined proposal recorded (ticket 147)', async () => {
    const fixture = await boot((workspace) => {
      writeProposalFixture(workspace.cacheDir, {
        runId: RUN,
        id: 'P-001',
        kind: 'feature',
        createdAt: '2026-12-11T10:00:00.000Z',
        title: 'Mined panel',
        content: {
          entries: [
            {
              tier: 'tier2',
              title: 'Fetch inbox',
              area: 'inbox',
              sourceNodeIds: ['agent-desk:Symbol/fetchInbox()'],
              evidence: ['agent-desk:src/multi.ts:1'],
              confidence: 0.9,
            },
          ],
        },
      })
    })
    try {
      renderReview(fixture)
      expect(await screen.findByText('Mined panel')).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: `Accept proposal ${KEY1}` }))
      expect(
        await screen.findByText(
          /Recorded discovered feature DF-001\. Accepting features creates no port items and no board entries; migration units are derived when you select what moves\./,
        ),
      ).toBeVisible()
      expect((await fixture.api.items()).map((entry) => entry.itemId)).toEqual([])
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('names the advisor notes an accepted advisor proposal attached to criteria (ticket 162)', async () => {
    const fixture = await boot((workspace) => {
      advisorProposal(workspace, 'F-012')
      savePortItem(
        workspace.registryDir,
        item({
          id: 'F-012',
          title: 'Pan and zoom',
          criteria: {
            revision: 1,
            entries: [
              {
                id: 'zoom-follows-pointer',
                tier: 'tier2',
                currentBehaviour: 'Zoom centres on the canvas centre',
                expectedBehaviour: 'Zoom centres on the pointer',
                evidence: ['agent-desk:File/zoom.py'],
              },
            ],
            advisorNotes: [],
          },
        }),
      )
    })
    try {
      renderReview(fixture)
      expect(await screen.findByText('Watch the zoom path')).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: `Accept proposal ${KEY1}` }))
      expect(await screen.findByText(/Attached 2 advisor notes to F-012 criteria\./)).toBeVisible()
      expect(eventKinds(fixture)).toContain('criteria.advisorNotesAttached')
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('renders a criteria-draft proposal and accepts it as an unapproved draft (ticket 203)', async () => {
    const fixture = await boot((workspace) => {
      savePortItem(
        workspace.registryDir,
        item({ id: 'F-001', title: 'Hello capability', area: 'greeting' }),
      )
      writeProposalFixture(workspace.cacheDir, {
        runId: RUN,
        id: 'P-001',
        kind: 'criteria',
        createdAt: '2026-12-11T10:00:00.000Z',
        item: 'F-001',
        title: 'Criteria draft for F-001',
        entries: [
          {
            id: 'criterion-1',
            tier: 'tier2',
            currentBehaviour: 'hello returns hi plus the name',
            expectedBehaviour: 'hello returns hi plus the name',
            evidence: ['src/app.py:1'],
          },
        ],
      })
    })
    try {
      renderReview(fixture)
      expect(await screen.findByText('Criteria draft for F-001')).toBeVisible()
      expect(screen.getAllByText('Item F-001').length).toBeGreaterThan(0)
      expect(
        screen.getByText(
          'Criterion criterion-1 (tier2): current hello returns hi plus the name; expected hello returns hi plus the name; evidence src/app.py:1',
        ),
      ).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: `Accept proposal ${KEY1}` }))
      expect(
        await screen.findByText(
          /Saved criteria entries as draft revision 1 on F-001: no criteria was approved, no advisor note was converted, and no porting started; approve the criteria revision on the proof detail\./,
        ),
      ).toBeVisible()
      const saved = JSON.parse(
        readFileSync(join(fixture.workspace.registryDir, 'items', 'F-001.json'), 'utf8'),
      ) as { criteria: { revision: number; approval?: unknown; entries: Array<{ id: string }> } }
      expect(saved.criteria.revision).toBe(1)
      expect(saved.criteria.entries.map((entry) => entry.id)).toEqual(['criterion-1'])
      expect(saved.criteria.approval).toBeUndefined()
      expect(eventKinds(fixture)).toContain('criteria.drafted')
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('says to draft criteria first when an accepted advisor proposal has nothing to attach to (ticket 162)', async () => {
    const fixture = await boot((workspace) => {
      advisorProposal(workspace, 'F-012')
      savePortItem(workspace.registryDir, item({ id: 'F-012', title: 'Pan and zoom' }))
    })
    try {
      renderReview(fixture)
      expect(await screen.findByText('Watch the zoom path')).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: `Accept proposal ${KEY1}` }))
      expect(
        await screen.findByText(
          /Advisor notes were not attached because F-012 has no criteria yet: draft criteria first, then attach from proof detail\./,
        ),
      ).toBeVisible()
      expect(eventKinds(fixture)).not.toContain('criteria.advisorNotesAttached')
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows the named-filter empty when the chosen kind has no undecided proposals', async () => {
    const fixture = await boot((workspace) => {
      featureProposal(workspace, 'P-001', 'Ask panel')
      writeProposalFixture(workspace.cacheDir, {
        runId: RUN,
        id: 'P-002',
        kind: 'flow',
        createdAt: '2026-12-11T10:00:00.000Z',
        title: 'Flow panel',
        content: { summary: 'a flow' },
      })
    })
    try {
      renderReview(fixture)
      await screen.findByText('Ask panel')
      // Snooze the only flow proposal through the screen, then filter to Flow:
      // the option disappears with it, so instead filter Flow first, decide
      // it, and the still-active filter names itself in the empty state.
      fireEvent.change(screen.getByLabelText('Proposal kind'), { target: { value: 'flow' } })
      expect(screen.getByText('Flow panel')).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: `Snooze proposal ${RUN}/P-002` }))
      expect(await screen.findByText(/No Flow proposals match this filter/)).toBeVisible()
      expect(screen.getByText(/Kind filter: Flow/)).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
      expect(await screen.findByText('Ask panel')).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows first-run when there are no proposals and no pending notes', async () => {
    const fixture = await boot(() => undefined)
    try {
      renderReview(fixture)
      expect(await screen.findByText('Nothing to review yet')).toBeVisible()
      expect(screen.getByText(/No pending advisor notes/)).toBeVisible()
      // Built (per the status props) with no items: the honest sentence names it.
      expect(
        await screen.findByText(/building or rebuilding the graph does not create them/),
      ).toBeVisible()
      expect(screen.getByText(/no port items exist yet/)).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Re-read the queue' }))
      expect(await screen.findByText('Nothing to review yet')).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows skeleton rows while loading, then the queue', async () => {
    const fixture = await boot((workspace) => featureProposal(workspace, 'P-001', 'Ask panel'), {
      latencyMs: 800,
    })
    try {
      renderReview(fixture)
      expect(screen.getByRole('status', { name: 'Loading the review queue' })).toBeVisible()
      expect(await screen.findByText('Ask panel')).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows an error with retry, and preserves undecided proposals when a re-read fails', async () => {
    const fixture = await boot((workspace) => featureProposal(workspace, 'P-001', 'Ask panel'))
    try {
      fixture.setOffline(true)
      renderReview(fixture)
      expect(await screen.findByText('The review queue did not load')).toBeVisible()
      fixture.setOffline(false)
      fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }))
      expect(await screen.findByText('Ask panel')).toBeVisible()

      fixture.setOffline(true)
      fireEvent.click(screen.getByRole('button', { name: 'Re-read queue' }))
      expect(
        await screen.findByText(/The undecided proposals on screen are preserved/),
      ).toBeVisible()
      expect(screen.getByText('Ask panel')).toBeVisible()
      fixture.setOffline(false)
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('prompts a re-read before deciding while stale, then enables decisions', async () => {
    const fixture = await boot((workspace) => featureProposal(workspace, 'P-001', 'Ask panel'))
    try {
      renderReview(fixture, { status: statusReport({ stale: true }) })
      expect(await screen.findByText('Ask panel')).toBeVisible()
      expect(
        screen.getByText(/Re-read the queue before\s+deciding: decision actions stay disabled/),
      ).toBeVisible()
      expect(screen.getByRole('button', { name: `Accept proposal ${KEY1}` })).toBeDisabled()
      fireEvent.click(screen.getByRole('button', { name: 'Re-read queue before deciding' }))
      await waitFor(() =>
        expect(screen.getByRole('button', { name: `Accept proposal ${KEY1}` })).toBeEnabled(),
      )
      expect(screen.queryByText(/decision actions stay disabled/)).toBeNull()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('refuses a conflicting decide and a late edit with the anatomy, preserving typed text', async () => {
    const fixture = await boot((workspace) => featureProposal(workspace, 'P-001', 'Ask panel'))
    try {
      renderReview(fixture)
      await screen.findByText('Ask panel')
      // The owner decides it elsewhere first; this screen still holds the read.
      await fixture.api.decideProposal(KEY1, { action: 'accept' })

      fireEvent.click(screen.getByRole('button', { name: `Reject proposal ${KEY1}` }))
      expect(await screen.findByText('ATLAS_PROPOSAL_DECIDED')).toBeVisible()
      expect(
        screen.getByText(/Preserved: the existing decision \(accepted\) is unchanged/),
      ).toBeVisible()

      fireEvent.click(screen.getByRole('button', { name: `Edit proposal ${KEY1}` }))
      const note = screen.getByLabelText(`Note for proposal ${KEY1}`)
      fireEvent.change(note, { target: { value: 'typed note survives refusal' } })
      fireEvent.click(screen.getByRole('button', { name: `Save edit for proposal ${KEY1}` }))
      await waitFor(() =>
        expect(screen.getAllByText('ATLAS_PROPOSAL_DECIDED').length).toBeGreaterThan(0),
      )
      expect(screen.getByLabelText(`Note for proposal ${KEY1}`)).toHaveValue(
        'typed note survives refusal',
      )
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('completes an incomplete recorded decision from the screen with no second event', async () => {
    const fixture = await boot((workspace) => {
      writeProposalFixture(workspace.cacheDir, {
        runId: RUN,
        id: 'P-001',
        kind: 'ontology',
        createdAt: '2026-12-11T10:00:00.000Z',
        types: [{ name: 'Screen', definition: 'A product surface' }],
        relations: [],
      })
      new EventLog(join(workspace.registryDir, 'events.jsonl')).append({
        kind: 'review.accepted',
        subjectId: KEY1,
        actor: 'owner',
        before: { decision: 'pending' },
        after: { decision: 'accepted', decidedAt: ISO, decidedBy: 'owner' },
        time: ISO,
      })
    })
    try {
      renderReview(fixture)
      expect(await screen.findByText('Incomplete recorded decisions')).toBeVisible()
      expect(screen.getByText(/Missing: ontology, proposal/)).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: `Complete decision for ${KEY1}` }))
      expect(await screen.findByText(/No second event was written/)).toBeVisible()
      await waitFor(() => expect(screen.queryByText('Incomplete recorded decisions')).toBeNull())
      expect(eventKinds(fixture)).toEqual(['review.accepted'])
      expect(await screen.findByText('No undecided proposals')).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows source against target for a mapping proposal and keeps a rejection reason (ticket #18)', async () => {
    const key = 'run-map18/P-001'
    const fixture = await boot((workspace) => {
      savePortItem(workspace.registryDir, item({ id: 'F-001', title: 'Ask panel' }))
      writeProposalFixture(workspace.cacheDir, {
        runId: 'run-map18',
        id: 'P-001',
        kind: 'ports_to',
        createdAt: '2026-12-11T10:00:00.000Z',
        item: 'F-001',
        title: 'Cross-mapping for F-001',
        content: {
          itemId: 'F-001',
          conformance: [
            {
              tier: 'tier1',
              outcome: 'excepted',
              sourcePointer: 'agent-desk:Screen/main',
              targetPointer: 'nexuus-bot:Screen/main',
              evidence: ['agent-desk:Screen/main'],
            },
          ],
          exceptions: [
            {
              tier: 'tier1',
              sourceBehaviour: 'old opens a modal dialog',
              targetDifference: 'new opens a panel',
              reason: 'the shell has no dialog host',
            },
          ],
          trackedBy: [{ number: 261, kind: 'pr' }],
          flows: [
            {
              id: 'sign-in',
              name: 'Sign in',
              steps: [
                {
                  index: 1,
                  text: 'Open the sign-in screen',
                  evidence: {
                    repository: 'agent-desk',
                    path: 'docs/PRD.md',
                    startLine: 3,
                    endLine: 5,
                  },
                },
              ],
            },
          ],
        },
      })
    })
    try {
      renderReview(fixture)
      expect(await screen.findByText('Cross-mapping for F-001')).toBeVisible()
      // Source on the left, target on the right, before any decision action.
      expect(screen.getByText(/Source \(old item F-001\)/)).toBeVisible()
      expect(screen.getByText(/Target \(new item\)/)).toBeVisible()
      expect(screen.getAllByText(/agent-desk:Screen\/main/).length).toBeGreaterThan(0)
      expect(screen.getAllByText(/nexuus-bot:Screen\/main/).length).toBeGreaterThan(0)
      expect(screen.getByText(/old opens a modal dialog to new opens a panel/)).toBeVisible()
      expect(screen.getByText(/approves no exception, and nothing is marked Done/)).toBeVisible()
      expect(screen.getByText(new RegExp(`Tracked-by hint: pr #${261}`))).toBeVisible()
      expect(screen.getByText(/Proposed flow: Sign in/)).toBeVisible()

      fireEvent.change(screen.getByLabelText(`Rejection reason for proposal ${key} (optional)`), {
        target: { value: 'wrong tier split' },
      })
      fireEvent.click(screen.getByRole('button', { name: `Reject proposal ${key}` }))
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: `Accept proposal ${key}` })).toBeNull(),
      )
      const kept = JSON.parse(
        readFileSync(
          join(fixture.workspace.cacheDir, 'proposals', 'ports_to', 'run-map18', 'P-001.json'),
          'utf8',
        ),
      ) as { decision: string; note?: string }
      expect(kept.decision).toBe('rejected')
      expect(kept.note).toBe('wrong tier split')
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows distinct D35 outcomes and labels a legacy extraction-gap mapping outcome honestly', async () => {
    const fixture = await boot((workspace) => {
      savePortItem(workspace.registryDir, item({ id: 'F-001', title: 'Ask panel' }))
      writeProposalFixture(workspace.cacheDir, {
        runId: 'run-map197',
        id: 'P-001',
        kind: 'ports_to',
        createdAt: '2026-12-11T10:00:00.000Z',
        item: 'F-001',
        title: 'Cross-mapping for F-001',
        content: {
          itemId: 'F-001',
          conformance: [
            {
              tier: 'tier0',
              outcome: 'excepted',
              sourcePointer: 'agent-desk:File/parser.py',
              targetPointer: 'nexuus-bot:File/parser.ts',
              evidence: ['agent-desk:File/parser.py'],
            },
            {
              tier: 'tier1',
              outcome: 'mismatched',
              sourcePointer: 'agent-desk:Screen/main',
              targetPointer: 'nexuus-bot:Screen/other',
              evidence: ['agent-desk:Screen/main'],
            },
            {
              tier: 'tier2',
              outcome: 'extraction-unavailable',
              sourcePointer: 'agent-desk:Symbol/parse',
              evidence: ['agent-desk:Symbol/parse'],
              rationale: 'tier not present in source/target extraction',
            },
            {
              tier: 'tier3',
              outcome: 'genuinely-not-applicable',
              sourcePointer: 'agent-desk:File/parser.py',
              evidence: ['agent-desk:File/parser.py'],
              rationale: 'the parser holds no data points inside functions',
              inapplicability: {
                basis: 'no-data-point-layer',
                evidence: ['agent-desk:File/parser.py'],
              },
            },
          ],
          exceptions: [
            {
              tier: 'tier0',
              sourceBehaviour: 'source tier not extracted',
              targetDifference: 'target tier not extracted',
              reason: 'tier not present in source/target extraction',
            },
          ],
        },
      })
    })
    try {
      renderReview(fixture)
      expect(await screen.findByText('Cross-mapping for F-001')).toBeVisible()
      expect(screen.getAllByText(/legacy extraction gap/).length).toBeGreaterThan(0)
      expect(screen.getByText(/Legacy extraction gaps:/)).toBeVisible()
      expect(screen.getByText(/never reclassified/)).toBeVisible()
      expect(screen.getAllByText(/mismatched/).length).toBeGreaterThan(0)
      expect(screen.getAllByText(/extraction-unavailable/).length).toBeGreaterThan(0)
      expect(screen.getAllByText(/genuinely-not-applicable/).length).toBeGreaterThan(0)
      expect(
        screen.getAllByText(/Rationale: tier not present in source\/target extraction/).length,
      ).toBeGreaterThan(0)
      expect(
        screen.getAllByText(/Inapplicability: no-data-point-layer \(agent-desk:File\/parser.py\)/)
          .length,
      ).toBeGreaterThan(0)
      expect(screen.getAllByText(/no target pointer recorded/).length).toBeGreaterThan(0)
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('moves between proposal cards with the arrow keys and keeps focus visible', async () => {
    const fixture = await boot(seedQueue)
    try {
      renderReview(fixture)
      await screen.findByText('Ask panel')
      const first = document.querySelector<HTMLElement>(`[data-review-proposal="${KEY1}"]`)
      const second = document.querySelector<HTMLElement>(`[data-review-proposal="${KEY2}"]`)
      expect(first).not.toBeNull()
      expect(second).not.toBeNull()
      first?.focus()
      expect(document.activeElement).toBe(first)
      fireEvent.keyDown(first as HTMLElement, { key: 'ArrowDown' })
      expect(document.activeElement).toBe(second)
      const accept = screen.getByRole('button', { name: `Accept proposal ${KEY1}` }) as HTMLElement
      accept.focus()
      expect(document.activeElement).toBe(accept)
    } finally {
      fixture.cleanup()
    }
  }, 60000)
})
