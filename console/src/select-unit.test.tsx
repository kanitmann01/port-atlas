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
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GraphStore } from '../../src/core/graph/store.ts'
import { saveFeatures } from '../../src/core/registry/features.ts'
import { savePortItem } from '../../src/core/registry/items.ts'
import { DB_FILE, type Workspace } from '../../src/core/workspace/config.ts'
import type { DiscoveredFeature } from '../../src/shared/proposal.ts'
import { SelectUnitAction } from './shell/SelectUnitAction.tsx'
import { bootConsole, type ConsoleFixture, renderConsole } from './test/harness.tsx'

configure({ asyncUtilTimeout: 5000 })

afterEach(cleanup)

const ISO = '2026-12-13T00:00:00.000Z'
const FILE_MULTI = 'agent-desk:File/src/multi.ts'
const FILE_OTHER = 'agent-desk:File/src/other.py'
const FETCH_INBOX = 'agent-desk:Symbol/fetchInbox()'
const MYSTERY = 'agent-desk:Symbol/mystery'

function feature(fields: Partial<DiscoveredFeature> & { id: string }): DiscoveredFeature {
  return {
    signature: `tier2|${fields.id}|x`,
    tier: 'tier2',
    title: `Feature ${fields.id}`,
    area: 'inbox',
    sourceNodeIds: [FETCH_INBOX],
    evidence: ['agent-desk:src/multi.ts:1'],
    confidence: 0.8,
    proposalKey: 'run-x/P-001',
    acceptedAt: ISO,
    acceptedBy: 'owner',
    ...fields,
  }
}

/** One capability drill-down graph: a screen, two files, three symbols. */
function seedGraph(workspace: Workspace): void {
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
          id: 'agent-desk:Screen/inbox',
          repo: 'agent-desk',
          kind: 'Screen',
          label: 'Inbox screen',
          props: { href: '/inbox', label: 'Inbox screen' },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: FILE_MULTI,
          repo: 'agent-desk',
          kind: 'File',
          label: 'multi.ts',
          file: 'src/multi.ts',
          props: {},
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: FETCH_INBOX,
          repo: 'agent-desk',
          kind: 'Symbol',
          label: 'fetchInbox()',
          file: 'src/multi.ts',
          line: 1,
          props: { tier2Kind: 'function' },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: MYSTERY,
          repo: 'agent-desk',
          kind: 'Symbol',
          label: 'mystery',
          file: 'src/multi.ts',
          props: { tier2Kind: 'unknown' },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: FILE_OTHER,
          repo: 'agent-desk',
          kind: 'File',
          label: 'other.py',
          file: 'src/other.py',
          props: {},
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: 'agent-desk:Symbol/other()',
          repo: 'agent-desk',
          kind: 'Symbol',
          label: 'other()',
          file: 'src/other.py',
          line: 3,
          props: { tier2Kind: 'function' },
          provenance: 'parsed',
          extractor: 'fixture',
        },
      ],
      [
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
          id: 'agent-desk:Screen/inbox|contains|agent-desk:File/src/multi.ts',
          source: 'agent-desk:Screen/inbox',
          target: FILE_MULTI,
          relation: 'contains',
          props: {},
          provenance: 'parsed',
          evidence: ['agent-desk:src/multi.ts:1'],
        },
        {
          id: 'agent-desk:File/src/multi.ts|contains|agent-desk:Symbol/fetchInbox()',
          source: FILE_MULTI,
          target: FETCH_INBOX,
          relation: 'contains',
          props: {},
          provenance: 'parsed',
          evidence: ['agent-desk:src/multi.ts:1'],
        },
        {
          id: 'agent-desk:File/src/multi.ts|contains|agent-desk:Symbol/mystery',
          source: FILE_MULTI,
          target: MYSTERY,
          relation: 'contains',
          props: {},
          provenance: 'parsed',
          evidence: ['agent-desk:src/multi.ts:1'],
        },
        {
          id: 'agent-desk:File/src/other.py|contains|agent-desk:Symbol/other()',
          source: FILE_OTHER,
          target: 'agent-desk:Symbol/other()',
          relation: 'contains',
          props: {},
          provenance: 'parsed',
          evidence: ['agent-desk:src/other.py:1'],
        },
      ],
    )
  } finally {
    store.close()
  }
}

