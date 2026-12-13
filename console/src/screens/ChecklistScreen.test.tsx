// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { addChecklistEntry } from '../../../src/core/checklist/store.ts'
import { assignQueuedItem, enqueueItem } from '../../../src/core/queue/store.ts'
import { savePortItem } from '../../../src/core/registry/items.ts'
import type { Workspace } from '../../../src/core/workspace/config.ts'
import { createAtlasMcpServer } from '../../../src/mcp/server.ts'
import type { PortItem, ProofRecord } from '../../../src/shared/contracts.ts'
import type { StatusReport } from '../api/types.ts'
import type { ScreenProps } from '../shell/screen-props.ts'
import { bootConsole, type ConsoleFixture, installDomStubs } from '../test/harness.tsx'
import { ChecklistBrowser } from './ChecklistBrowser.tsx'
import { ChecklistScreen } from './ChecklistScreen.tsx'

// The console boots a real in-process server; under parallel load a fetch and
// its render can take longer than the one second Testing Library waits by default.
configure({ asyncUtilTimeout: 5000 })

const ISO = '2026-12-13T00:00:00.000Z'
const PROOF_EVIDENCE = 'pr-260 test output'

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

function proof(): ProofRecord {
  return {
    behaviourChecks: [
      { kind: 'unit', name: 'zoom works', result: 'passed', evidence: PROOF_EVIDENCE },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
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
    proof: proof(),
    ...fields,
  }
}

interface Seeded {
  parentId: string
  childId: string
  plainId: string
}

/** Seed one item held by agent-a and a three-entry checklist through the core stores. */
function seedChecklist(workspace: Workspace): Seeded {
  const registryDir = workspace.registryDir
  savePortItem(registryDir, boardItem({ id: 'F-001' }))
  enqueueItem({ registryDir, itemId: 'F-001', now: () => new Date(ISO) })
  assignQueuedItem({
    registryDir,
    itemId: 'F-001',
    agentId: 'agent-a',
    sourcePath: join(registryDir, 'source'),
    targetPath: join(registryDir, 'target'),
    now: () => new Date(ISO),
  })
  const parent = addChecklistEntry({
    registryDir,
    title: 'Zoom follows the pointer',
    itemId: 'F-001',
    ticket: { number: 260, kind: 'pr' },
  })
  const child = addChecklistEntry({
    registryDir,
    title: 'Pointer edge cases',
    parentId: parent.id,
    itemId: 'F-001',
  })
  const plain = addChecklistEntry({ registryDir, title: 'Plain requirement' })
  return { parentId: parent.id, childId: child.id, plainId: plain.id }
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
    destination: 'checklist',
    onNavigate: vi.fn(),
    density: 'default',
    onSummary: vi.fn(),
    onChips: vi.fn(),
    ...overrides,
  }
}

function articleFor(title: string): HTMLElement {
  return screen.getByRole('article', { name: new RegExp(title) })
}

