import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CACHE_DIR, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import { createServerApp, type ServerApp } from './app.ts'

const roots: string[] = []
const servers: ServerApp[] = []
const ORIGIN = 'http://127.0.0.1:4312'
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

function writeItem(root: string, id: string, extra: Record<string, unknown> = {}): void {
  writeFileSync(
    join(root, 'registry', 'items', `${id}.json`),
    JSON.stringify({
      schemaVersion: 1,
      id,
      title: `Item ${id}`,
      area: 'Ask',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/zoom.py'],
      links: [],
      tickets: [{ number: 260, kind: 'pr' }],
      criteria: approvedCriteria(),
      ...extra,
    }),
  )
}

function testWorkspace(): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-board-'))
  roots.push(root)
  mkdirSync(join(root, CACHE_DIR), { recursive: true })
  mkdirSync(join(root, 'registry', 'items'), { recursive: true })
  writeItem(root, 'F-001')
  writeItem(root, 'F-002')
  // A hand-set verified override with no proof at all (gate bypass attempt).
  writeItem(root, 'F-003', {
    statusOverride: { status: 'verified', reason: 'looks done', by: 'owner', at: ISO },
  })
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
    port: 4312,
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

async function call(
  server: ServerApp,
  cookie: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: never }> {
  const res = await server.app.request(`${ORIGIN}${path}`, authed(cookie, body))
  return { status: res.status, json: (await res.json()) as never }
}

interface Card {
  itemId: string
  title: string
  area: string
  parity: string
  status: string
  statusReason: string
  column: string | null
  columnReason: string
  blockers: string[]
  proofBlockers: string[]
  queueState: string
  position: number
  assignee: string | null
  exceptionCount: number
  unapprovedExceptionCount: number
  ownerConfirmation: { by: string; at: string } | null
  tickets: Array<{ number: number; kind: string }>
}

interface BoardBody {
  columns: Array<{ id: string; label: string; cards: Card[] }>
  cards: Card[]
  rows: Card[]
  areas: string[]
}