function withSeed(extra: (workspace: Workspace) => void): (workspace: Workspace) => void {
  return (workspace) => {
    seedGraph(workspace)
    extra(workspace)
  }
}

async function openFilePage(fixture: ConsoleFixture): Promise<void> {
  renderConsole(fixture)
  fireEvent.keyDown(window, { key: 'g' })
  fireEvent.keyDown(window, { key: 'm' })
  const list = await screen.findByRole('listbox', { name: 'Port map nodes' })
  await waitFor(() => expect(within(list).getAllByRole('option').length).toBeGreaterThan(0))
  fireEvent.click(await within(list).findByRole('button', { name: 'Inbox' }))
  const screenHeading = await screen.findByRole('heading', { name: /Screens \(1\)/ })
  const screenSection = screenHeading.closest('section')
  if (screenSection === null) throw new Error('the screens section is missing')
  fireEvent.click(within(screenSection).getByRole('button', { name: 'Inbox screen' }))
  const filesHeading = await screen.findByRole('heading', { name: /Files \(1\)/ })
  const filesSection = filesHeading.closest('section')
  if (filesSection === null) throw new Error('the files section is missing')
  fireEvent.click(within(filesSection).getByRole('button', { name: 'multi.ts' }))
  await screen.findByRole('button', { name: 'Select this file as migration unit' })
}

