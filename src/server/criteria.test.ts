import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CACHE_DIR, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import { createServerApp, type ServerApp } from './app.ts'

const roots: string[] = []
const servers: ServerApp[] = []
const ORIGIN = 'http://127.0.0.1:4310'

function testWorkspace(): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-criteria-'))
  roots.push(root)
  mkdirSync(join(root, CACHE_DIR), { recursive: true })
  mkdirSync(join(root, 'registry', 'items'), { recursive: true })
  writeFileSync(
    join(root, 'registry', 'items', 'F-012.json'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'F-012',
      title: 'Zoom',
      area: 'Canvas',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/zoom.py'],
      links: [],
      tickets: [],
    }),
  )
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

async function boot(): Promise<{ server: ServerApp; cookie: string }> {
  const workspace = testWorkspace()
  const server = createServerApp({
    workspace,
    version: '0.1.0',
    port: 4310,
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
  return { server, cookie }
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

const entry = {
  id: 'zoom-follows-pointer',
  tier: 'tier2',
  currentBehaviour: 'Zoom centres on the canvas centre',
  expectedBehaviour: 'Zoom centres on the pointer',
  evidence: ['agent-desk:File/zoom.py'],
}

type GateBody = {
  criteria: { revision: number; approval?: unknown } | null
  gate: { passes: boolean; blockers: string[]; pendingNotes: string[] }
}

describe('the criteria gate HTTP surface (real builder, real handler)', () => {
  it('reports no criteria and a blocked gate before any draft', async () => {
    const { server, cookie } = await boot()
    const response = await server.app.request(`${ORIGIN}/api/items/F-012/criteria`, authed(cookie))
    expect(response.status).toBe(200)
    const body = (await response.json()) as GateBody
    expect(body.criteria).toBeNull()
    expect(body.gate.passes).toBe(false)
  })

  it('drafts, attaches a note, refuses approval naming it, waives it, then approves', async () => {
    const { server, cookie } = await boot()
    const draft = await server.app.request(`${ORIGIN}/api/items/F-012/criteria`, {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 0,
        entries: [entry],
        advisorNotes: [{ id: 'note-1', text: 'watch pan' }],
      }),
    })
    expect(draft.status).toBe(200)
    const drafted = (await draft.json()) as GateBody
    expect(drafted.criteria?.revision).toBe(1)
    expect(drafted.gate.passes).toBe(false)

    const refused = await server.app.request(
      `${ORIGIN}/api/items/F-012/criteria/approve`,
      authed(cookie, { expectedRevision: 1, by: 'owner' }),
    )
    expect(refused.status).toBe(409)
    const refusedBody = (await refused.json()) as { error: { code: string; why?: string } }
    expect(refusedBody.error.why ?? '').toContain('note-1')

    const waived = await server.app.request(
      `${ORIGIN}/api/items/F-012/criteria/notes/note-1/waive`,
      authed(cookie, { expectedRevision: 1, by: 'owner', reason: 'covered elsewhere' }),
    )
    expect(waived.status).toBe(200)
    expect(((await waived.json()) as GateBody).criteria?.revision).toBe(2)

    const approved = await server.app.request(
      `${ORIGIN}/api/items/F-012/criteria/approve`,
      authed(cookie, { expectedRevision: 2, by: 'owner' }),
    )
    expect(approved.status).toBe(200)
    const approvedBody = (await approved.json()) as GateBody & {
      criteria: { approval: { revision: number; by: string } }
    }
    expect(approvedBody.gate.passes).toBe(true)
    expect(approvedBody.criteria.approval).toMatchObject({ revision: 2, by: 'owner' })
  })

  it('converts a note to a named check over HTTP, then approval passes', async () => {
    const { server, cookie } = await boot()
    await server.app.request(`${ORIGIN}/api/items/F-012/criteria`, {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 0,
        entries: [entry],
        advisorNotes: [{ id: 'note-1', text: 'watch pan' }],
      }),
    })
    const converted = await server.app.request(
      `${ORIGIN}/api/items/F-012/criteria/notes/note-1/convert`,
      authed(cookie, { expectedRevision: 1, by: 'owner', criterionId: 'zoom-follows-pointer' }),
    )
    expect(converted.status).toBe(200)
    const convertedBody = (await converted.json()) as {
      criteria: {
        advisorNotes: Array<{ disposition?: { kind: string; criterionId?: string; by: string } }>
      }
    }
    expect(convertedBody.criteria.advisorNotes[0]?.disposition).toMatchObject({
      kind: 'converted',
      criterionId: 'zoom-follows-pointer',
      by: 'owner',
    })
    const approved = await server.app.request(
      `${ORIGIN}/api/items/F-012/criteria/approve`,
      authed(cookie, { expectedRevision: 2, by: 'owner' }),
    )
    expect(approved.status).toBe(200)
    expect(((await approved.json()) as GateBody).gate.passes).toBe(true)
  })

  it('rejects stale-revision approval with 409 and keeps the newer text', async () => {
    const { server, cookie } = await boot()
    await server.app.request(`${ORIGIN}/api/items/F-012/criteria`, {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 0, entries: [entry] }),
    })
    const newer = await server.app.request(`${ORIGIN}/api/items/F-012/criteria`, {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 1,
        entries: [{ ...entry, expectedBehaviour: 'newer behaviour' }],
      }),
    })
    expect(newer.status).toBe(200)
    const stale = await server.app.request(
      `${ORIGIN}/api/items/F-012/criteria/approve`,
      authed(cookie, { expectedRevision: 1, by: 'owner' }),
    )
    expect(stale.status).toBe(409)
    const body = (await stale.json()) as { error: { why?: string } }
    expect(body.error.why ?? '').toContain('revision 2')
    const after = await server.app.request(`${ORIGIN}/api/items/F-012/criteria`, authed(cookie))
    const afterBody = (await after.json()) as {
      criteria: { entries: Array<{ expectedBehaviour: string }> }
    }
    expect(afterBody.criteria.entries[0]?.expectedBehaviour).toBe('newer behaviour')
  })

  it('answers 404 for an unknown item and 400 for a malformed draft body', async () => {
    const { server, cookie } = await boot()
    const missing = await server.app.request(`${ORIGIN}/api/items/F-999/criteria`, authed(cookie))
    expect(missing.status).toBe(404)
    const bad = await server.app.request(`${ORIGIN}/api/items/F-012/criteria`, {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 'soon', entries: [] }),
    })
    expect(bad.status).toBe(400)
  })
})
