import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GraphStore } from '../core/graph/store.ts'
import { saveFeatures } from '../core/registry/features.ts'
import { savePortItem } from '../core/registry/items.ts'
import { CACHE_DIR, DB_FILE, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import type { DiscoveredFeature } from '../shared/proposal.ts'
import { createServerApp, type ServerApp } from './app.ts'

const roots: string[] = []
const servers: ServerApp[] = []
const ORIGIN = 'http://127.0.0.1:4318'
const ISO = '2026-12-13T00:00:00.000Z'
const REPO = 'agent-desk'

const sendId = `${REPO}:Symbol/send`
const otherId = `${REPO}:Symbol/other`
const askFileId = `${REPO}:File/src/ask.py`

function feature(fields: Partial<DiscoveredFeature> & { id: string }): DiscoveredFeature {
  return {
    signature: `tier2|${fields.id}|${fields.sourceNodeIds?.join(',') ?? sendId}`,
    tier: 'tier2',
    title: `Feature ${fields.id}`,
    area: 'ask',
    sourceNodeIds: [sendId],
    evidence: [`${REPO}:src/ask.py:1`],
    confidence: 0.8,
    proposalKey: 'run-x/P-001',
    acceptedAt: ISO,
    acceptedBy: 'owner',
    ...fields,
  }
}

function testWorkspace(): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-features-map-'))
  roots.push(root)
  mkdirSync(join(root, CACHE_DIR), { recursive: true })
  mkdirSync(join(root, 'registry', 'items'), { recursive: true })
  const workspace = workspaceFrom(root, {
    schemaVersion: 1,
    repositories: [
      {
        name: REPO,
        path: join(root, 'agent-desk'),
        role: 'source',
        github: { owner: 'kanitmann01', name: 'agent-desk' },
      },
      {
        name: 'nexuus-bot',
        path: join(root, 'nexuus-bot'),
        role: 'target',
        github: { owner: 'kanitmann01', name: 'nexuus-bot' },
      },
    ],
    adapters: { substrate: 'graphify' },
    runner: 'hermes',
  })
  const store = new GraphStore(join(workspace.cacheDir, DB_FILE))
  try {
    const build = store.createBuild({
      builtAt: ISO,
      substrate: 'graphify',
      repos: {
        [REPO]: { commit: 'aaaaaaa111', exportedAt: ISO },
        'nexuus-bot': { commit: 'bbbbbbb222', exportedAt: ISO },
      },
    })
    store.writeGraph(
      build.id,
      [
        {
          id: askFileId,
          repo: REPO,
          kind: 'File',
          label: 'ask.py',
          file: 'src/ask.py',
          props: {},
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: sendId,
          repo: REPO,
          kind: 'Symbol',
          label: 'send',
          file: 'src/ask.py',
          line: 10,
          props: { tier2Kind: 'function' },
          provenance: 'parsed',
          extractor: 'fixture',
        },
        {
          id: otherId,
          repo: REPO,
          kind: 'Symbol',
          label: 'other',
          file: 'src/other.py',
          line: 5,
          props: { tier2Kind: 'function' },
          provenance: 'parsed',
          extractor: 'fixture',
        },
      ],
      [
        {
          id: `${askFileId}|contains|${sendId}`,
          source: askFileId,
          target: sendId,
          relation: 'contains',
          props: {},
          provenance: 'parsed',
        },
      ],
    )
    store.setCurrentBuild(build.id)
  } finally {
    store.close()
  }
  return workspace
}

async function boot(): Promise<{ workspace: Workspace; server: ServerApp; cookie: string }> {
  const workspace = testWorkspace()
  const server = createServerApp({
    workspace,
    version: '0.1.0',
    port: 4318,
    status: async () => ({
      workspace: workspace.root,
      build: null,
      stale: true,
      nodes: 0,
      repositories: [],
    }),
  })
  servers.push(server)
  const exchange = await server.app.request(`${ORIGIN}/api/session`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ token: server.session.token }),
  })
  const cookie = (exchange.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  return { workspace, server, cookie }
}

