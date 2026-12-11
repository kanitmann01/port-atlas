import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSeam, git, type Seam } from '../cli/seam.test-utils.ts'
import { GraphStore } from '../core/graph/store.ts'
import { DB_FILE, initWorkspace, loadWorkspace, type Workspace } from '../core/workspace/config.ts'
import { buildGraph } from '../extract/build.ts'
import { statusReport } from '../extract/status.ts'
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

  // A node kind no console code knows about, written through the real store.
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
    ],
    [],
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
  nodes: Array<{ id: string; repo: string; kind: string; label: string; file?: string }>
  total: number
  offset: number
  limit: number
  kinds: Array<{ value: string; count: number }>
  repositories: Array<{ value: string; count: number }>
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
    expect(body.counts.items).toBe(0)
    expect(body.counts.tickets).toBeNull()
    expect(body.counts.review).toBeNull()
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
})
