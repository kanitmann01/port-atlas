import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSeam, git, type Seam } from '../cli/seam.test-utils.ts'
import { migrateLegacyProofQualification } from '../core/board/qualification.ts'
import { GraphStore } from '../core/graph/store.ts'
import { saveFlow } from '../core/registry/flows.ts'
import { findPortItem, savePortItem } from '../core/registry/items.ts'
import { writeProposalFixture } from '../core/review/fixture.test-utils.ts'
import { DB_FILE, initWorkspace, loadWorkspace, type Workspace } from '../core/workspace/config.ts'
import { buildGraph } from '../extract/build.ts'
import { statusReport } from '../extract/status.ts'
import { legacyProofQualification } from '../testing/acceptance-fixture.ts'
import { createServerApp, type ServerApp } from './app.ts'

const PORT = 4312
const ORIGIN = `http://127.0.0.1:${PORT}`

interface Fixture {
  seam: Seam
  workspace: Workspace
  server: ServerApp
  cookie: string
}

let fixture: Fixture

async function boot(): Promise<Fixture> {
  const seam = createSeam()
  await initWorkspace({
    root: seam.workspace,
    source: seam.source,
    target: seam.target,
    owner: 'kanitmann01',
  })
  const workspace = loadWorkspace(seam.workspace)
  const server = createServerApp({
    workspace,
    version: '0.1.0',
    port: PORT,
    env: seam.env,
    status: () => statusReport(workspace, { env: seam.env }),
    runBuild: (onProgress) => buildGraph({ workspace, env: seam.env, onProgress }),
  })
  const exchange = await server.app.request(`${ORIGIN}/api/session`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ token: server.session.token }),
  })
  const cookie = (exchange.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  const job = server.jobs.startBuild('command')
  await server.jobs.waitFor(job.id)

  // A node kind no console code knows about, and one node per tier fact, written
  // through the real store. The seam build itself adds Symbol nodes the tier
  // pass classes as tier2Kind unknown, and nothing at Tier 0, 1 or 3.
  // One seeded port item tracing to the inbox capability (ticket 122).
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
  const build = store.currentBuild()
  if (build === null) throw new Error('the fixture build did not become current')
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
        id: 'agent-desk:Module/Widget',
        repo: 'agent-desk',
        kind: 'Module',
        label: 'Widget',
        props: { tier2Kind: 'class' },
        provenance: 'parsed',
        extractor: 'fixture',
      },
      {
        id: 'agent-desk:Symbol/mystery',
        repo: 'agent-desk',
        kind: 'Symbol',
        label: 'mystery',
        props: { tier2Kind: 'unknown' },
        provenance: 'parsed',
        extractor: 'fixture',
      },
      {
        id: 'agent-desk:DataPoint/fetchInbox__userId',
        repo: 'agent-desk',
        kind: 'DataPoint',
        label: 'userId',
        props: { tier: 'tier3', name: 'userId', counterpart: 'unknown' },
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
      ...Array.from({ length: 60 }, (_, index) => ({
        id: `agent-desk:DataPoint/hub-${String(index).padStart(2, '0')}`,
        repo: 'agent-desk' as const,
        kind: 'DataPoint',
        label: `hub point ${index}`,
        props: { tier: 'tier3', name: `hub${index}`, origin: 'unknown', counterpart: 'unknown' },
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
        id: 'agent-desk:Capability/inbox|contains|agent-desk:Symbol/mystery',
        source: 'agent-desk:Capability/inbox',
        target: 'agent-desk:Symbol/mystery',
        relation: 'contains',
        props: { tier: 'tier0' },
        provenance: 'parsed',
        evidence: ['agent-desk:src/app.py:1'],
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
      ...Array.from({ length: 60 }, (_, index) => ({
        id: `agent-desk:Symbol/fetchInbox()|contains|agent-desk:DataPoint/hub-${String(index).padStart(2, '0')}`,
        source: 'agent-desk:Symbol/fetchInbox()',
        target: `agent-desk:DataPoint/hub-${String(index).padStart(2, '0')}`,
        relation: 'contains',
        props: { tier: 'tier3' },
        provenance: 'parsed' as const,
        evidence: ['agent-desk:src/multi.ts:1'],
      })),
    ],
  )
  store.close()
  return { seam, workspace, server, cookie }
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  return fixture.server.app.request(`${ORIGIN}${path}`, {
    ...init,
    headers: { origin: ORIGIN, cookie: fixture.cookie, ...(init.headers ?? {}) },
  })
}

interface MapPage {
  nodes: Array<{
    id: string
    repo: string
    kind: string
    label: string
    file?: string
    tiers: string[]
    connectionCounts?: Array<{
      direction: string
      relation: string
      otherKind: string
      otherTier2Kind: string | null
      count: number
    }>
    linkedItems?: Array<{ id: string; status: string }>
    ancestorCapability?: { id: string; label: string } | null
    capability?: {
      screens: number
      actions: number
      files: number
      counterpart: { id: string; label: string } | null
    }
  }>
  total: number
  offset: number
  limit: number
  graphTotal: number
  kinds: Array<{ value: string; count: number }>
  repositories: Array<{ value: string; count: number }>
  tiers: Array<{ value: string; count: number }>
  folders: Array<{ value: string; count: number }>
}

beforeAll(async () => {
  fixture = await boot()
}, 60000)

afterAll(() => {
  fixture.server.close()
  fixture.seam.cleanup()
})

describe('the map resource', () => {
  it('lists a page with the totals and the kind and repository options from the data', async () => {
    const response = await call('/api/map?limit=3')
    expect(response.status).toBe(200)
    const page = (await response.json()) as MapPage
    expect(page.nodes).toHaveLength(3)
    expect(page.total).toBeGreaterThan(3)
    expect(page.limit).toBe(3)
    expect(page.offset).toBe(0)
    const repos = page.repositories.map((entry) => entry.value).sort()
    expect(repos).toEqual(['agent-desk', 'nexuus-bot'])
    expect(page.kinds.map((entry) => entry.value)).toEqual(
      expect.arrayContaining(['File', 'Symbol']),
    )
    const sum = page.repositories.reduce((total, entry) => total + entry.count, 0)
    expect(sum).toBe(page.total)
  })

  it('filters by repository on the server', async () => {
    const page = (await (await call('/api/map?repo=agent-desk&limit=500')).json()) as MapPage
    expect(page.nodes.length).toBeGreaterThan(0)
    expect(page.nodes.every((node) => node.repo === 'agent-desk')).toBe(true)
    expect(page.total).toBe(page.nodes.length)
  })

  it('filters by kind on the server', async () => {
    const page = (await (await call('/api/map?kind=File&limit=500')).json()) as MapPage
    expect(page.nodes.length).toBeGreaterThan(0)
    expect(page.nodes.every((node) => node.kind === 'File')).toBe(true)
  })

  it('searches on the server and pages the matches', async () => {
    const all = (await (await call('/api/map?limit=500')).json()) as MapPage
    const wanted = all.nodes.find((node) => node.label.length > 3)
    if (wanted === undefined) throw new Error('the fixture has no labelled node')
    const query = wanted.label.slice(0, 3)
    const first = (await (
      await call(`/api/map?q=${encodeURIComponent(query)}&limit=2`)
    ).json()) as MapPage
    expect(first.total).toBeGreaterThan(0)
    expect(first.nodes.length).toBeLessThanOrEqual(2)
    expect(
      first.nodes.every((node) =>
        `${node.id} ${node.label}`.toLowerCase().includes(query.toLowerCase()),
      ),
    ).toBe(true)
    const second = (await (
      await call(`/api/map?q=${encodeURIComponent(query)}&limit=2&offset=2`)
    ).json()) as MapPage
    expect(second.total).toBe(first.total)
    const ids = new Set(first.nodes.map((node) => node.id))
    expect(second.nodes.every((node) => !ids.has(node.id))).toBe(true)
  })

  it('shows an unknown node kind in the options without console changes', async () => {
    const page = (await (await call('/api/map?kind=Zodiac')).json()) as MapPage
    expect(page.nodes.map((node) => node.id)).toEqual(['nexuus-bot:Zodiac/orion-1'])
    const kinds = page.kinds.find((entry) => entry.value === 'Zodiac')
    expect(kinds?.count).toBe(1)
  })

  it('returns tier counts for the whole build beside kinds and repositories', async () => {
    const page = (await (await call('/api/map?limit=1')).json()) as MapPage
    const counts = new Map(page.tiers.map((entry) => [entry.value, entry.count]))
    // Whole build, never the page: three capabilities and 61 data points were seeded.
    expect(counts.get('tier0')).toBe(3)
    expect(counts.get('tier3')).toBe(61)
    // Tier 1 counts the distinct endpoints of tier1 edges: the seeded file and
    // the symbol its edge triggers, nothing else in this build carries one.
    expect(counts.get('tier1')).toBe(2)
    // Tier 2 breakdown by tier2Kind: the seeded function and class, plus the
    // unknown symbols the real build pass classed, seeded and seam alike.
    expect(counts.get('tier2:function')).toBe(1)
    expect(counts.get('tier2:class')).toBe(1)
    expect(counts.get('tier2:unknown')).toBeGreaterThanOrEqual(1)
    const parent = counts.get('tier2') ?? 0
    const breakdown =
      (counts.get('tier2:function') ?? 0) +
      (counts.get('tier2:class') ?? 0) +
      (counts.get('tier2:unknown') ?? 0)
    expect(parent).toBe(breakdown)
    expect(page.tiers.map((entry) => entry.value)).toContain('tier1')
  })

  it('carries the tiers of each node on the list row itself', async () => {
    const page = (await (await call('/api/map?limit=500')).json()) as MapPage
    const byId = new Map(page.nodes.map((node) => [node.id, node.tiers]))
    expect(byId.get('agent-desk:Capability/inbox')).toEqual(['tier0'])
    expect(byId.get('agent-desk:DataPoint/fetchInbox__userId')).toEqual(['tier3'])
    // One node can sit in two tiers: the seeded symbol is a Tier 2 function and
    // an endpoint of a Tier 1 edge, so both tiers ride on its row.
    expect(byId.get('agent-desk:Symbol/fetchInbox()')).toEqual(['tier1', 'tier2'])
    expect(byId.get('agent-desk:File/src/multi.ts')).toEqual(['tier1'])
    expect(byId.get('agent-desk:Module/Widget')).toEqual(['tier2'])
    expect(byId.get('nexuus-bot:Zodiac/orion-1')).toEqual([])
    expect(page.nodes.every((node) => Array.isArray(node.tiers))).toBe(true)
  })

  it('filters by tier on the server, including the edge-only Tier 1', async () => {
    const tier1 = (await (await call('/api/map?tier=tier1&limit=500')).json()) as MapPage
    expect(tier1.nodes.map((node) => node.id)).toEqual([
      'agent-desk:File/src/multi.ts',
      'agent-desk:Symbol/fetchInbox()',
    ])
    expect(tier1.total).toBe(2)
    // Facets still describe the whole build while a tier filter is active.
    expect(tier1.tiers.find((entry) => entry.value === 'tier0')?.count).toBe(3)

    const tier0 = (await (await call('/api/map?tier=tier0&limit=500')).json()) as MapPage
    expect(tier0.nodes.map((node) => node.id)).toEqual([
      'agent-desk:Capability/inbox',
      'agent-desk:Capability/unknown',
      'nexuus-bot:Capability/inbox',
    ])

    const tier3 = (await (await call('/api/map?tier=tier3&limit=500')).json()) as MapPage
    expect(tier3.total).toBe(61)
    expect(tier3.nodes.map((node) => node.id)).toContain('agent-desk:DataPoint/fetchInbox__userId')

    const functions = (await (await call('/api/map?tier=tier2:function')).json()) as MapPage
    expect(functions.nodes.map((node) => node.id)).toEqual(['agent-desk:Symbol/fetchInbox()'])

    const tier2 = (await (await call('/api/map?tier=tier2&limit=500')).json()) as MapPage
    expect(tier2.nodes.every((node) => node.tiers.includes('tier2'))).toBe(true)
    expect(tier2.total).toBe(tier2.nodes.length)
    expect(tier2.total).toBeGreaterThanOrEqual(3)
  })

  it('combines the tier filter with repository, kind and search', async () => {
    const wrongRepo = (await (
      await call('/api/map?tier=tier1&repo=nexuus-bot&limit=500')
    ).json()) as MapPage
    expect(wrongRepo.total).toBe(0)
    const kindOnly = (await (
      await call('/api/map?tier=tier1&kind=Symbol&limit=500')
    ).json()) as MapPage
    expect(kindOnly.nodes.map((node) => node.id)).toEqual(['agent-desk:Symbol/fetchInbox()'])
    const searched = (await (await call('/api/map?tier=tier1&q=multi&limit=500')).json()) as MapPage
    expect(searched.nodes.map((node) => node.id)).toEqual(['agent-desk:File/src/multi.ts'])
  })

  it('answers an unknown tier as an empty page with the facets intact', async () => {
    const page = (await (await call('/api/map?tier=tier9&limit=500')).json()) as MapPage
    expect(page.nodes).toEqual([])
    expect(page.total).toBe(0)
    expect(page.tiers.length).toBeGreaterThan(0)
  })

  it('carries the node tiers on the detail answer too', async () => {
    const detail = (await (await call('/api/map/agent-desk:Symbol/fetchInbox()')).json()) as {
      node: { id: string; tiers: string[] }
    }
    expect(detail.node.tiers).toEqual(['tier1', 'tier2'])
  })

  it('answers one node with its commit and its edges', async () => {
    const response = await call('/api/map/nexuus-bot:File/src/app.ts')
    expect(response.status).toBe(200)
    const detail = (await response.json()) as {
      node: { id: string; kind: string; repo: string }
      commit: string | null
      edges: Array<{
        relation: string
        direction: string
        other: { id: string; label: string; kind: string }
      }>
    }
    expect(detail.node.id).toBe('nexuus-bot:File/src/app.ts')
    expect(detail.node.kind).toBe('File')
    expect(detail.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(detail.edges.length).toBeGreaterThan(0)
    const contains = detail.edges.find((edge) => edge.relation === 'contains')
    expect(contains?.direction).toBe('out')
    expect(contains?.other.kind).toBe('Symbol')
    expect(contains?.other.label).not.toBe('')
  })

  it('answers 404 with a code for an unknown node', async () => {
    const response = await call('/api/map/nexuus-bot:File/no_such_file')
    expect(response.status).toBe(404)
    const body = (await response.json()) as { error: { code: string } }
    expect(body.error.code).toBe('CONSOLE_NODE_NOT_FOUND')
  })

  it('answers the rail counts: a real map count, a known zero, unknown empty', async () => {
    const response = await call('/api/counts')
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      counts: Record<string, number | null>
    }
    const page = (await (await call('/api/map?limit=1')).json()) as MapPage
    expect(body.counts.map).toBe(page.total)
    // The fixture seeds one port item (ticket 122), so the count is a real one.
    expect(body.counts.items).toBe(1)
    expect(body.counts.tickets).toBeNull()
    // Ticket #103: the review queue source exists, so its empty queue is a
    // real zero; tickets stay unknown until the first sync fills them.
    expect(body.counts.review).toBe(0)
  })

  it('carries capability facts, counterpart and linked item on capability rows', async () => {
    const page = (await (
      await call('/api/map?kind=Capability&repo=agent-desk&limit=500')
    ).json()) as MapPage
    const byId = new Map(page.nodes.map((node) => [node.id, node]))
    const inbox = byId.get('agent-desk:Capability/inbox')
    expect(inbox?.capability).toEqual({
      screens: 1,
      actions: 1,
      files: 1,
      counterpart: { id: 'nexuus-bot:Capability/inbox', label: 'Inbox' },
    })
    expect(inbox?.linkedItems).toEqual([{ id: 'F-001', status: 'unassessed' }])
    const unknown = byId.get('agent-desk:Capability/unknown')
    expect(unknown?.capability).toEqual({ screens: 1, actions: 0, files: 0, counterpart: null })
    expect(unknown?.linkedItems).toEqual([])
    // Folders facet and the demoted graph total ride the same answer.
    expect(page.folders.map((entry) => entry.value)).toContain('src')
    expect(page.graphTotal).toBeGreaterThan(0)
  })

  it('pages one hop from a parent in either direction, matching the unpaged hop', async () => {
    const parent = encodeURIComponent('agent-desk:Capability/inbox')
    const all = (await (
      await call(`/api/map?parent=${parent}&relation=contains&direction=out&limit=500`)
    ).json()) as MapPage
    expect(all.total).toBe(2)
    const first = (await (
      await call(`/api/map?parent=${parent}&relation=contains&direction=out&limit=1&offset=0`)
    ).json()) as MapPage
    const second = (await (
      await call(`/api/map?parent=${parent}&relation=contains&direction=out&limit=1&offset=1`)
    ).json()) as MapPage
    expect([...first.nodes, ...second.nodes].map((node) => node.id)).toEqual(
      all.nodes.map((node) => node.id),
    )
    expect(second.total).toBe(all.total)

    const actionParent = encodeURIComponent('agent-desk:Action/_inbox_fetch')
    const readFrom = (await (
      await call(`/api/map?parent=${actionParent}&relation=contains&direction=in&limit=500`)
    ).json()) as MapPage
    expect(readFrom.nodes.map((node) => node.id)).toEqual(['agent-desk:File/src/multi.ts'])

    const screenParent = encodeURIComponent('agent-desk:Screen/inbox')
    const triggered = (await (
      await call(`/api/map?parent=${screenParent}&relation=triggers&direction=out&limit=500`)
    ).json()) as MapPage
    expect(triggered.nodes.map((node) => node.id)).toEqual(['agent-desk:Action/_inbox_fetch'])
  })

  it('pages a hub parent without losing or repeating neighbours', async () => {
    const parent = encodeURIComponent('agent-desk:Symbol/fetchInbox()')
    const all = (await (
      await call(`/api/map?parent=${parent}&relation=contains&direction=out&limit=500`)
    ).json()) as MapPage
    expect(all.total).toBe(61)
    const seen = new Set<string>()
    for (const offset of [0, 20, 40, 60]) {
      const page = (await (
        await call(
          `/api/map?parent=${parent}&relation=contains&direction=out&limit=20&offset=${offset}`,
        )
      ).json()) as MapPage
      expect(page.total).toBe(61)
      for (const node of page.nodes) seen.add(node.id)
    }
    expect(seen.size).toBe(61)
  })

  it('carries grouped connection counts on list rows', async () => {
    const page = (await (
      await call(`/api/map?q=${encodeURIComponent('multi.ts')}&kind=File&limit=500`)
    ).json()) as MapPage
    const file = page.nodes.find((node) => node.id === 'agent-desk:File/src/multi.ts')
    const containsSymbol = file?.connectionCounts?.find(
      (entry) =>
        entry.direction === 'out' && entry.relation === 'contains' && entry.otherKind === 'Symbol',
    )
    expect(containsSymbol?.count).toBeGreaterThanOrEqual(1)
    const containsAction = file?.connectionCounts?.find(
      (entry) =>
        entry.direction === 'out' && entry.relation === 'contains' && entry.otherKind === 'Action',
    )
    expect(containsAction?.count).toBe(1)
  })

  it('filters files by folder on the server', async () => {
    const page = (await (await call('/api/map?kind=File&folder=src&limit=500')).json()) as MapPage
    expect(page.total).toBeGreaterThan(0)
    expect(page.nodes.every((node) => node.kind === 'File' && node.file?.startsWith('src/'))).toBe(
      true,
    )
  })

  it('groups detail edges with exact counts capped at 50 per group', async () => {
    const detail = (await (
      await call(`/api/map/${encodeURIComponent('agent-desk:Symbol/fetchInbox()')}`)
    ).json()) as {
      edgeCount: number
      edgeGroups: Array<{
        direction: string
        relation: string
        otherKind: string
        tier: string
        count: number
        edges: unknown[]
      }>
      ancestorCapability: { id: string; label: string } | null
      contextItem: { id: string; status: string } | null
      linkedItemIds: string[]
    }
    expect(detail.linkedItemIds).toEqual([])
    const dataPoints = detail.edgeGroups.find(
      (group) => group.relation === 'contains' && group.otherKind === 'DataPoint',
    )
    expect(dataPoints?.tier).toBe('tier3')
    expect(dataPoints?.count).toBe(61)
    expect(dataPoints?.edges).toHaveLength(50)
    const groupedTotal = detail.edgeGroups.reduce((total, group) => total + group.count, 0)
    expect(groupedTotal).toBe(detail.edgeCount)
    // The Part-of context: the symbol sits under the seeded inbox capability.
    expect(detail.ancestorCapability).toEqual({
      id: 'agent-desk:Capability/inbox',
      label: 'Inbox',
    })
    expect(detail.contextItem).toEqual({ id: 'F-001', status: 'unassessed' })

    const orphan = (await (
      await call(`/api/map/${encodeURIComponent('nexuus-bot:Zodiac/orion-1')}`)
    ).json()) as { ancestorCapability: unknown; contextItem: unknown }
    expect(orphan.ancestorCapability).toBeNull()
    expect(orphan.contextItem).toBeNull()
  })

  it('rejects an unknown direction instead of guessing', async () => {
    const response = await call('/api/map?parent=agent-desk:Capability/inbox&direction=sideways')
    expect(response.status).toBe(400)
  })

  it('recomputes the cached tier facets when the build grows', async () => {
    const before = (await (await call('/api/map?limit=1')).json()) as MapPage
    expect(before.tiers.find((entry) => entry.value === 'tier0')?.count).toBe(3)
    const store = new GraphStore(join(fixture.workspace.cacheDir, DB_FILE))
    try {
      const build = store.currentBuild()
      if (build === null) throw new Error('the fixture build did not become current')
      store.writeGraph(
        build.id,
        [
          {
            id: 'agent-desk:Capability/late',
            repo: 'agent-desk',
            kind: 'Capability',
            label: 'Late',
            props: { tier: 'tier0', section: 'late', counterpart: 'unknown' },
            provenance: 'parsed',
            extractor: 'fixture',
          },
        ],
        [],
      )
    } finally {
      store.close()
    }
    const after = (await (await call('/api/map?limit=1')).json()) as MapPage
    expect(after.tiers.find((entry) => entry.value === 'tier0')?.count).toBe(4)
    expect(after.graphTotal).toBe(before.graphTotal + 1)
  })

  it('pages a both-direction parent hop matching the unpaged hop (ticket 125)', async () => {
    const parent = encodeURIComponent('agent-desk:Symbol/fetchInbox()')
    const all = (await (
      await call(`/api/map?parent=${parent}&direction=both&limit=500`)
    ).json()) as MapPage
    // 61 contained data points out (60 hub points plus userId), one
    // triggering file in.
    expect(all.total).toBe(63)
    const paged: string[] = []
    for (const offset of [0, 20, 40, 60]) {
      const page = (await (
        await call(`/api/map?parent=${parent}&direction=both&limit=20&offset=${offset}`)
      ).json()) as MapPage
      expect(page.total).toBe(all.total)
      paged.push(...page.nodes.map((node) => node.id))
    }
    expect(paged).toEqual(all.nodes.map((node) => node.id))
    // One row per edge: the file both contains and triggers the symbol, so
    // it appears twice among the 63 neighbours.
    expect(paged).toHaveLength(63)
    expect(new Set(paged).size).toBe(62)
    expect(paged.filter((id) => id === 'agent-desk:File/src/multi.ts')).toHaveLength(2)
  })

  it('keeps the search total past the last page and at a zero limit (ticket 125)', async () => {
    const first = (await (
      await call(`/api/map?q=${encodeURIComponent('hub')}&limit=2`)
    ).json()) as MapPage
    expect(first.total).toBeGreaterThan(2)
    const pastEnd = (await (
      await call(`/api/map?q=${encodeURIComponent('hub')}&limit=2&offset=100000`)
    ).json()) as MapPage
    expect(pastEnd.nodes).toEqual([])
    expect(pastEnd.total).toBe(first.total)
    const zeroLimit = (await (
      await call(`/api/map?q=${encodeURIComponent('hub')}&limit=0`)
    ).json()) as MapPage
    expect(zeroLimit.nodes).toEqual([])
    expect(zeroLimit.total).toBe(first.total)
  })

  it('reads a lone tier total from the facets as the build grows (ticket 125)', async () => {
    const before = (await (await call('/api/map?tier=tier0&limit=500')).json()) as MapPage
    expect(before.total).toBe(before.nodes.length)
    const store = new GraphStore(join(fixture.workspace.cacheDir, DB_FILE))
    try {
      const build = store.currentBuild()
      if (build === null) throw new Error('the fixture build did not become current')
      store.writeGraph(
        build.id,
        [
          {
            id: 'agent-desk:Capability/grown125',
            repo: 'agent-desk',
            kind: 'Capability',
            label: 'Grown125',
            props: { tier: 'tier0', section: 'grown125', counterpart: 'unknown' },
            provenance: 'parsed',
            extractor: 'fixture',
          },
        ],
        [],
      )
    } finally {
      store.close()
    }
    const after = (await (await call('/api/map?tier=tier0&limit=500')).json()) as MapPage
    expect(after.total).toBe(before.total + 1)
    expect(after.nodes.map((node) => node.id)).toContain('agent-desk:Capability/grown125')
    expect(after.tiers.find((entry) => entry.value === 'tier0')?.count).toBe(after.total)
  })

  it('reports the status fresh, then stale after a commit', async () => {
    const fresh = (await (await call('/api/status')).json()) as {
      stale: boolean
      build: { id: string } | null
      repositories: Array<{
        name: string
        pinnedCommit: string | null
        head: string | null
        stale: boolean
      }>
      job: unknown
    }
    expect(fresh.build).not.toBeNull()
    expect(fresh.stale).toBe(false)
    expect(fresh.job).toBeNull()

    git(fixture.seam.source, 'commit', '--allow-empty', '-q', '-m', 'move the source')
    const stale = (await (await call('/api/status')).json()) as typeof fresh
    expect(stale.stale).toBe(true)
    const source = stale.repositories.find((repo) => repo.name === 'agent-desk')
    expect(source?.stale).toBe(true)
    expect(source?.head).not.toBe(source?.pinnedCommit)
  })

  it('hides pending mapping edges by default and serves them only with proposed=1 (ticket #18)', async () => {
    writeProposalFixture(fixture.workspace.cacheDir, {
      runId: 'run-map18',
      id: 'P-001',
      kind: 'ports_to',
      createdAt: '2026-12-13T10:00:00.000Z',
      item: 'F-001',
      content: {
        itemId: 'F-001',
        conformance: [
          {
            tier: 'tier0',
            outcome: 'matched',
            sourcePointer: 'agent-desk:Capability/inbox',
            targetPointer: 'nexuus-bot:Zodiac/orion-1',
            evidence: ['agent-desk:Capability/inbox'],
          },
        ],
      },
    })
    const plain = (await (await call('/api/map?limit=5')).json()) as MapPage & {
      proposedEdges?: unknown[]
    }
    expect(plain.proposedEdges).toBeUndefined()
    const asked = (await (await call('/api/map?limit=5&proposed=1')).json()) as MapPage & {
      proposedEdges?: Array<{ source: string; target: string; tier: string; outcome: string }>
    }
    expect(asked.proposedEdges).toEqual([
      {
        id: 'proposed-run-map18/P-001-tier0',
        source: 'agent-desk:Capability/inbox',
        target: 'nexuus-bot:Zodiac/orion-1',
        relation: 'ports_to',
        tier: 'tier0',
        outcome: 'matched',
      },
    ])

    // Accepting through the real handler records conformance on the item and
    // the proposal stops being a dashed candidate: confirmed draws from proof.
    const decided = await call('/api/review/run-map18/P-001/decide', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'accept' }),
    })
    expect(decided.status).toBe(200)
    const body = (await decided.json()) as { conformanceItemIds?: string[] }
    expect(body.conformanceItemIds).toEqual(['F-001'])
    expect(findPortItem(fixture.workspace.registryDir, 'F-001')?.proof?.tiers).toEqual([
      {
        tier: 'tier0',
        outcome: 'matched',
        sourcePointer: 'agent-desk:Capability/inbox',
        targetPointer: 'nexuus-bot:Zodiac/orion-1',
      },
    ])
    const after = (await (await call('/api/map?limit=5&proposed=1')).json()) as MapPage & {
      proposedEdges?: unknown[]
    }
    expect(after.proposedEdges).toEqual([])
  })

  it('keeps historical incomplete F-004-shape mapping content readable in proposed edges (issue #189)', async () => {
    writeProposalFixture(fixture.workspace.cacheDir, {
      runId: 'run-map189',
      id: 'P-001',
      kind: 'ports_to',
      createdAt: '2026-12-13T10:00:00.000Z',
      item: 'F-001',
      content: {
        itemId: 'F-001',
        conformance: [
          {
            tier: 'tier0',
            outcome: 'matched',
            sourcePointer: 'agent-desk:Capability/inbox',
            targetPointer: 'nexuus-bot:Capability/inbox',
            evidence: ['agent-desk:Capability/inbox'],
          },
          {
            tier: 'tier1',
            outcome: 'matched',
            sourcePointer: 'agent-desk:Screen/inbox',
            targetPointer: 'nexuus-bot:Screen/inbox',
            evidence: ['agent-desk:Screen/inbox'],
          },
          {
            tier: 'tier3',
            outcome: 'matched',
            sourcePointer: 'agent-desk:DataPoint/fetchInbox__userId',
            targetPointer: 'nexuus-bot:DataPoint/zoom',
            evidence: ['agent-desk:DataPoint/fetchInbox__userId'],
          },
        ],
        rationale: 'tier2 claimed matched but omitted',
      },
    })
    const response = await call('/api/map?limit=5&proposed=1')
    expect(response.status).toBe(200)
    const body = (await response.json()) as MapPage & {
      proposedEdges?: Array<{ tier: string; outcome: string; source: string; target: string }>
    }
    expect(body.proposedEdges?.map((edge) => edge.tier)).toEqual(['tier0', 'tier1', 'tier3'])
    expect(body.proposedEdges?.map((edge) => edge.outcome)).toEqual([
      'matched',
      'matched',
      'matched',
    ])
  })

  it('serves D35 outcomes and a legacy excepted record on proposed edges unchanged', async () => {
    writeProposalFixture(fixture.workspace.cacheDir, {
      runId: 'run-map197',
      id: 'P-001',
      kind: 'ports_to',
      createdAt: '2026-12-13T10:00:00.000Z',
      item: 'F-001',
      content: {
        itemId: 'F-001',
        conformance: [
          {
            tier: 'tier0',
            outcome: 'mismatched',
            sourcePointer: 'agent-desk:Capability/inbox',
            targetPointer: 'nexuus-bot:Zodiac/orion-1',
            evidence: ['agent-desk:Capability/inbox'],
          },
          {
            tier: 'tier1',
            outcome: 'excepted',
            sourcePointer: 'agent-desk:Capability/inbox',
            targetPointer: 'nexuus-bot:Zodiac/orion-1',
            evidence: ['agent-desk:Capability/inbox'],
          },
          {
            tier: 'tier2',
            outcome: 'extraction-unavailable',
            sourcePointer: 'agent-desk:Symbol/parse',
            evidence: ['agent-desk:Symbol/parse'],
            rationale: 'tier not present in source/target extraction',
          },
        ],
        exceptions: [
          {
            tier: 'tier1',
            sourceBehaviour: 'source tier not extracted',
            targetDifference: 'target tier not extracted',
            reason: 'tier not present in source/target extraction',
          },
        ],
      },
    })
    const response = await call('/api/map?limit=5&proposed=1')
    expect(response.status).toBe(200)
    const body = (await response.json()) as MapPage & {
      proposedEdges?: Array<{ id: string; tier: string; outcome: string; target: string }>
    }
    const own = (body.proposedEdges ?? []).filter((edge) => edge.id.includes('run-map197'))
    expect(own.map((edge) => edge.tier)).toEqual(['tier0', 'tier1'])
    expect(own.map((edge) => edge.outcome)).toEqual(['mismatched', 'excepted'])
  })

  it('serves an accepted registry flow in the Flow picker and its step detail (ticket #18)', async () => {
    saveFlow(fixture.workspace.registryDir, {
      schemaVersion: 1,
      id: 'agent-desk:Flow/sign-in',
      name: 'Sign in',
      kind: 'ticket-spec',
      sourceDocument: {
        repository: 'agent-desk',
        path: 'docs/PRD.md',
        startLine: 3,
        endLine: 5,
      },
      provenance: 'confirmed',
      steps: [
        {
          index: 1,
          text: 'Open the sign-in screen',
          evidence: { repository: 'agent-desk', path: 'docs/PRD.md', startLine: 3, endLine: 4 },
          mentions: [],
        },
        {
          index: 2,
          text: 'Submit the form',
          evidence: { repository: 'agent-desk', path: 'docs/PRD.md', startLine: 5, endLine: 5 },
          mentions: [],
        },
      ],
    })
    const page = (await (await call('/api/map?kind=Flow&limit=500')).json()) as MapPage
    const flow = page.nodes.find((node) => node.id === 'agent-desk:Flow/sign-in') as
      | { provenance: string; props: { stepCount: number } }
      | undefined
    expect(flow?.provenance).toBe('confirmed')
    expect(flow?.props.stepCount).toBe(2)

    const detail = (await (
      await call(`/api/map/${encodeURIComponent('agent-desk:Flow/sign-in')}`)
    ).json()) as { edges: Array<{ relation: string; direction: string; other: { id: string } }> }
    expect(detail.edges.map((edge) => edge.other.id)).toEqual([
      'agent-desk:FlowStep/sign-in/1',
      'agent-desk:FlowStep/sign-in/2',
    ])
    const step = (await (
      await call(`/api/map/${encodeURIComponent('agent-desk:FlowStep/sign-in/2')}`)
    ).json()) as { node: { label: string; props: Record<string, unknown> } }
    expect(step.node.label).toBe('Submit the form')
    expect(step.node.props.index).toBe(2)
  })

  it('does not report a hand-written legacy proof as verified on map linked items until migrated', async () => {
    const registryDir = fixture.workspace.registryDir
    savePortItem(registryDir, {
      schemaVersion: 1,
      id: 'F-002',
      title: 'Hand-written proof item',
      area: 'inbox',
      parity: 'none',
      sourceNodeIds: ['agent-desk:Capability/inbox'],
      links: [],
      tickets: [],
      proof: {
        behaviourChecks: [
          { kind: 'unit', name: 'old check', result: 'passed', evidence: 'old log' },
        ],
        tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
          tier,
          outcome: 'matched' as const,
          sourcePointer: `agent-desk:${tier}`,
          targetPointer: `nexuus-bot:${tier}`,
        })),
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 0 },
        ownerConfirmation: { by: 'owner', at: '2026-12-13T00:00:00.000Z' },
        qualification: legacyProofQualification(),
      },
    })
    const before = (await (
      await call('/api/map?kind=Capability&repo=agent-desk&limit=500')
    ).json()) as MapPage
    const inboxBefore = before.nodes.find((node) => node.id === 'agent-desk:Capability/inbox')
    expect(inboxBefore?.linkedItems).toContainEqual({ id: 'F-002', status: 'inreview' })
    migrateLegacyProofQualification({
      registryDir,
      itemId: 'F-002',
      identity: 'owner',
      by: 'owner',
    })
    const after = (await (
      await call('/api/map?kind=Capability&repo=agent-desk&limit=500')
    ).json()) as MapPage
    const inboxAfter = after.nodes.find((node) => node.id === 'agent-desk:Capability/inbox')
    expect(inboxAfter?.linkedItems).toContainEqual({ id: 'F-002', status: 'verified' })
  })
})
