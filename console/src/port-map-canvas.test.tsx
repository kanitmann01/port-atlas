// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { join } from 'node:path'
import { cleanup, configure, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { GraphStore } from '../../src/core/graph/store.ts'
import { savePortItem } from '../../src/core/registry/items.ts'
import { writeProposalFixture } from '../../src/core/review/fixture.test-utils.ts'
import { DB_FILE, type Workspace } from '../../src/core/workspace/config.ts'
import { bootConsole, type ConsoleFixture, renderConsole } from './test/harness.tsx'

// The console boots a real in-process server; under parallel load a fetch and
// its render can take longer than the one second Testing Library waits by default.
configure({ asyncUtilTimeout: 5000 })
// Rendering hundreds of flow nodes under jsdom outlasts the default test timeout.
vi.setConfig({ testTimeout: 30000 })

afterEach(cleanup)

/**
 * React Flow measures its pane and nodes with ResizeObserver, which jsdom
 * lacks: answer every observation at once with a plausible box so nodes and
 * edges render. This stubs a DOM API, never an internal module.
 */
const flowStubRestores: Array<() => void> = []

function installFlowStubs(): void {
  // Node measurement reads offset sizes, which jsdom reports as zero: the
  // canvas node box (220 by 84) is what dagre lays out against.
  const widthSpy = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(220)
  const heightSpy = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(84)
  flowStubRestores.push(
    () => widthSpy.mockRestore(),
    () => heightSpy.mockRestore(),
  )
  class ResizeObserverStub {
    private readonly callback: ResizeObserverCallback
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
    }
    observe(target: Element): void {
      const rect = target.getBoundingClientRect()
      const entry = {
        target,
        contentRect: {
          x: 0,
          y: 0,
          width: Math.max(rect.width, 220),
          height: Math.max(rect.height, 84),
          top: 0,
          left: 0,
          right: Math.max(rect.width, 220),
          bottom: Math.max(rect.height, 84),
          toJSON: () => ({}),
        },
        borderBoxSize: [],
        contentBoxSize: [],
        devicePixelContentBoxSize: [],
      } as unknown as ResizeObserverEntry
      // Answer on a microtask, as a real observation: a synchronous answer
      // lands while the flow store is still rendering and is dropped.
      queueMicrotask(() => this.callback([entry], this as unknown as ResizeObserver))
    }
    unobserve(): void {}
    disconnect(): void {}
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
  if (typeof globalThis.DOMMatrixReadOnly === 'undefined') {
    class DOMMatrixReadOnlyStub {
      readonly a: number
      readonly b: number
      readonly c: number
      readonly d: number
      readonly e: number
      readonly f: number
      constructor(init?: string) {
        const parts = (init ?? '').match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi)?.map(Number) ?? [
          1, 0, 0, 1, 0, 0,
        ]
        const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = parts
        this.a = a
        this.b = b
        this.c = c
        this.d = d
        this.e = e
        this.f = f
      }
      multiply(): DOMMatrixReadOnlyStub {
        return this
      }
      translate(): DOMMatrixReadOnlyStub {
        return this
      }
      scale(): DOMMatrixReadOnlyStub {
        return this
      }
      toString(): string {
        return `matrix(${this.a}, ${this.b}, ${this.c}, ${this.d}, ${this.e}, ${this.f})`
      }
    }
    vi.stubGlobal('DOMMatrixReadOnly', DOMMatrixReadOnlyStub)
  }
}