describe('the checklist screen (real in-process handler)', () => {
  it('shows the tree with roll-up, filters, ticks linked entries on proof, and asks a link first for unlinked ones', async () => {
    let seeded: Seeded | undefined
    const fixture = await bootConsole({
      afterBuild: (workspace) => {
        seeded = seedChecklist(workspace)
      },
    })
    try {
      render(<ChecklistBrowser {...screenProps(fixture)} />)
      const parent = await screen.findByRole('article', { name: /Zoom follows the pointer/ })
      expect(parent.textContent).toContain('Done when: Zoom centres on the pointer')
      expect(parent.textContent).toContain('Item F-001')
      expect(parent.textContent).toContain('260 (pr)')
      expect(parent.textContent).toContain('Assignee agent-a')
      expect(articleFor('Plain requirement').textContent).toContain('Open')
      expect(articleFor('Plain requirement').textContent).toContain(
        'Link this entry to an item first',
      )
      expect(
        within(articleFor('Plain requirement')).queryByRole('button', { name: /Tick entry/ }),
      ).toBeNull()

      // Tick the linked child as its holder with proof from the proof record.
      const childArticle = articleFor('Pointer edge cases')
      fireEvent.change(within(childArticle).getByLabelText('Agent identity'), {
        target: { value: 'agent-a' },
      })
      fireEvent.change(within(childArticle).getByLabelText('Proof reference'), {
        target: { value: PROOF_EVIDENCE },
      })
      fireEvent.click(within(childArticle).getByRole('button', { name: /Tick entry/ }))
      await waitFor(() =>
        expect(articleFor('Pointer edge cases').textContent).toContain(`Proof: ${PROOF_EVIDENCE}`),
      )
      expect(parent.textContent).toContain('Sub-entries: 1 of 1 done')

      // Linked filter keeps the linked entry and hides the plain one.
      fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'linked' } })
      await waitFor(() =>
        expect(screen.queryByRole('article', { name: /Plain requirement/ })).toBeNull(),
      )
      expect(screen.getByRole('article', { name: /Zoom follows the pointer/ })).toBeVisible()
      fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'all' } })
      await screen.findByRole('article', { name: /Plain requirement/ })

      // Tick the linked entry as its holder with proof from the proof record.
      const ticking = articleFor('Zoom follows the pointer')
      fireEvent.change(within(ticking).getByLabelText('Agent identity'), {
        target: { value: 'agent-a' },
      })
      fireEvent.change(within(ticking).getByLabelText('Proof reference'), {
        target: { value: PROOF_EVIDENCE },
      })
      fireEvent.click(within(ticking).getByRole('button', { name: /Tick entry/ }))
      await waitFor(() => {
        expect(articleFor('Zoom follows the pointer').textContent).toContain('Done')
      })
      expect(articleFor('Zoom follows the pointer').textContent).toContain(
        `Proof: ${PROOF_EVIDENCE}`,
      )

      // The unlinked plain entry offers no tick form: it asks for a link first.
      const plain = articleFor('Plain requirement')
      expect(plain.textContent).toContain('Link this entry to an item first')
      expect(within(plain).queryByLabelText('Proof reference')).toBeNull()
      expect(seeded?.plainId).toBeTruthy()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows an MCP tick after a refresh, because both read the same store', async () => {
    const fixture = await bootConsole({ afterBuild: seedChecklist })
    try {
      const server = createAtlasMcpServer({ registryDir: fixture.workspace.registryDir })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'checklist-screen-test', version: '0.1.0' })
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      try {
        const entries = await fixture.api.checklist()
        const plain = entries.entries.find((entry) => entry.title === 'Plain requirement')
        expect(plain).toBeDefined()
        const refused = await client.callTool({
          name: 'port_checklist_tick',
          arguments: {
            entryId: plain?.id,
            by: 'owner',
            proofRef: 'manual scenario record 11',
            expectedRevision: plain?.rev,
            expectedCriteriaRevision: 0,
          },
        })
        expect((refused as { isError?: boolean }).isError).toBe(true)
        const parent = entries.entries.find((entry) => entry.title === 'Zoom follows the pointer')
        const result = await client.callTool({
          name: 'port_checklist_tick',
          arguments: {
            entryId: parent?.id,
            by: 'agent-a',
            proofRef: PROOF_EVIDENCE,
            expectedRevision: parent?.rev,
            expectedCriteriaRevision: 1,
          },
        })
        expect((result as { isError?: boolean }).isError).toBeUndefined()
      } finally {
        await client.close()
        await server.close()
      }
      render(<ChecklistBrowser {...screenProps(fixture)} />)
      const parentArticle = await screen.findByRole('article', {
        name: /Zoom follows the pointer/,
      })
      await waitFor(() => expect(parentArticle.textContent).toContain('Done'))
      expect(parentArticle.textContent).toContain(`Proof: ${PROOF_EVIDENCE}`)
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('moves entry focus with the keyboard', async () => {
    const fixture = await bootConsole({ afterBuild: seedChecklist })
    try {
      render(<ChecklistBrowser {...screenProps(fixture)} />)
      await screen.findByRole('article', { name: /Zoom follows the pointer/ })
      const articles = document.querySelectorAll('[data-checklist-entry]')
      expect(articles.length).toBe(3)
      ;(articles[0] as HTMLElement).focus()
      fireEvent.keyDown(articles[0] as HTMLElement, { key: 'ArrowDown' })
      expect(document.activeElement?.getAttribute('data-checklist-entry')).toBe(
        articles[1]?.getAttribute('data-checklist-entry'),
      )
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows the stale notice above the checklist', async () => {
    const fixture = await bootConsole({ afterBuild: seedChecklist })
    try {
      render(
        <ChecklistBrowser {...screenProps(fixture, { status: statusReport({ stale: true }) })} />,
      )
      expect(await screen.findByText(/checklist facts may be out of date/i)).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)
})

describe('the checklist first-run, no-results, loading and error states', () => {
  it('starts empty with the add-entry form and adds a first entry', async () => {
    const fixture = await bootConsole()
    try {
      render(
        <ChecklistScreen {...screenProps(fixture, { status: statusReport({ build: null }) })} />,
      )
      expect(await screen.findByText('No checklist entries yet')).toBeVisible()
      // No build here, so the graph-built-but-no-items sentence stays out.
      expect(screen.queryByText(/no port items exist yet/)).toBeNull()
      fireEvent.change(screen.getByLabelText('New entry title'), {
        target: { value: 'First requirement' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Add an entry' }))
      const article = await screen.findByRole('article', { name: /First requirement/ })
      expect(article.textContent).toContain('Open')

      // A filter with nothing behind it offers the clear action.
      fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'linked' } })
      expect(await screen.findByText('No entries match this filter')).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
      expect(await screen.findByRole('article', { name: /First requirement/ })).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('says the graph is built but no port items exist yet, in the built empty state', async () => {
    const fixture = await bootConsole({ build: true })
    try {
      render(<ChecklistScreen {...screenProps(fixture, { status: statusReport({ nodes: 9 }) })} />)
      expect(await screen.findByText('No checklist entries yet')).toBeVisible()
      expect(await screen.findByText(/no port items exist yet/)).toBeVisible()
      expect(document.body.textContent).toContain('The graph is built (9 nodes)')
      expect(document.body.textContent).toContain(
        'building or rebuilding the graph does not create them',
      )
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows a skeleton while the checklist loads', async () => {
    installDomStubs()
    const slow = await bootConsole({ latencyMs: 800, afterBuild: seedChecklist })
    try {
      render(<ChecklistBrowser {...screenProps(slow)} />)
      expect(screen.getByRole('status', { name: 'Loading the checklist' })).toBeVisible()
      expect(await screen.findByRole('article', { name: /Zoom follows the pointer/ })).toBeVisible()
    } finally {
      slow.cleanup()
    }
  }, 60000)

  it('shows an error with retry, and recovers when the server answers again', async () => {
    const failing = await bootConsole({ afterBuild: seedChecklist })
    try {
      failing.setOffline(true)
      render(<ChecklistBrowser {...screenProps(failing)} />)
      expect(await screen.findByText('This view did not load')).toBeVisible()
      failing.setOffline(false)
      fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }))
      expect(await screen.findByRole('article', { name: /Zoom follows the pointer/ })).toBeVisible()
    } finally {
      failing.cleanup()
    }
  }, 60000)
})

describe('pasting a list of lines (ticket #22)', () => {
  const PASTE_LABEL = 'Pasted list, one entry per line'

  // The paste panel rides the populated checklist: the empty state keeps
  // its exactly one action (Add an entry), so each case seeds one entry.
  const seeded = () =>
    bootConsole({
      afterBuild: (workspace) =>
        addChecklistEntry({ registryDir: workspace.registryDir, title: 'Existing entry' }),
    })

  it('previews one entry per non-empty line with its id, then confirm creates them open and unticked', async () => {
    const fixture = await seeded()
    try {
      render(<ChecklistBrowser {...screenProps(fixture)} />)
      await screen.findByRole('article', { name: /Existing entry/ })
      fireEvent.change(screen.getByLabelText(PASTE_LABEL), {
        target: {
          value: '- Alpha line\n\n2. Beta line\n  - Gamma line\n- [x] Delta looked done',
        },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Preview pasted entries' }))
      expect(await screen.findByText('4 entries will be added, one per line:')).toBeVisible()
      const preview = document.querySelector('[aria-label="Paste preview"]') as HTMLElement
      expect(preview.textContent).toContain('Alpha line')
      expect(preview.textContent).toContain('alpha-line')
      expect(preview.textContent).toContain('Beta line')
      expect(preview.textContent).toContain('Gamma line')
      expect(preview.textContent).toContain('Delta looked done')
      // Nothing pasted exists before the owner confirms.
      expect((await fixture.api.checklist()).entries.map((entry) => entry.title)).toEqual([
        'Existing entry',
      ])
      expect(screen.queryByRole('article', { name: /Alpha line/ })).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: 'Add 4 pasted entries' }))
      for (const title of ['Alpha line', 'Beta line', 'Gamma line', 'Delta looked done']) {
        const article = await screen.findByRole('article', { name: new RegExp(title) })
        expect(article.textContent).toContain('Open')
        expect(article.textContent).not.toContain('Proof:')
      }
      const stored = await fixture.api.checklist()
      expect(stored.entries.map((entry) => entry.title)).toEqual([
        'Existing entry',
        'Alpha line',
        'Beta line',
        'Gamma line',
        'Delta looked done',
      ])
      expect(stored.entries.every((entry) => entry.status === 'open')).toBe(true)
      expect(stored.entries.every((entry) => entry.proofRef === undefined)).toBe(true)
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('tells the owner an empty paste adds nothing, and cancel writes nothing', async () => {
    const fixture = await seeded()
    try {
      render(<ChecklistBrowser {...screenProps(fixture)} />)
      await screen.findByRole('article', { name: /Existing entry/ })
      fireEvent.change(screen.getByLabelText(PASTE_LABEL), { target: { value: ' \n\n  \n' } })
      fireEvent.click(screen.getByRole('button', { name: 'Preview pasted entries' }))
      expect(await screen.findByText(/Nothing to add/)).toBeVisible()
      expect((await fixture.api.checklist()).entries.map((entry) => entry.title)).toEqual([
        'Existing entry',
      ])

      fireEvent.change(screen.getByLabelText(PASTE_LABEL), {
        target: { value: 'Cancel me one\nCancel me two' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Preview pasted entries' }))
      expect(await screen.findByText('2 entries will be added, one per line:')).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Cancel paste' }))
      await waitFor(() =>
        expect(screen.queryByText('2 entries will be added, one per line:')).toBeNull(),
      )
      expect((await fixture.api.checklist()).entries.map((entry) => entry.title)).toEqual([
        'Existing entry',
      ])
      expect(screen.queryByRole('article', { name: /Cancel me/ })).toBeNull()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows a stale paste confirm inline, writes none of the pasted entries, and keeps the preview', async () => {
    const fixture = await seeded()
    try {
      render(<ChecklistBrowser {...screenProps(fixture)} />)
      await screen.findByRole('article', { name: /Existing entry/ })
      fireEvent.change(screen.getByLabelText(PASTE_LABEL), {
        target: { value: 'Stale one\nStale two' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Preview pasted entries' }))
      await screen.findByText('2 entries will be added, one per line:')

      // Another writer changes the checklist between preview and confirm.
      addChecklistEntry({ registryDir: fixture.workspace.registryDir, title: 'Interloper entry' })

      fireEvent.click(screen.getByRole('button', { name: 'Add 2 pasted entries' }))
      const alert = await screen.findByRole('alert')
      expect(alert.textContent).toContain('changed since this paste was previewed')
      expect(screen.getByText('2 entries will be added, one per line:')).toBeVisible()
      const stored = await fixture.api.checklist()
      expect(stored.entries.map((entry) => entry.title)).toEqual([
        'Existing entry',
        'Interloper entry',
      ])

      // Cancelling after the refusal still writes nothing.
      fireEvent.click(screen.getByRole('button', { name: 'Cancel paste' }))
      await waitFor(() =>
        expect(screen.queryByText('2 entries will be added, one per line:')).toBeNull(),
      )
      expect((await fixture.api.checklist()).entries.map((entry) => entry.title)).toEqual([
        'Existing entry',
        'Interloper entry',
      ])
    } finally {
      fixture.cleanup()
    }
  }, 60000)
})