async function call(
  server: ServerApp,
  cookie: string,
  path: string,
): Promise<{ status: number; json: never }> {
  const res = await server.app.request(`${ORIGIN}${path}`, {
    headers: { origin: ORIGIN, cookie },
  })
  return { status: res.status, json: (await res.json()) as never }
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

interface FeatureRefBody {
  id: string
  title: string
  tier: string
  coverage: string
  coveredNodeCount: number
  sourceNodeCount: number
}

describe('map features enrichment and the items summary (ticket #147)', () => {
  it('annotates covered, partially covered and uncovered features on list and detail', async () => {
    const { workspace, server, cookie } = await boot()
    // One legacy item owns send, so coverage falls out of the items alone.
    savePortItem(workspace.registryDir, {
      schemaVersion: 1,
      id: 'F-001',
      title: 'Send unit',
      area: 'ask',
      parity: 'none',
      sourceNodeIds: [sendId],
      links: [],
      tickets: [],
    })
    saveFeatures(workspace.registryDir, [
      feature({ id: 'DF-001', title: 'Send only', sourceNodeIds: [sendId] }),
      feature({ id: 'DF-002', title: 'Send and other', sourceNodeIds: [sendId, otherId] }),
      feature({ id: 'DF-003', title: 'Other only', sourceNodeIds: [otherId] }),
    ])

    const detail = await call(server, cookie, `/api/map/${encodeURIComponent(sendId)}`)
    expect(detail.status).toBe(200)
    const detailBody = detail.json as unknown as { features: FeatureRefBody[] }
    expect(detailBody.features).toEqual([
      {
        id: 'DF-001',
        title: 'Send only',
        tier: 'tier2',
        coverage: 'covered',
        coveredNodeCount: 1,
        sourceNodeCount: 1,
      },
      {
        id: 'DF-002',
        title: 'Send and other',
        tier: 'tier2',
        coverage: 'partially-covered',
        coveredNodeCount: 1,
        sourceNodeCount: 2,
      },
    ])

    // The File node is touched through its file: send cites src/ask.py.
    const page = await call(server, cookie, `/api/map?kind=File&limit=500`)
    const fileBody = page.json as unknown as {
      nodes: Array<{ id: string; features?: FeatureRefBody[] }>
    }
    const askRow = fileBody.nodes.find((node) => node.id === askFileId)
    expect(askRow?.features?.map((entry) => entry.id)).toEqual(['DF-001', 'DF-002'])

    const otherDetail = await call(server, cookie, `/api/map/${encodeURIComponent(otherId)}`)
    const otherBody = otherDetail.json as unknown as { features: FeatureRefBody[] }
    expect(otherBody.features.map((entry) => [entry.id, entry.coverage])).toEqual([
      ['DF-002', 'partially-covered'],
      ['DF-003', 'uncovered'],
    ])

    const items = await call(server, cookie, '/api/items')
    const itemsBody = items.json as unknown as {
      features: { total: number; covered: number; partiallyCovered: number; uncovered: number }
      items: Array<{ itemId: string; unitKey: string | null }>
    }
    expect(itemsBody.features).toEqual({
      total: 3,
      covered: 1,
      partiallyCovered: 1,
      uncovered: 1,
    })
    expect(itemsBody.items[0]?.unitKey).toBeNull()
  })

  it('caps the features one node carries and names the exact total', async () => {
    const { workspace, server, cookie } = await boot()
    saveFeatures(
      workspace.registryDir,
      Array.from({ length: 25 }, (_, index) =>
        feature({ id: `DF-${String(index + 1).padStart(3, '0')}`, sourceNodeIds: [sendId] }),
      ),
    )
    const detail = await call(server, cookie, `/api/map/${encodeURIComponent(sendId)}`)
    const body = detail.json as unknown as { features: FeatureRefBody[]; featuresTotal?: number }
    expect(body.features).toHaveLength(20)
    expect(body.features[0]?.id).toBe('DF-001')
    expect(body.featuresTotal).toBe(25)

    const page = await call(server, cookie, `/api/map?q=send&limit=500`)
    const pageBody = page.json as unknown as {
      nodes: Array<{ id: string; features?: FeatureRefBody[]; featuresTotal?: number }>
    }
    const sendRow = pageBody.nodes.find((node) => node.id === sendId)
    expect(sendRow?.features).toHaveLength(20)
    expect(sendRow?.featuresTotal).toBe(25)
  })
})