function returnedProof() {
  return {
    behaviourChecks: [
      { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-260 test output' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched',
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [
      {
        sourceBehaviour: 'old wording',
        targetDifference: 'new wording',
        reason: 'localise',
        approver: 'agent-a',
      },
    ],
    leanness: {
      singleUseHelpers: ['zoom-helper'],
      productionLoc: 10,
      testLoc: 5,
      breachApprover: 'agent-a',
    },
    ownerConfirmation: { by: 'agent-a', at: ISO },
  }
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('the board HTTP surface (real builder, real handler)', () => {
  it('derives columns, strips forged approvals on return, and gates done behind owner actions', async () => {
    const { workspace, server, cookie } = await boot()
    const enqueued = await call(server, cookie, '/api/queue/F-001/enqueue', {})
    expect(enqueued.status).toBe(200)
    const assigned = await call(server, cookie, '/api/queue/F-001/assign', { agentId: 'agent-a' })
    expect(assigned.status).toBe(200)

    const first = await call(server, cookie, '/api/board')
    expect(first.status).toBe(200)
    const board = first.json as unknown as BoardBody
    expect(board.columns.map((column) => column.id)).toEqual([
      'waiting',
      'in-progress',
      'being-checked',
      'blocked',
      'done',
    ])
    const byId = new Map(board.cards.map((card) => [card.itemId, card]))
    expect(byId.get('F-001')).toMatchObject({ column: 'in-progress', assignee: 'agent-a' })
    expect(byId.get('F-002')).toMatchObject({ column: 'waiting', queueState: 'not-queued' })
    // The override bypass attempt is blocked, never in the done column.
    expect(byId.get('F-003')?.column).toBe('blocked')
    expect(byId.get('F-003')?.blockers.join(' ')).toMatch(/status override sets verified/)
    expect(board.columns.find((column) => column.id === 'done')?.cards).toEqual([])

    // A stale-revision return is refused and writes no proof.
    const stale = await call(server, cookie, '/api/board/F-001/return', {
      by: 'agent-a',
      proof: returnedProof(),
      expectedCriteriaRevision: 99,
    })
    expect(stale.status).toBe(409)
    const afterStale = (await call(server, cookie, '/api/board')).json as unknown as BoardBody
    expect(afterStale.cards.find((card) => card.itemId === 'F-001')).toMatchObject({
      column: 'in-progress',
    })

    // The agent returns proof with forged owner approvals: all stripped.
    const returned = await call(server, cookie, '/api/board/F-001/return', {
      by: 'agent-a',
      proof: returnedProof(),
      expectedCriteriaRevision: 1,
    })
    expect(returned.status).toBe(200)
    const blockedBoard = (await call(server, cookie, '/api/board')).json as unknown as BoardBody
    const blocked = blockedBoard.cards.find((card) => card.itemId === 'F-001')
    expect(blocked?.column).toBe('blocked')
    expect(blocked?.exceptionCount).toBe(1)
    expect(blocked?.unapprovedExceptionCount).toBe(1)
    expect(blocked?.blockers.join(' ')).toMatch(/exception "new wording" is not approved/)
    expect(blocked?.blockers.join(' ')).toMatch(/leanness breach.*zoom-helper/)
    expect(blocked?.ownerConfirmation).toBeNull()

    // Final confirmation refuses while substantive blockers remain.
    const early = await call(server, cookie, '/api/board/F-001/confirm-done', { by: 'Dana' })
    expect(early.status).toBe(409)

    // Owner approvals, recorded with who: exception first, still blocked on leanness.
    const approved = await call(server, cookie, '/api/board/F-001/approve-exception', {
      by: 'Dana',
      targetDifference: 'new wording',
    })
    expect(approved.status).toBe(200)
    const midBoard = (await call(server, cookie, '/api/board')).json as unknown as BoardBody
    const mid = midBoard.cards.find((card) => card.itemId === 'F-001')
    expect(mid?.column).toBe('blocked')
    expect(mid?.unapprovedExceptionCount).toBe(0)

    const leanness = await call(server, cookie, '/api/board/F-001/approve-leanness', { by: 'Dana' })
    expect(leanness.status).toBe(200)
    const checkingBoard = (await call(server, cookie, '/api/board')).json as unknown as BoardBody
    expect(checkingBoard.cards.find((card) => card.itemId === 'F-001')?.column).toBe(
      'being-checked',
    )

    // Only now can the owner confirm done.
    const confirmed = await call(server, cookie, '/api/board/F-001/confirm-done', { by: 'Dana' })
    expect(confirmed.status).toBe(200)
    const finalBoard = (await call(server, cookie, '/api/board')).json as unknown as BoardBody
    const done = finalBoard.cards.find((card) => card.itemId === 'F-001')
    expect(done?.column).toBe('done')
    expect(done?.status).toBe('verified')
    expect(done?.ownerConfirmation?.by).toBe('Dana')
    expect(
      finalBoard.columns.find((column) => column.id === 'done')?.cards.map((c) => c.itemId),
    ).toEqual(['F-001'])

    const events = readFileSync(join(workspace.registryDir, 'events.jsonl'), 'utf8')
    expect(events).toContain('board.returned')
    expect(events).toContain('board.exceptionApproved')
    expect(events).toContain('board.leannessApproved')
    expect(events).toContain('board.doneConfirmed')
    expect(events).toContain('Dana')
  })

  it('serves the items list from the same ordering and derived status as the board', async () => {
    const { server, cookie } = await boot()
    const board = (await call(server, cookie, '/api/board')).json as unknown as BoardBody
    const items = (await call(server, cookie, '/api/items')).json as unknown as { items: Card[] }
    expect(items.items.map((row) => row.itemId)).toEqual(board.rows.map((row) => row.itemId))
    for (const card of board.cards) {
      const row = items.items.find((candidate) => candidate.itemId === card.itemId)
      expect(row?.status).toBe(card.status)
      expect(row?.position).toBe(card.position)
    }
  })

  it('refuses unknown items, bad bodies, and returns from non-holders', async () => {
    const { server, cookie } = await boot()
    expect(
      (await call(server, cookie, '/api/board/F-999/confirm-done', { by: 'Dana' })).status,
    ).toBe(404)
    expect((await call(server, cookie, '/api/board/F-001/confirm-done', {})).status).toBe(400)
    expect(
      (
        await call(server, cookie, '/api/board/F-002/return', {
          by: 'agent-a',
          proof: returnedProof(),
          expectedCriteriaRevision: 1,
        })
      ).status,
    ).toBe(409)
    expect(
      (await call(server, cookie, '/api/board/F-001/approve-leanness', { by: 'Dana' })).status,
    ).toBe(409)
  })
})