/** One small tiered graph plus a seeded port item with an excepted Tier 0. */
function seedCanvasGraph(workspace: Workspace): void {
  savePortItem(workspace.registryDir, {
    schemaVersion: 1,
    id: 'F-001',
    title: 'Inbox capability',
    area: 'inbox',
    parity: 'none',
    sourceNodeIds: ['agent-desk:Capability/inbox'],
    links: [],
    tickets: [],
    proof: {
      behaviourChecks: [],
      tiers: [
        {
          tier: 'tier0',
          outcome: 'excepted',
          sourcePointer: 'agent-desk:Capability/inbox',
          targetPointer: 'nexuus-bot:Capability/inbox',
        },
        {
          tier: 'tier1',
          outcome: 'matched',
          sourcePointer: 'agent-desk:Screen/inbox',
          targetPointer: 'nexuus-bot:Screen/inbox',
        },
        {
          tier: 'tier2',
          outcome: 'matched',
          sourcePointer: 'agent-desk:Symbol/fetchInbox()',
          targetPointer: 'nexuus-bot:Symbol/fetchInbox()',
        },
        { tier: 'tier3', outcome: 'missing', sourcePointer: 'agent-desk:DataPoint/userId' },
      ],
      exceptions: [
        {
          tier: 'tier0',
          sourceBehaviour: 'old wording',
          targetDifference: 'new wording',
          reason: 'localise',
          approver: 'owner',
        },
      ],
    },
  })
  const store = new GraphStore(join(workspace.cacheDir, DB_FILE))
  try {
    const build = store.currentBuild()
    if (build === null) throw new Error('the fixture has no current build')
    type NodeInput = Parameters<GraphStore['writeGraph']>[1][number]
    type EdgeInput = Parameters<GraphStore['writeGraph']>[2][number]
    const node = (partial: Record<string, unknown>): NodeInput =>
      ({
        props: {},
        provenance: 'parsed',
        extractor: 'fixture',
        ...partial,
      }) as NodeInput
    const edge = (partial: Record<string, unknown>): EdgeInput =>
      ({
        props: {},
        provenance: 'parsed',
        evidence: ['agent-desk:src/multi.ts:1'],
        ...partial,
      }) as EdgeInput
    store.writeGraph(
      build.id,
      [
        node({
          id: 'agent-desk:Capability/inbox',
          repo: 'agent-desk',
          kind: 'Capability',
          label: 'Inbox',
          props: { tier: 'tier0', section: 'inbox', counterpart: 'unknown' },
        }),
        node({
          id: 'nexuus-bot:Capability/inbox',
          repo: 'nexuus-bot',
          kind: 'Capability',
          label: 'Inbox target',
          props: {
            tier: 'tier0',
            section: 'inbox',
            counterpart: 'agent-desk:Capability/inbox',
          },
        }),
        node({
          id: 'agent-desk:Screen/inbox',
          repo: 'agent-desk',
          kind: 'Screen',
          label: 'Inbox screen',
          props: { href: '/inbox', label: 'Inbox screen' },
        }),
        node({
          id: 'agent-desk:File/src/multi.ts',
          repo: 'agent-desk',
          kind: 'File',
          label: 'multi.ts',
          file: 'src/multi.ts',
        }),
        node({
          id: 'agent-desk:Symbol/fetchInbox()',
          repo: 'agent-desk',
          kind: 'Symbol',
          label: 'fetchInbox()',
          file: 'src/multi.ts',
          line: 1,
          props: { tier2Kind: 'function' },
        }),
        node({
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
        }),
      ],
      [
        edge({
          id: 'e-cap-screen',
          source: 'agent-desk:Capability/inbox',
          target: 'agent-desk:Screen/inbox',
          relation: 'contains',
          props: { tier: 'tier0' },
        }),
        edge({
          id: 'e-cap-ports',
          source: 'agent-desk:Capability/inbox',
          target: 'nexuus-bot:Capability/inbox',
          relation: 'ports_to',
          props: { tier: 'tier0' },
        }),
        edge({
          id: 'e-screen-file',
          source: 'agent-desk:Screen/inbox',
          target: 'agent-desk:File/src/multi.ts',
          relation: 'contains',
        }),
        edge({
          id: 'e-file-symbol',
          source: 'agent-desk:File/src/multi.ts',
          target: 'agent-desk:Symbol/fetchInbox()',
          relation: 'contains',
        }),
        edge({
          id: 'e-symbol-datapoint',
          source: 'agent-desk:Symbol/fetchInbox()',
          target: 'agent-desk:DataPoint/fetchInbox__userId',
          relation: 'contains',
          props: { tier: 'tier3' },
        }),
      ],
    )
  } finally {
    store.close()
  }
}