describe('selecting a migration unit from the Port Map (ticket 147)', () => {
  it('derives a unit from a file page and opens its proof detail', async () => {
    const fixture = await bootConsole({ build: true, afterBuild: seedGraph })
    try {
      await openFilePage(fixture)
      const select = screen.getByRole('button', { name: 'Select this file as migration unit' })
      // Keyboard reachable like the Open item buttons: a native button focus stops on it.
      select.focus()
      expect(document.activeElement).toBe(select)
      fireEvent.click(select)
      await waitFor(() =>
        expect(screen.getByRole('heading', { name: 'Proof record for F-001' })).toBeVisible(),
      )
      const items = await fixture.api.items()
      expect(items.map((item) => item.unitKey)).toEqual(['file:agent-desk:src/multi.ts'])
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('refreshes the rail Items count after selecting a file without reloading', async () => {
    const fixture = await bootConsole({ build: true, afterBuild: seedGraph })
    try {
      await openFilePage(fixture)
      const rail = screen.getByRole('navigation', { name: 'Port Atlas' })
      expect(await within(rail).findByRole('button', { name: 'Items, 0' })).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Select this file as migration unit' }))
      await screen.findByRole('heading', { name: 'Proof record for F-001' })
      await waitFor(() =>
        expect(within(rail).getByRole('button', { name: 'Items, 1' })).toBeVisible(),
      )
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows the coded conflict anatomy inline and writes nothing', async () => {
    const fixture = await bootConsole({
      build: true,
      afterBuild: withSeed((workspace) => {
        savePortItem(workspace.registryDir, {
          schemaVersion: 1,
          id: 'F-001',
          title: 'Fetch inbox',
          area: 'inbox',
          parity: 'none',
          sourceNodeIds: [FETCH_INBOX],
          links: [],
          tickets: [],
        })
      }),
    })
    try {
      await openFilePage(fixture)
      fireEvent.click(screen.getByRole('button', { name: 'Select this file as migration unit' }))
      const refusal = await screen.findByLabelText('Selection refused')
      // The refusal is words (Refused, Why, the owning item and nodes), never colour alone.
      expect(refusal).toHaveTextContent(/Refused:/)
      expect(refusal).toHaveTextContent('ATLAS_ITEM_DERIVE_CONFLICT')
      expect(refusal).toHaveTextContent('F-001')
      expect(refusal).toHaveTextContent(FETCH_INBOX)
      expect(refusal).toHaveTextContent('nothing was changed: no item was written')
      expect(screen.queryByRole('heading', { name: /^Proof record for/ })).toBeNull()
      expect((await fixture.api.items()).map((item) => item.itemId)).toEqual(['F-001'])
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('annotates covered, partially covered and uncovered features on the file page', async () => {
    const fixture = await bootConsole({
      build: true,
      afterBuild: withSeed((workspace) => {
        savePortItem(workspace.registryDir, {
          schemaVersion: 1,
          id: 'F-001',
          title: 'Fetch inbox',
          area: 'inbox',
          parity: 'none',
          sourceNodeIds: [FETCH_INBOX],
          links: [],
          tickets: [],
        })
        saveFeatures(workspace.registryDir, [
          feature({ id: 'DF-001', title: 'Fetch only', sourceNodeIds: [FETCH_INBOX] }),
          feature({
            id: 'DF-002',
            title: 'Fetch and mystery',
            sourceNodeIds: [FETCH_INBOX, MYSTERY],
          }),
          feature({ id: 'DF-003', title: 'Mystery only', sourceNodeIds: [MYSTERY] }),
        ])
      }),
    })
    try {
      await openFilePage(fixture)
      const annotations = await screen.findByLabelText('Discovered features')
      expect(annotations).toHaveTextContent(/DF-001/)
      expect(annotations).toHaveTextContent(/coverage Covered \(1 of 1 nodes covered\)/)
      expect(annotations).toHaveTextContent(/coverage Partially covered \(1 of 2 nodes covered\)/)
      expect(annotations).toHaveTextContent(/coverage Uncovered \(0 of 1 nodes covered\)/)
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('lists candidate files from a cross-file answer and selects one file', async () => {
    const fixture = await bootConsole({ build: true, afterBuild: seedGraph })
    try {
      const onOpenProof = vi.fn()
      const onRefreshCounts = vi.fn()
      // The first select widens to two files through the real handler, so the
      // real derivation answers candidates; the per-file select then runs plain.
      let widened = false
      const api = {
        ...fixture.api,
        selectUnit: async (nodeIds: readonly string[]) => {
          if (!widened) {
            widened = true
            return fixture.api.selectUnit([...nodeIds, FILE_OTHER])
          }
          return fixture.api.selectUnit(nodeIds)
        },
      }
      render(
        <SelectUnitAction
          api={api}
          nodeId={FILE_MULTI}
          nodeKind="File"
          onOpenProof={onOpenProof}
          onRefreshCounts={onRefreshCounts}
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: 'Select this file as migration unit' }))
      const candidates = await screen.findByLabelText('Candidate migration units')
      expect(candidates).toHaveTextContent('src/multi.ts')
      expect(candidates).toHaveTextContent('src/other.py')
      expect(candidates).toHaveTextContent('nothing was written yet')
      fireEvent.click(
        screen.getByRole('button', { name: 'Select file src/other.py as migration unit' }),
      )
      await waitFor(() => expect(onOpenProof).toHaveBeenCalledWith('F-001'))
      expect(onRefreshCounts).toHaveBeenCalledTimes(1)
      const items = await fixture.api.items()
      expect(items.map((item) => item.unitKey)).toEqual(['file:agent-desk:src/other.py'])
    } finally {
      fixture.cleanup()
    }
  }, 60000)
})

describe('derived units and discovered features on Items (ticket 147)', () => {
  it('labels a derived unit with its unitKey chip', async () => {
    const fixture = await bootConsole({
      build: true,
      afterBuild: withSeed((workspace) => {
        savePortItem(workspace.registryDir, {
          schemaVersion: 1,
          id: 'F-001',
          unitKey: 'file:agent-desk:src/multi.ts',
          title: 'multi.ts',
          area: 'inbox',
          parity: 'none',
          sourceNodeIds: [FILE_MULTI, FETCH_INBOX],
          links: [],
          tickets: [],
        })
      }),
    })
    try {
      renderConsole(fixture)
      fireEvent.keyDown(window, { key: 'g' })
      fireEvent.keyDown(window, { key: 'i' })
      expect(await screen.findByText('file:agent-desk:src/multi.ts')).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('summarises discovered-feature coverage in the empty state and directs to the map', async () => {
    const fixture = await bootConsole({
      build: true,
      afterBuild: withSeed((workspace) => {
        saveFeatures(workspace.registryDir, [
          feature({ id: 'DF-001', title: 'Fetch only', sourceNodeIds: [FETCH_INBOX] }),
        ])
      }),
    })
    try {
      renderConsole(fixture)
      fireEvent.keyDown(window, { key: 'g' })
      fireEvent.keyDown(window, { key: 'i' })
      expect(
        await screen.findByText(
          /Discovered features: 1 recorded, 0 covered, 0 partially covered, 1 uncovered/,
        ),
      ).toBeVisible()
      expect(screen.getByRole('button', { name: 'Open Review for mined proposals' })).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Open Port Map to select a file' }))
      expect(await screen.findByRole('heading', { level: 1, name: 'Port map' })).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)
})
