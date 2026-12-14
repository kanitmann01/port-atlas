import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { QUEUE_FILE } from '../core/queue/store.ts'
import { CACHE_DIR, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import { createServerApp, type ServerApp } from './app.ts'

const roots: string[] = []
const servers: ServerApp[] = []
const ORIGIN = 'http://127.0.0.1:4311'
const ISO = '2026-12-13T00:00:00.000Z'

function approvedCriteria() {
  return {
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
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

function writeItem(root: string, id: string, dependsOn?: string[]): void {
  writeFileSync(
    join(root, 'registry', 'items', `${id}.json`),
    JSON.stringify({
      schemaVersion: 1,
      id,
      title: `Item ${id}`,
      area: 'Ask',
      parity: 'none',
      sourceNodeIds: [`agent-desk:File/${id}.py`],
      links: [],
      tickets: [],
      criteria: approvedCriteria(),
      ...(dependsOn === undefined ? {} : { dependsOn }),
    }),
  )
}

function testWorkspace(): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-queue-'))
  roots.push(root)
  mkdirSync(join(root, CACHE_DIR), { recursive: true })
  mkdirSync(join(root, 'registry', 'items'), { recursive: true })
  writeItem(root, 'F-001')
  writeItem(root, 'F-002', ['F-001'])
  return workspaceFrom(root, {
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
}

async function boot(): Promise<{ workspace: Workspace; server: ServerApp; cookie: string }> {
  const workspace = testWorkspace()
  const server = createServerApp({
    workspace,
    version: '0.1.0',
    port: 4311,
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

function authed(cookie: string, body?: unknown): RequestInit {
  return {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      origin: ORIGIN,
      cookie,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

type QueueBody = {
  entries: Array<{
    itemId: string
    state: string
    ready: boolean
    blockers: Array<{ kind: string; message: string }>
    jobSheet: { itemId: string; revision: number }
    assignment?: { agentId: string }
  }>
  concurrencyLimit: number
  activeAssignments: number
}

describe('the queue HTTP surface (real builder, real handler)', () => {
  it('enqueues in dependency order, shows readiness, previews creating nothing, then assigns once', async () => {
    const { workspace, server, cookie } = await boot()
    for (const id of ['F-002', 'F-001']) {
      const res = await server.app.request(`${ORIGIN}/api/queue/${id}/enqueue`, authed(cookie, {}))
      expect(res.status, id).toBe(200)
    }
    const list = await server.app.request(`${ORIGIN}/api/queue`, authed(cookie))
    expect(list.status).toBe(200)
    const body = (await list.json()) as QueueBody
    expect(body.entries.map((entry) => entry.itemId)).toEqual(['F-001', 'F-002'])
    expect(body.entries[0]).toMatchObject({ ready: true, blockers: [] })
    expect(body.entries[1]?.ready).toBe(false)
    expect(body.entries[1]?.blockers[0]).toMatchObject({ kind: 'dependency' })
    expect(body.entries[1]?.blockers[0]?.message).toContain('F-001')
    expect(body.concurrencyLimit).toBe(1)

    const queueFile = join(workspace.registryDir, QUEUE_FILE)
    const before = readFileSync(queueFile, 'utf8')
    const preview = await server.app.request(
      `${ORIGIN}/api/queue/F-001/preview`,
      authed(cookie, { agentId: 'agent-a' }),
    )
    expect(preview.status).toBe(200)
    const previewBody = (await preview.json()) as {
      handOff: { itemId: string; agentId: string; targetPath: string; jobSheet: { itemId: string } }
    }
    expect(previewBody.handOff).toMatchObject({ itemId: 'F-001', agentId: 'agent-a' })
    expect(previewBody.handOff.jobSheet.itemId).toBe('F-001')
    expect(previewBody.handOff.targetPath).toContain('nexuus-bot')
    expect(readFileSync(queueFile, 'utf8')).toBe(before)

    const assigned = await server.app.request(
      `${ORIGIN}/api/queue/F-001/assign`,
      authed(cookie, { agentId: 'agent-a' }),
    )
    expect(assigned.status).toBe(200)
    const assignedBody = (await assigned.json()) as { entry: QueueBody['entries'][number] }
    expect(assignedBody.entry.state).toBe('assigned')
    expect(assignedBody.entry.assignment?.agentId).toBe('agent-a')

    const twice = await server.app.request(
      `${ORIGIN}/api/queue/F-001/assign`,
      authed(cookie, { agentId: 'agent-b' }),
    )
    expect(twice.status).toBe(409)

    const released = await server.app.request(
      `${ORIGIN}/api/queue/F-001/release`,
      authed(cookie, { by: 'owner' }),
    )
    expect(released.status).toBe(200)
    expect(((await released.json()) as { entry: { state: string } }).entry.state).toBe('waiting')
  })

  it('refuses enqueue for a gate-blocked item, assignment into the source, and unknown items', async () => {
    const { workspace, server, cookie } = await boot()
    writeFileSync(
      join(workspace.root, 'registry', 'items', 'F-003.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'F-003',
        title: 'No criteria',
        area: 'Ask',
        parity: 'none',
        sourceNodeIds: [],
        links: [],
        tickets: [],
      }),
    )
    const gated = await server.app.request(`${ORIGIN}/api/queue/F-003/enqueue`, authed(cookie, {}))
    expect(gated.status).toBe(409)
    expect(existsSync(join(workspace.registryDir, QUEUE_FILE))).toBe(false)

    const missing = await server.app.request(
      `${ORIGIN}/api/queue/F-999/enqueue`,
      authed(cookie, {}),
    )
    expect(missing.status).toBe(404)

    const ok = await server.app.request(`${ORIGIN}/api/queue/F-001/enqueue`, authed(cookie, {}))
    expect(ok.status).toBe(200)
    const inSource = await server.app.request(
      `${ORIGIN}/api/queue/F-001/assign`,
      authed(cookie, { agentId: 'agent-a', targetPath: join(workspace.root, 'agent-desk', 'src') }),
    )
    expect(inSource.status).toBe(409)
    const badBody = await server.app.request(
      `${ORIGIN}/api/queue/F-001/assign`,
      authed(cookie, { targetPath: 'elsewhere' }),
    )
    expect(badBody.status).toBe(400)
    const sheet = await server.app.request(`${ORIGIN}/api/queue/F-001/job-sheet`, authed(cookie))
    expect(sheet.status).toBe(200)
    expect(((await sheet.json()) as { jobSheet: { itemId: string } }).jobSheet.itemId).toBe('F-001')
  })
})