/** 305 tierless bulk nodes: past the canvas cap with no edges at all. */
function seedBulkGraph(workspace: Workspace): void {
  const store = new GraphStore(join(workspace.cacheDir, DB_FILE))
  try {
    const build = store.currentBuild()
    if (build === null) throw new Error('the fixture has no current build')
    store.writeGraph(
      build.id,
      Array.from({ length: 305 }, (_, index) => ({
        id: `nexuus-bot:Bulk/node-${String(index).padStart(3, '0')}`,
        repo: 'nexuus-bot' as const,
        kind: 'Bulk',
        label: `Bulk node ${index}`,
        props: {},
        provenance: 'parsed' as const,
        extractor: 'fixture',
      })),
      [],
    )
  } finally {
    store.close()
  }
}

describe('the Port map canvas', () => {
  let fixture: ConsoleFixture
  let heightSpy: ReturnType<typeof vi.spyOn>
  let widthSpy: ReturnType<typeof vi.spyOn>

  beforeAll(async () => {
    installFlowStubs()
    // jsdom has no layout; React Flow and the virtual list window against these sizes.
    heightSpy = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(400)
    widthSpy = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(800)
    fixture = await bootConsole({ build: true, afterBuild: seedCanvasGraph })
  }, 60000)

  afterAll(() => {
    fixture.cleanup()
    heightSpy.mockRestore()
    widthSpy.mockRestore()
    for (const restore of flowStubRestores.splice(0)) restore()
    vi.unstubAllGlobals()
  })

  /** Open the Port map and switch to the canvas. */
  async function openCanvas(): Promise<HTMLElement> {
    renderConsole(fixture)
    fireEvent.keyDown(window, { key: 'g' })
    fireEvent.keyDown(window, { key: 'm' })
    await screen.findByLabelText('Tier')
    fireEvent.click(screen.getByRole('button', { name: 'Canvas' }))
    const canvas = await screen.findByRole('application', { name: 'Port map canvas' })
    await waitFor(() =>
      expect(canvas.querySelectorAll('.react-flow__node').length).toBeGreaterThan(0),
    )
    return canvas
  }

  function flowNode(canvas: HTMLElement, id: string): Element {
    const element = canvas.querySelector(`[data-testid="rf__node-${id}"]`)
    if (element === null) throw new Error(`no drawn node ${id}`)
    return element
  }

  it('serves among-page edges only when the map query asks for them', async () => {
    const asked = await fixture.api.map({
      repo: '',
      kind: '',
      tier: '',
      q: '',
      limit: 50,
      offset: 0,
      edges: true,
    })
    expect(asked.edges?.length).toBeGreaterThan(0)
    expect(asked.edges?.every((edge) => edge.source !== edge.target)).toBe(true)
    const unasked = await fixture.api.map({
      repo: '',
      kind: '',
      tier: '',
      q: '',
      limit: 50,
      offset: 0,
    })
    expect(unasked.edges).toBeUndefined()
  })

  it('hides pending mapping proposals by default and draws them dashed with Show proposed links (ticket #18)', async () => {
    writeProposalFixture(fixture.workspace.cacheDir, {
      runId: 'run-canvas18',
      id: 'P-001',
      kind: 'ports_to',
      createdAt: '2026-12-13T10:00:00.000Z',
      item: 'F-001',
      content: {
        itemId: 'F-001',
        conformance: [
          {
            tier: 'tier1',
            outcome: 'matched',
            sourcePointer: 'agent-desk:Screen/inbox',
            targetPointer: 'nexuus-bot:Capability/inbox',
            evidence: ['agent-desk:Screen/inbox'],
          },
        ],
      },
    })
    const canvas = await openCanvas()
    await waitFor(() =>
      expect(canvas.querySelector('[data-testid="rf__edge-e-cap-ports"]')).not.toBeNull(),
    )
    // Hidden by default: no proposed edge is drawn.
    expect(canvas.querySelector('[data-testid*="proposed-run-canvas18"]')).toBeNull()
    expect(screen.getByLabelText(/Show proposed links/)).not.toBeChecked()

    fireEvent.click(screen.getByLabelText(/Show proposed links/))
    const proposed = await waitFor(() => {
      const element = canvas.querySelector('[data-testid*="proposed-run-canvas18"]')
      if (element === null) throw new Error('proposed edge not drawn yet')
      return element
    })
    // Dashed, and labelled as proposed beside its relation.
    expect(proposed.outerHTML).toContain('6 4')
  })

  it('draws tier-layered nodes with relation edges and conformance words', async () => {
    const canvas = await openCanvas()
    expect(flowNode(canvas, 'agent-desk:Capability/inbox')).toBeTruthy()
    expect(flowNode(canvas, 'agent-desk:Symbol/fetchInbox()').textContent).toContain('Tier 2')
    // The seeded item's proof excepts Tier 0 with a visible label and shape.
    await waitFor(() =>
      expect(flowNode(canvas, 'agent-desk:Capability/inbox').textContent).toContain('Excepted'),
    )
    expect(flowNode(canvas, 'agent-desk:Capability/inbox').querySelector('svg')).not.toBeNull()
    // The unmatched data point inside the function reads Missing, in words.
    expect(flowNode(canvas, 'agent-desk:DataPoint/fetchInbox__userId').textContent).toContain(
      'Missing',
    )
    await waitFor(() =>
      expect(canvas.querySelectorAll('.react-flow__edge').length).toBeGreaterThanOrEqual(5),
    )
    expect(canvas.querySelector('[data-testid="rf__edge-e-cap-screen"]')).not.toBeNull()
    await waitFor(() => expect(screen.getByText(/nodes drawn/)).toBeVisible())
  })

  it('moves focus with the arrow keys and announces the focused node', async () => {
    const canvas = await openCanvas()
    const live = canvas.querySelector('[aria-live="polite"]')
    expect(live?.textContent).toContain('Focused:')
    const before = live?.textContent
    fireEvent.keyDown(window, { key: 'ArrowDown' })
    await waitFor(() => expect(live?.textContent).not.toBe(before))
    expect(live?.textContent).toContain('Focused:')
    fireEvent.keyDown(canvas, { key: 'ArrowRight' })
    await waitFor(() => expect(live?.textContent).toContain('Focused:'))
  })

  it('expands one hop to Tier 3 data points inside a function', async () => {
    renderConsole(fixture)
    fireEvent.keyDown(window, { key: 'g' })
    fireEvent.keyDown(window, { key: 'm' })
    await screen.findByLabelText('Tier')
    const tierSelect = screen.getByLabelText('Tier') as HTMLSelectElement
    await waitFor(() =>
      expect(tierSelect.querySelector('option[value="tier2:function"]')).not.toBeNull(),
    )
    fireEvent.change(tierSelect, { target: { value: 'tier2:function' } })
    fireEvent.click(screen.getByRole('button', { name: 'Canvas' }))
    const canvas = await screen.findByRole('application', { name: 'Port map canvas' })
    await waitFor(() =>
      expect(
        canvas.querySelector('[data-testid="rf__node-agent-desk:Symbol/fetchInbox()"]'),
      ).not.toBeNull(),
    )
    expect(
      canvas.querySelector('[data-testid="rf__node-agent-desk:DataPoint/fetchInbox__userId"]'),
    ).toBeNull()
    fireEvent.click(flowNode(canvas, 'agent-desk:Symbol/fetchInbox()'))
    const pane = await screen.findByRole('region', { name: /Selected node fetchInbox/ })
    fireEvent.click(screen.getByRole('button', { name: 'Expand one hop' }))
    await waitFor(() =>
      expect(
        canvas.querySelector('[data-testid="rf__node-agent-desk:DataPoint/fetchInbox__userId"]'),
      ).not.toBeNull(),
    )
    // Both hops count: the containing file inward and the data point outward.
    expect(pane.textContent).toContain('2 neighbours one hop away')
  })

  it('selecting the capability shows its exception and opens its item proof', async () => {
    const canvas = await openCanvas()
    fireEvent.click(flowNode(canvas, 'agent-desk:Capability/inbox'))
    const pane = await screen.findByRole('region', { name: /Selected node Inbox$/ })
    await waitFor(() => expect(pane.textContent).toContain('old wording'))
    expect(pane.textContent).toContain('new wording')
    expect(pane.textContent).toContain('Excepted')
    fireEvent.click(screen.getByRole('button', { name: 'Open item F-001' }))
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: /Proof record for/ })).toBeVisible(),
    )
  })

  it('an unseeded capability shows honest text and no dead Open item button', async () => {
    const canvas = await openCanvas()
    fireEvent.click(flowNode(canvas, 'nexuus-bot:Capability/inbox'))
    const pane = await screen.findByRole('region', { name: /Selected node Inbox target/ })
    await waitFor(() => expect(pane.textContent).toContain('No port item yet'))
    expect(screen.queryByRole('button', { name: /Open item/ })).toBeNull()
  })

  it('keeps the List view over the same filtered set', async () => {
    const canvas = await openCanvas()
    // The flat list is the All tiers presentation the canvas mirrors.
    fireEvent.change(screen.getByLabelText('Tier'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('Search nodes'), { target: { value: 'multi' } })
    await waitFor(() => expect(canvas.textContent).toContain('multi.ts'))
    await waitFor(() => expect(canvas.textContent).not.toContain('Inbox screen'))
    fireEvent.click(screen.getByRole('button', { name: 'List' }))
    const list = await screen.findByRole('listbox', { name: 'Port map nodes' })
    await waitFor(() => expect(list.textContent).toContain('multi.ts'))
    expect(list.textContent).not.toContain('Inbox screen')
    fireEvent.click(screen.getByRole('button', { name: 'Canvas' }))
    const again = await screen.findByRole('application', { name: 'Port map canvas' })
    await waitFor(() => expect(again.textContent).toContain('multi.ts'))
  })

  it('shows its empty state and its error state with a retry that recovers', async () => {
    await openCanvas()
    fireEvent.change(screen.getByLabelText('Search nodes'), {
      target: { value: 'zzz-no-such-node' },
    })
    expect(
      await screen.findByRole('heading', { name: 'No nodes match these filters' }),
    ).toBeVisible()
    fireEvent.change(screen.getByLabelText('Search nodes'), { target: { value: '' } })
    const restored = await screen.findByRole('application', { name: 'Port map canvas' })
    await waitFor(() =>
      expect(restored.querySelectorAll('.react-flow__node').length).toBeGreaterThan(0),
    )
    fixture.setOffline(true)
    fireEvent.change(screen.getByLabelText('Search nodes'), { target: { value: 'multi' } })
    expect(
      await screen.findByRole('heading', { name: 'The Port map canvas did not load' }),
    ).toBeVisible()
    fixture.setOffline(false)
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }))
    const recovered = await screen.findByRole('application', { name: 'Port map canvas' })
    await waitFor(() =>
      expect(recovered.querySelectorAll('.react-flow__node').length).toBeGreaterThan(0),
    )
  })
})

describe('the Port map canvas cap', () => {
  let fixture: ConsoleFixture

  beforeAll(async () => {
    installFlowStubs()
    fixture = await bootConsole({ build: true, afterBuild: seedBulkGraph })
  }, 60000)

  afterAll(() => {
    fixture.cleanup()
    for (const restore of flowStubRestores.splice(0)) restore()
    vi.unstubAllGlobals()
  })

  it('caps the drawn set at 300 and says to narrow the filter', async () => {
    renderConsole(fixture)
    fireEvent.keyDown(window, { key: 'g' })
    fireEvent.keyDown(window, { key: 'm' })
    await screen.findByLabelText('Tier')
    fireEvent.click(screen.getByRole('button', { name: 'Canvas' }))
    const canvas = await screen.findByRole('application', { name: 'Port map canvas' })
    expect(await screen.findByText(/Cap reached: 313 nodes match/)).toBeVisible()
    await waitFor(() => expect(canvas.querySelectorAll('.react-flow__node').length).toBe(300))
    fireEvent.click(screen.getByRole('button', { name: 'Narrow the filter' }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Search nodes')))
  }, 60000)
})
