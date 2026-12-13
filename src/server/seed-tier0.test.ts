import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GraphStore } from '../core/graph/store.ts'
import { loadPortItems } from '../core/registry/items.ts'
import { CACHE_DIR, DB_FILE, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import type { Node } from '../shared/contracts.ts'
import { createServerApp, type ServerApp } from './app.ts'

const roots: string[] = []
const servers: ServerApp[] = []
const ORIGIN = 'http://127.0.0.1:4319'
const ISO = '2026-12-13T00:00:00.000Z'

function capability(id: string, label: string, section: string): Node {
  return {
    id,
    repo: id.slice(0, id.indexOf(':')),
    kind: 'Capability',
    label,
    props: { tier: 'tier0', section, counterpart: 'unknown' },
    provenance: 'parsed',
    extractor: 'fixture',
  }
}

function testWorkspace(nodes: Node[] | null): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-seed-route-'))
  roots.push(root)
  mkdirSync(join(root, CACHE_DIR), { recursive: true })
  mkdirSync(join(root, 'registry', 'items'), { recursive: true })
  const workspace = workspaceFrom(root, {
    schemaVersion: 1,
    repositories: [
      {
        name: 'agent-desk',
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
  if (nodes !== null) {
    const store = new GraphStore(join(workspace.cacheDir, DB_FILE))
    try {
      const build = store.createBuild({
        builtAt: ISO,
        substrate: 'graphify',
        repos: {
          'agent-desk': { commit: 'aaaaaaa111', exportedAt: ISO },
          'nexuus-bot': { commit: 'bbbbbbb222', exportedAt: ISO },
        },
      })
      store.writeGraph(build.id, nodes, [])
      store.setCurrentBuild(build.id)
    } finally {
      store.close()
    }
  }
  return workspace
}

async function boot(
  nodes: Node[] | null,
): Promise<{ workspace: Workspace; server: ServerApp; cookie: string }> {
  const workspace = testWorkspace(nodes)
  const server = createServerApp({
    workspace,
    version: '0.1.0',
    port: 4319,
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
  method: 'GET' | 'POST' = 'GET',
): Promise<{ status: number; json: never }> {
  const res = await server.app.request(`${ORIGIN}${path}`, {
    method,
    headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
    ...(method === 'POST' ? { body: JSON.stringify({}) } : {}),
  })
  return { status: res.status, json: (await res.json()) as never }
}

interface SeedBody {
  createdIds: string[]
  skipped: Array<{ nodeId: string; reason: string }>
  sourceRepo: string
}

interface ErrorBody {
  error: { code: string; message: string; why?: string; fix?: string; preserved?: string }
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('POST /api/items/seed-tier0 (real builder, real graph store)', () => {
  it('creates one item per source Tier 0 capability, skips on rerun, and items show on the board read', async () => {
    const { workspace, server, cookie } = await boot([
      capability('agent-desk:Capability/zoom', 'Zoom', 'zoom'),
      capability('agent-desk:Capability/ask', 'Ask', 'ask'),
      capability('nexuus-bot:Capability/ask', 'Ask', 'ask'),
      capability('shared:Capability/shared-thing', 'Shared thing', 'shared-thing'),
      {
        ...capability('agent-desk:Capability/unknown', 'Unknown section', 'unknown'),
        props: { tier: 'tier0', section: 'unknown', unknown: true, counterpart: 'unknown' },
      },
    ])

    const seeded = await call(server, cookie, '/api/items/seed-tier0', 'POST')
    expect(seeded.status).toBe(200)
    const body = seeded.json as unknown as SeedBody
    expect(body).toEqual({
      createdIds: ['F-001', 'F-002'],
      skipped: [{ nodeId: 'agent-desk:Capability/unknown', reason: 'unknown-bucket' }],
      sourceRepo: 'agent-desk',
    })
    const items = loadPortItems(workspace.registryDir)
    expect(items.map((item) => [item.id, item.title, item.area, item.parity])).toEqual([
      ['F-001', 'Ask', 'ask', 'none'],
      ['F-002', 'Zoom', 'zoom', 'none'],
    ])
    expect(items.map((item) => item.sourceNodeIds)).toEqual([
      ['agent-desk:Capability/ask'],
      ['agent-desk:Capability/zoom'],
    ])

    const again = await call(server, cookie, '/api/items/seed-tier0', 'POST')
    expect(again.status).toBe(200)
    const againBody = again.json as unknown as SeedBody
    expect(againBody.createdIds).toEqual([])
    expect(againBody.skipped).toEqual([
      { nodeId: 'agent-desk:Capability/ask', reason: 'already-covered' },
      { nodeId: 'agent-desk:Capability/unknown', reason: 'unknown-bucket' },
      { nodeId: 'agent-desk:Capability/zoom', reason: 'already-covered' },
    ])
    expect(loadPortItems(workspace.registryDir)).toHaveLength(2)

    const board = await call(server, cookie, '/api/items')
    expect(board.status).toBe(200)
    const cards = (board.json as unknown as { items: Array<Record<string, unknown>> }).items
    expect(cards.map((card) => [card.itemId, card.column, card.status])).toEqual([
      ['F-001', 'waiting', 'unassessed'],
      ['F-002', 'waiting', 'unassessed'],
    ])
  })

  it('refuses coded with no graph build and writes nothing', async () => {
    const { workspace, server, cookie } = await boot(null)
    const refused = await call(server, cookie, '/api/items/seed-tier0', 'POST')
    expect(refused.status).toBe(409)
    const body = refused.json as unknown as ErrorBody
    expect(body.error.code).toBe('ATLAS_NO_BUILD')
    expect(body.error.fix).toBeTruthy()
    expect(readdirSync(join(workspace.registryDir, 'items'))).toEqual([])
    expect(existsSync(join(workspace.registryDir, 'items', 'F-001.json'))).toBe(false)
  })

  it('refuses coded when the build holds no source Tier 0 capabilities and writes nothing', async () => {
    const { workspace, server, cookie } = await boot([
      capability('nexuus-bot:Capability/ask', 'Ask', 'ask'),
    ])
    const refused = await call(server, cookie, '/api/items/seed-tier0', 'POST')
    expect(refused.status).toBe(409)
    const body = refused.json as unknown as ErrorBody
    expect(body.error.code).toBe('ATLAS_ITEM_SEED_EMPTY')
    expect(readdirSync(join(workspace.registryDir, 'items'))).toEqual([])
  })

  it('names the linked item ids on the Port map node detail for a seeded capability', async () => {
    const { server, cookie } = await boot([
      capability('agent-desk:Capability/ask', 'Ask', 'ask'),
      capability('agent-desk:Capability/zoom', 'Zoom', 'zoom'),
    ])
    await call(server, cookie, '/api/items/seed-tier0', 'POST')

    const linkedId = 'agent-desk:Capability/ask'
    const detail = await call(server, cookie, `/api/map/${linkedId}`)
    expect(detail.status).toBe(200)
    const body = detail.json as unknown as {
      node: { id: string }
      linkedItemIds: string[]
    }
    expect(body.node.id).toBe(linkedId)
    expect(body.linkedItemIds).toEqual(['F-001'])

    const other = await call(server, cookie, '/api/map/agent-desk:Capability/zoom')
    expect((other.json as unknown as { linkedItemIds: string[] }).linkedItemIds).toEqual(['F-002'])
  })
})
