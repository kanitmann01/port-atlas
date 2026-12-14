import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GraphStore } from '../core/graph/store.ts'
import { loadPortItems } from '../core/registry/items.ts'
import { CACHE_DIR, DB_FILE, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import type { Edge, Node } from '../shared/contracts.ts'
import { createServerApp, type ServerApp } from './app.ts'

const roots: string[] = []
const servers: ServerApp[] = []
const ORIGIN = 'http://127.0.0.1:4319'
const ISO = '2026-12-13T00:00:00.000Z'
const REPO = 'agent-desk'

function node(fields: Partial<Node> & { id: string; kind: Node['kind'] }): Node {
  return {
    repo: fields.id.slice(0, fields.id.indexOf(':')),
    label: fields.id,
    props: {},
    provenance: 'parsed',
    extractor: 'fixture',
    ...fields,
  }
}

const send = node({
  id: `${REPO}:Symbol/send`,
  kind: 'Symbol',
  label: 'send',
  file: 'src/ask.py',
  line: 10,
})
const askFile = node({
  id: `${REPO}:File/src/ask.py`,
  kind: 'File',
  label: 'ask.py',
  file: 'src/ask.py',
  line: 1,
})
const otherSymbol = node({
  id: `${REPO}:Symbol/other`,
  kind: 'Symbol',
  label: 'other',
  file: 'src/other.py',
  line: 5,
})
const otherFile = node({
  id: `${REPO}:File/src/other.py`,
  kind: 'File',
  label: 'other.py',
  file: 'src/other.py',
  line: 1,
})
const contains = (source: string, target: string): Edge => ({
  id: `e-${source}-${target}`,
  source,
  target,
  relation: 'contains',
  props: {},
  provenance: 'parsed',
})
const EDGES: Edge[] = [contains(askFile.id, send.id), contains(otherFile.id, otherSymbol.id)]
const NODES: Node[] = [askFile, send, otherFile, otherSymbol]

function testWorkspace(withBuild: boolean): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-select-route-'))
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
  if (withBuild) {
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
      store.writeGraph(build.id, NODES, EDGES)
      store.setCurrentBuild(build.id)
    } finally {
      store.close()
    }
  }
  return workspace
}

async function boot(
  withBuild: boolean,
): Promise<{ workspace: Workspace; server: ServerApp; cookie: string }> {
  const workspace = testWorkspace(withBuild)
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
  body: Record<string, unknown>,
): Promise<{ status: number; json: never }> {
  const res = await server.app.request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: (await res.json()) as never }
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('POST /api/items/select (ticket #146)', () => {
  it('derives one unit for a single-file selection and returns candidates across files', async () => {
    const { workspace, server, cookie } = await boot(true)
    const unit = await call(server, cookie, '/api/items/select', { nodeIds: [send.id] })
    expect(unit.status).toBe(200)
    expect(unit.json).toMatchObject({
      kind: 'unit',
      itemId: 'F-001',
      unitKey: `file:${REPO}:src/ask.py`,
      sourceNodeIds: [askFile.id, send.id],
    })
    expect(loadPortItems(workspace.registryDir).map((item) => item.unitKey)).toEqual([
      `file:${REPO}:src/ask.py`,
    ])

    const candidates = await call(server, cookie, '/api/items/select', {
      nodeIds: [askFile.id, otherSymbol.id],
    })
    expect(candidates.status).toBe(200)
    expect(candidates.json).toMatchObject({ kind: 'candidates' })
    expect(loadPortItems(workspace.registryDir)).toHaveLength(1)
  })

  it('refuses an empty selection, a missing build, and an overlapping derivation', async () => {
    const empty = await boot(true)
    const emptyBody = await call(empty.server, empty.cookie, '/api/items/select', {})
    expect(emptyBody.status).toBe(400)

    const noBuild = await boot(false)
    const refused = await call(noBuild.server, noBuild.cookie, '/api/items/select', {
      nodeIds: [send.id],
    })
    expect(refused.status).toBe(409)
    expect((refused.json as unknown as { error: { code: string } }).error.code).toBe(
      'ATLAS_NO_BUILD',
    )

    const overlap = await boot(true)
    writeFileSync(
      join(overlap.workspace.registryDir, 'items', 'F-001.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'F-001',
        title: 'Legacy',
        area: 'ask',
        parity: 'none',
        sourceNodeIds: [send.id],
        links: [],
        tickets: [],
      }),
      'utf8',
    )
    const conflict = await call(overlap.server, overlap.cookie, '/api/items/select', {
      nodeIds: [askFile.id],
    })
    expect(conflict.status).toBe(409)
    expect((conflict.json as unknown as { error: { code: string } }).error.code).toBe(
      'ATLAS_ITEM_DERIVE_CONFLICT',
    )
    expect(loadPortItems(overlap.workspace.registryDir)).toHaveLength(1)
  })
})
