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

  it('attaches advisor notes beside the criteria routes, idempotently, with stale refusal anatomy', async () => {
    const { server, cookie } = await boot()
    const draft = await server.app.request(`${ORIGIN}/api/items/F-012/criteria`, {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 0, entries: [entry] }),
    })
    expect(draft.status).toBe(200)

    const attached = await server.app.request(
      `${ORIGIN}/api/items/F-012/criteria/notes/attach`,
      authed(cookie, {
        expectedRevision: 1,
        notes: [{ id: 'note-9', text: 'watch resize', evidence: ['agent-desk:File/pan.py'] }],
      }),
    )
    expect(attached.status).toBe(200)
    const attachedBody = (await attached.json()) as {
      criteria: {
        revision: number
        advisorNotes: Array<{ id: string; text: string; evidence?: string[] }>
      }
      gate: { passes: boolean; pendingNotes: string[] }
    }
    expect(attachedBody.criteria.revision).toBe(2)
    expect(attachedBody.criteria.advisorNotes).toEqual([
      { id: 'note-9', text: 'watch resize', evidence: ['agent-desk:File/pan.py'] },
    ])
    expect(attachedBody.gate.pendingNotes).toEqual(['note-9'])

    // Attaching the same note again writes nothing and keeps the revision.
    const again = await server.app.request(
      `${ORIGIN}/api/items/F-012/criteria/notes/attach`,
      authed(cookie, {
        expectedRevision: 2,
        notes: [{ id: 'note-9', text: 'watch resize' }],
      }),
    )
    expect(again.status).toBe(200)
    expect(((await again.json()) as typeof attachedBody).criteria.revision).toBe(2)

    // A stale attach refuses with the full anatomy and keeps the newer notes.
    const stale = await server.app.request(
      `${ORIGIN}/api/items/F-012/criteria/notes/attach`,
      authed(cookie, {
        expectedRevision: 1,
        notes: [{ id: 'note-10', text: 'watch pan' }],
      }),
    )
    expect(stale.status).toBe(409)
    const staleBody = (await stale.json()) as {
      error: { code: string; message: string; why?: string; fix?: string; preserved?: string }
    }
    expect(staleBody.error.code).toBe('ATLAS_CRITERIA_STALE_REVISION')
    expect(staleBody.error.message).toContain('revision 2')
    expect(staleBody.error.why ?? '').toContain('revision 2')
    expect(staleBody.error.fix ?? '').toContain('revision 2')
    expect(staleBody.error.preserved ?? '').toContain('unchanged')
    const after = await server.app.request(`${ORIGIN}/api/items/F-012/criteria`, authed(cookie))
    const afterBody = (await after.json()) as {
      criteria: { advisorNotes: Array<{ id: string }> }
    }
    expect(afterBody.criteria.advisorNotes.map((note) => note.id)).toEqual(['note-9'])
  })

  it('attaches notes onto an item with no criteria yet as its first draft', async () => {
    const { server, cookie } = await boot()
    const attached = await server.app.request(
      `${ORIGIN}/api/items/F-012/criteria/notes/attach`,
      authed(cookie, {
        expectedRevision: 0,
        notes: [{ id: 'note-1', text: 'watch pan' }],
      }),
    )
    expect(attached.status).toBe(200)
    const body = (await attached.json()) as {
      criteria: { revision: number; entries: unknown[]; advisorNotes: Array<{ id: string }> }
    }
    expect(body.criteria.revision).toBe(1)
    expect(body.criteria.entries).toEqual([])
    expect(body.criteria.advisorNotes.map((note) => note.id)).toEqual(['note-1'])
  })

  it('refuses attach for an unknown item and a malformed attach body at the resource boundary', async () => {
    const { server, cookie } = await boot()
    const missing = await server.app.request(
      `${ORIGIN}/api/items/F-999/criteria/notes/attach`,
      authed(cookie, { expectedRevision: 0, notes: [{ id: 'note-1', text: 'watch pan' }] }),
    )
    expect(missing.status).toBe(404)
    const bad = await server.app.request(
      `${ORIGIN}/api/items/F-012/criteria/notes/attach`,
      authed(cookie, { expectedRevision: 0, notes: [{ id: 'note-1' }] }),
    )
    expect(bad.status).toBe(400)
    const empty = await server.app.request(
      `${ORIGIN}/api/items/F-012/criteria/notes/attach`,
      authed(cookie, { expectedRevision: 0, notes: [] }),
    )
    expect(empty.status).toBe(400)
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
