import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { migrateLegacyProofQualification } from '../core/board/qualification.ts'
import { CACHE_DIR, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import type { ProofRecord } from '../shared/contracts.ts'
import { legacyProofQualification, verifiedProofFixture } from '../testing/acceptance-fixture.ts'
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
        tier: 'tier2' as const,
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
  mkdirSync(join(root, 'agent-desk', 'src'), { recursive: true })
  mkdirSync(join(root, 'nexuus-bot'), { recursive: true })
  writeFileSync(join(root, 'agent-desk', 'zoom.py'), 'zoom 1\nzoom 2\nzoom 3\n', 'utf8')
  writeFileSync(join(root, 'agent-desk', 'src', 'lib.py'), 'lib 1\nlib 2\nlib 3\n', 'utf8')
  writeFileSync(join(root, 'agent-desk', 'package.json'), '{}\n', 'utf8')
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
  legacyOverride: { status: string; reason: string; by: string; at: string } | null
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
        tier: 'tier2',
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

function forgedBinding() {
  const hash = 'a'.repeat(64)
  return {
    contractVersion: 1 as const,
    implementationRevision: {
      portingRunId: 'run-port-1',
      branch: 'port/F-001-run-port-1',
      baseCommit: 'base1',
      headCommit: 'head1',
      treeHash: hash,
      authoritativeSourceCount: 1,
      authoritativeSourceDigest: hash,
    },
    configDigest: hash,
    config: {
      sources: { include: ['src/**/*.ts'], exclude: [] },
      validationCommands: [{ id: 'check', argv: ['node', 'check.cjs'] }],
      generatedArtifacts: [],
      tests: { command: ['node', 'test.cjs'], checkKind: 'unit' as const },
    },
    validationResults: [
      {
        id: 'check',
        argv: ['node', 'check.cjs'],
        exitCode: 0,
        outcome: 'passed' as const,
        startedAt: ISO,
        endedAt: ISO,
        durationMs: 1,
        logPath: '.atlas/runs/run-prove-1/validation-check.log',
        logDigest: hash,
      },
    ],
    generatedArtifacts: [],
    tests: { command: ['node', 'test.cjs'], checkKind: 'unit' as const },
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
    // A stored legacy override derives nothing (ticket #16): never done,
    // carried as display data on the row instead.
    expect(byId.get('F-003')?.column).toBe('waiting')
    expect(byId.get('F-003')?.legacyOverride?.status).toBe('verified')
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

    // The gate routes require the digest the item read route issued (D30).
    const digest = (
      (await call(server, cookie, '/api/items/F-001')).json as unknown as {
        proofDigest: string
      }
    ).proofDigest
    expect(digest).toMatch(/^[0-9a-f]{64}$/)

    // Final confirmation refuses while substantive blockers remain.
    const early = await call(server, cookie, '/api/board/F-001/confirm-done', {
      by: 'Dana',
      expectedProofDigest: digest,
    })
    expect(early.status).toBe(409)

    // Owner approvals, recorded with who: exception first, still blocked on leanness.
    // The same digest stays valid across approvals, because the digest
    // excludes the owner approval fields those actions write.
    const approved = await call(server, cookie, '/api/board/F-001/approve-exception', {
      by: 'Dana',
      targetDifference: 'new wording',
      expectedProofDigest: digest,
    })
    expect(approved.status).toBe(200)
    const midBoard = (await call(server, cookie, '/api/board')).json as unknown as BoardBody
    const mid = midBoard.cards.find((card) => card.itemId === 'F-001')
    expect(mid?.column).toBe('blocked')
    expect(mid?.unapprovedExceptionCount).toBe(0)

    const leanness = await call(server, cookie, '/api/board/F-001/approve-leanness', {
      by: 'Dana',
      expectedProofDigest: digest,
    })
    expect(leanness.status).toBe(200)
    const blockedAfterApprovals = (await call(server, cookie, '/api/board'))
      .json as unknown as BoardBody
    const stillBlocked = blockedAfterApprovals.cards.find((card) => card.itemId === 'F-001')
    expect(stillBlocked?.column).toBe('blocked')
    expect(stillBlocked?.blockers.join(' ')).toContain(
      'implementation validation binding is missing',
    )
    expect(stillBlocked?.blockers.join(' ')).toContain('independent acceptance evidence is missing')

    // A plain HTTP return never qualifies for Done: both implementation
    // validation binding and independent acceptance evidence are required.
    const confirmed = await call(server, cookie, '/api/board/F-001/confirm-done', {
      by: 'Dana',
      expectedProofDigest: digest,
    })
    expect(confirmed.status).toBe(409)
    const finalBoard = (await call(server, cookie, '/api/board')).json as unknown as BoardBody
    const notDone = finalBoard.cards.find((card) => card.itemId === 'F-001')
    expect(notDone?.column).toBe('blocked')
    expect(notDone?.ownerConfirmation).toBeNull()
    expect(
      finalBoard.columns.find((column) => column.id === 'done')?.cards.map((c) => c.itemId),
    ).toEqual([])

    const events = readFileSync(join(workspace.registryDir, 'events.jsonl'), 'utf8')
    expect(events).toContain('board.returned')
    expect(events).toContain('board.exceptionApproved')
    expect(events).toContain('board.leannessApproved')
    expect(events).not.toContain('board.doneConfirmed')
    expect(events).toContain('Dana')
    const refused = (confirmed.json as unknown as { error: Record<string, string> }).error
    expect(refused.code).toBe('ATLAS_BOARD_GATE_BLOCKED')
    expect(refused.why).toContain('implementation validation binding is missing')
    expect(refused.why).toContain('independent acceptance evidence is missing')
  })

  it('refuses a plain HTTP return over verified evidence without erasing fields or reaching Done', async () => {
    const { workspace, server, cookie } = await boot()
    const { ownerConfirmation: _omitConfirmation, ...cleanProof } = returnedProof()
    const proof = verifiedProofFixture(
      workspace.registryDir,
      { id: 'F-004', criteria: approvedCriteria() },
      {
        ...cleanProof,
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 4, testLoc: 0 },
      } as ProofRecord,
    )
    writeItem(workspace.root, 'F-004', { proof })
    expect((await call(server, cookie, '/api/queue/F-004/enqueue', {})).status).toBe(200)
    expect(
      (await call(server, cookie, '/api/queue/F-004/assign', { agentId: 'agent-a' })).status,
    ).toBe(200)
    const refused = await call(server, cookie, '/api/board/F-004/return', {
      by: 'agent-a',
      proof: returnedProof(),
      expectedCriteriaRevision: 1,
    })
    expect(refused.status).toBe(409)
    const error = (refused.json as unknown as { error: Record<string, string> }).error
    expect(error.code).toBe('ATLAS_BOARD_VERIFIED_EVIDENCE_PROTECTED')
    const read = (await call(server, cookie, '/api/items/F-004')).json as unknown as {
      proof: {
        authoritativeValidation?: unknown
        independentAcceptance?: unknown
        qualification?: unknown
      }
      board: { column: string }
    }
    expect(read.proof.authoritativeValidation).toBeTruthy()
    expect(read.proof.independentAcceptance).toBeTruthy()
    expect(read.proof.qualification).toMatchObject({ policy: 'both-evidence-required' })
    expect(read.board.column).toBe('being-checked')
  })

  it('blocks Done for a hand-written unmarked proof and accepts explicit trusted migration provenance', async () => {
    const { workspace, server, cookie } = await boot()
    const historicalProof = {
      behaviourChecks: [
        { kind: 'unit', name: 'historical check', result: 'passed', evidence: 'old log' },
      ],
      tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
        tier,
        outcome: 'matched',
        sourcePointer: `agent-desk:${tier}`,
        targetPointer: `nexuus-bot:${tier}`,
      })),
      exceptions: [],
      leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 0 },
    }
    writeItem(workspace.root, 'F-005', { proof: historicalProof })
    const unmarked = (await call(server, cookie, '/api/items/F-005')).json as unknown as {
      proofDigest: string
      board: { column: string; proofBlockers: string[] }
    }
    expect(unmarked.board.column).toBe('blocked')
    expect(unmarked.board.proofBlockers.join(' ')).toContain(
      'proof record has no product-written qualification',
    )
    const refused = await call(server, cookie, '/api/board/F-005/confirm-done', {
      by: 'Dana',
      expectedProofDigest: unmarked.proofDigest,
    })
    expect(refused.status).toBe(409)
    const afterRefusal = (await call(server, cookie, '/api/items/F-005')).json as unknown as {
      board: { column: string }
    }
    expect(afterRefusal.board.column).toBe('blocked')

    writeItem(workspace.root, 'F-006', {
      proof: { ...historicalProof, qualification: legacyProofQualification() },
    })
    migrateLegacyProofQualification({
      registryDir: workspace.registryDir,
      itemId: 'F-006',
      identity: 'owner',
      by: 'owner',
    })
    const read = (await call(server, cookie, '/api/items/F-006')).json as unknown as {
      proofDigest: string
      board: { column: string; proofBlockers: string[] }
    }
    expect(read.board.column).toBe('being-checked')
    expect(read.board.proofBlockers).toEqual(['owner confirmation is missing'])
    const confirmed = await call(server, cookie, '/api/board/F-006/confirm-done', {
      by: 'Dana',
      expectedProofDigest: read.proofDigest,
    })
    expect(confirmed.status).toBe(200)
    const after = (await call(server, cookie, '/api/items/F-006')).json as unknown as {
      board: { column: string }
    }
    expect(after.board.column).toBe('done')
  })

  it('keeps a hand-written legacy proof unqualified across ordinary item edits, who and Done', async () => {
    const { workspace, server, cookie } = await boot()
    const handWritten = {
      behaviourChecks: [
        { kind: 'unit', name: 'historical check', result: 'passed', evidence: 'old log' },
      ],
      tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
        tier,
        outcome: 'matched',
        sourcePointer: `agent-desk:${tier}`,
        targetPointer: `nexuus-bot:${tier}`,
      })),
      exceptions: [],
      leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 0 },
      ownerConfirmation: { by: 'owner', at: ISO },
      qualification: legacyProofQualification(),
    }
    writeItem(workspace.root, 'F-007', { proof: handWritten })
    const patched = await server.app.request(`${ORIGIN}/api/items/F-007`, {
      method: 'PATCH',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ by: 'owner', title: 'Edited after proof' }),
    })
    expect(patched.status).toBe(200)
    const who = await call(server, cookie, '/api/items/F-007/who', {
      by: 'owner',
      who: 'agent',
    })
    expect(who.status).toBe(200)
    const read = (await call(server, cookie, '/api/items/F-007')).json as unknown as {
      proofDigest: string
      proof: { qualification?: unknown }
      board: { column: string; proofBlockers: string[] }
      lifecycle: { status: string }
      item: { title: string; who: string }
    }
    expect(read.item.title).toBe('Edited after proof')
    expect(read.item.who).toBe('agent')
    expect(read.proof.qualification).toEqual(legacyProofQualification())
    expect(read.board.column).toBe('blocked')
    expect(read.lifecycle.status).toBe('inreview')
    expect(read.board.proofBlockers.join(' ')).toContain('qualification')
    expect(read.board.proofBlockers.join(' ')).toMatch(
      /not bound|missing|not verified|not reference/,
    )
    const refused = await call(server, cookie, '/api/board/F-007/confirm-done', {
      by: 'Dana',
      expectedProofDigest: read.proofDigest,
    })
    expect(refused.status).toBe(409)
    const after = (await call(server, cookie, '/api/items/F-007')).json as unknown as {
      board: { column: string }
    }
    expect(after.board.column).toBe('blocked')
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
    // A return from anyone but the holding agent is refused over HTTP too.
    expect((await call(server, cookie, '/api/queue/F-001/enqueue', {})).status).toBe(200)
    expect(
      (await call(server, cookie, '/api/queue/F-001/assign', { agentId: 'agent-a' })).status,
    ).toBe(200)
    const nonHolder = await call(server, cookie, '/api/board/F-001/return', {
      by: 'agent-b',
      proof: returnedProof(),
      expectedCriteriaRevision: 1,
    })
    expect(nonHolder.status).toBe(409)
    expect((nonHolder.json as unknown as { error: { code: string } }).error.code).toBe(
      'ATLAS_BOARD_GATE_BLOCKED',
    )
    const afterNonHolder = (await call(server, cookie, '/api/board')).json as unknown as BoardBody
    expect(afterNonHolder.cards.find((card) => card.itemId === 'F-001')).toMatchObject({
      column: 'in-progress',
      hasProof: false,
    })
    // No proof is recorded, so no digest the read route issued can match:
    // the digest guard refuses with 409 before anything is written.
    const noProof = await call(server, cookie, '/api/board/F-001/approve-leanness', {
      by: 'Dana',
      expectedProofDigest: '0'.repeat(64),
    })
    expect(noProof.status).toBe(409)
    expect((noProof.json as unknown as { error: { code: string } }).error.code).toBe(
      'ATLAS_BOARD_STALE_PROOF_DIGEST',
    )
    // A gate call with no digest at all is a bad body, not a silent pass.
    expect(
      (await call(server, cookie, '/api/board/F-001/approve-leanness', { by: 'Dana' })).status,
    ).toBe(400)
  })

  it('refuses every gate action on a stale digest after a second return, preserving the newer proof', async () => {
    const { server, cookie } = await boot()
    expect((await call(server, cookie, '/api/queue/F-001/enqueue', {})).status).toBe(200)
    expect(
      (await call(server, cookie, '/api/queue/F-001/assign', { agentId: 'agent-a' })).status,
    ).toBe(200)
    expect(
      (
        await call(server, cookie, '/api/board/F-001/return', {
          by: 'agent-a',
          proof: returnedProof(),
          expectedCriteriaRevision: 1,
        })
      ).status,
    ).toBe(200)
    const firstRead = (await call(server, cookie, '/api/items/F-001')).json as unknown as {
      proofDigest: string
    }
    const firstDigest = firstRead.proofDigest

    // The same holder returns again: the proof is replaced and every owner
    // approval the submitted proof carried is stripped by the core store.
    const secondProof = returnedProof()
    secondProof.behaviourChecks = [
      { kind: 'unit', name: 'zoom works differently', result: 'passed', evidence: 'pr-261' },
    ]
    expect(
      (
        await call(server, cookie, '/api/board/F-001/return', {
          by: 'agent-a',
          proof: secondProof,
          expectedCriteriaRevision: 1,
        })
      ).status,
    ).toBe(200)
    const secondRead = (await call(server, cookie, '/api/items/F-001')).json as unknown as {
      proofDigest: string
      proof: typeof secondProof
    }
    const secondDigest = secondRead.proofDigest
    expect(secondDigest).not.toBe(firstDigest)

    const attempts: Array<{ path: string; body: Record<string, unknown> }> = [
      {
        path: '/api/board/F-001/approve-exception',
        body: { by: 'Dana', targetDifference: 'new wording' },
      },
      { path: '/api/board/F-001/approve-leanness', body: { by: 'Dana' } },
      { path: '/api/board/F-001/confirm-done', body: { by: 'Dana' } },
    ]
    for (const attempt of attempts) {
      const refused = await call(server, cookie, attempt.path, {
        ...attempt.body,
        expectedProofDigest: firstDigest,
      })
      expect(refused.status, attempt.path).toBe(409)
      const error = (refused.json as unknown as { error: Record<string, string> }).error
      expect(error.code).toBe('ATLAS_BOARD_STALE_PROOF_DIGEST')
      // The refusal names the digest acted on, the current digest and the
      // current criteria revision, with the full anatomy present.
      expect(error.message).toContain(firstDigest)
      expect(error.message).toContain(secondDigest)
      expect(error.message).toContain('criteria revision 1')
      expect(error.why).toBeTruthy()
      expect(error.fix).toBeTruthy()
      expect(error.preserved).toContain('unchanged')
    }

    // The newer proof is preserved exactly as the second return recorded it.
    const preserved = (await call(server, cookie, '/api/items/F-001')).json as unknown as {
      proof: Record<string, unknown>
    }
    expect(preserved.proof).toMatchObject({
      behaviourChecks: secondProof.behaviourChecks,
      tiers: secondProof.tiers,
      exceptions: [
        {
          tier: 'tier2',
          sourceBehaviour: 'old wording',
          targetDifference: 'new wording',
          reason: 'localise',
        },
      ],
      leanness: { singleUseHelpers: ['zoom-helper'], productionLoc: 10, testLoc: 5 },
      qualification: {
        schemaVersion: 3,
        writtenBy: 'atlas',
        policy: 'both-evidence-required',
      },
    })
    expect((preserved.proof.qualification as { entryId: string }).entryId).toMatch(/^PQ-/)

    // Approvals with the fresh digest proceed; Done stays blocked because a
    // plain HTTP return has no implementation binding or independent acceptance.
    for (const attempt of attempts) {
      const accepted = await call(server, cookie, attempt.path, {
        ...attempt.body,
        expectedProofDigest: secondDigest,
      })
      const expected = attempt.path.endsWith('confirm-done') ? 409 : 200
      expect(accepted.status, attempt.path).toBe(expected)
    }
    const after = (await call(server, cookie, '/api/items/F-001')).json as unknown as {
      proofDigest: string
    }
    // Approvals do not rotate the digest (D30 exclusion).
    expect(after.proofDigest).toBe(secondDigest)
  })

  it('refuses confirmation after a criteria redraft from the criteria gate, not the digest guard', async () => {
    const { server, cookie } = await boot()
    expect((await call(server, cookie, '/api/queue/F-001/enqueue', {})).status).toBe(200)
    expect(
      (await call(server, cookie, '/api/queue/F-001/assign', { agentId: 'agent-a' })).status,
    ).toBe(200)
    expect(
      (
        await call(server, cookie, '/api/board/F-001/return', {
          by: 'agent-a',
          proof: returnedProof(),
          expectedCriteriaRevision: 1,
        })
      ).status,
    ).toBe(200)
    const digest = (
      (await call(server, cookie, '/api/items/F-001')).json as unknown as {
        proofDigest: string
      }
    ).proofDigest
    expect(
      (
        await call(server, cookie, '/api/board/F-001/approve-exception', {
          by: 'Dana',
          targetDifference: 'new wording',
          expectedProofDigest: digest,
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await call(server, cookie, '/api/board/F-001/approve-leanness', {
          by: 'Dana',
          expectedProofDigest: digest,
        })
      ).status,
    ).toBe(200)

    // The owner redrafts criteria: revision 2 is unapproved, and the digest
    // (which excludes criteria) still matches the read.
    const put = await server.app.request(`${ORIGIN}/api/items/F-001/criteria`, {
      method: 'PUT',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedRevision: 1,
        entries: [
          {
            id: 'zoom-follows-pointer',
            tier: 'tier2',
            currentBehaviour: 'Zoom centres on the canvas centre',
            expectedBehaviour: 'Zoom centres on the pointer from the corner',
            evidence: ['agent-desk:File/zoom.py'],
          },
        ],
      }),
    })
    expect(put.status).toBe(200)
    const digestAfter = (await call(server, cookie, '/api/items/F-001')).json as unknown as {
      proofDigest: string
      criteriaRevision: number
    }
    expect(digestAfter.proofDigest).toBe(digest)
    expect(digestAfter.criteriaRevision).toBe(2)

    const refused = await call(server, cookie, '/api/board/F-001/confirm-done', {
      by: 'Dana',
      expectedProofDigest: digest,
    })
    expect(refused.status).toBe(409)
    const error = (refused.json as unknown as { error: Record<string, string> }).error
    expect(error.code).toBe('ATLAS_BOARD_GATE_BLOCKED')
    expect(error.why).toContain('criteria revision 2 is not approved')
    expect(error.fix).toBeTruthy()
    expect(error.preserved).toContain('unchanged')
  })

  it('strips caller-supplied authoritativeValidation from a board return', async () => {
    const { server, cookie } = await boot()
    expect((await call(server, cookie, '/api/queue/F-001/enqueue', {})).status).toBe(200)
    expect(
      (await call(server, cookie, '/api/queue/F-001/assign', { agentId: 'agent-a' })).status,
    ).toBe(200)
    const returned = await call(server, cookie, '/api/board/F-001/return', {
      by: 'agent-a',
      proof: { ...returnedProof(), authoritativeValidation: forgedBinding() },
      expectedCriteriaRevision: 1,
    })
    expect(returned.status).toBe(200)
    const read = (await call(server, cookie, '/api/items/F-001')).json as unknown as {
      proof: Record<string, unknown>
      authoritativeValidation: unknown
      proofDigest: string
    }
    expect(read.proof.authoritativeValidation).toBeUndefined()
    expect(read.authoritativeValidation).toBeNull()
    expect(read.proofDigest).toMatch(/^[0-9a-f]{64}$/)
  })

  it('accepts D35 outcomes on return and blocks Done for mismatched, extraction-unavailable and missing', async () => {
    const { server, cookie } = await boot()
    expect((await call(server, cookie, '/api/queue/F-001/enqueue', {})).status).toBe(200)
    expect(
      (await call(server, cookie, '/api/queue/F-001/assign', { agentId: 'agent-a' })).status,
    ).toBe(200)
    const proof = {
      ...returnedProof(),
      tiers: [
        {
          tier: 'tier0',
          outcome: 'genuinely-not-applicable',
          sourcePointer: 'agent-desk:File/src/lib.py',
          inapplicability: {
            basis: 'no-capability-layer',
            evidence: ['agent-desk:File/zoom.py'],
          },
          approver: 'agent-a',
        },
        {
          tier: 'tier1',
          outcome: 'mismatched',
          sourcePointer: 'agent-desk:tier1',
          targetPointer: 'nexuus-bot:tier1',
        },
        {
          tier: 'tier2',
          outcome: 'extraction-unavailable',
          sourcePointer: 'agent-desk:tier2',
          rationale: 'tier not present in source/target extraction',
        },
        {
          tier: 'tier3',
          outcome: 'missing',
          sourcePointer: 'agent-desk:tier3',
        },
      ],
      exceptions: [],
      leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
    }
    const returned = await call(server, cookie, '/api/board/F-001/return', {
      by: 'agent-a',
      proof,
      expectedCriteriaRevision: 1,
    })
    expect(returned.status).toBe(200)
    const board = (await call(server, cookie, '/api/board')).json as unknown as BoardBody
    const card = board.cards.find((candidate) => candidate.itemId === 'F-001')
    expect(card?.column).toBe('blocked')
    expect(card?.blockers.join(' ')).toContain('Tier 1 component (tier1) is mismatched')
    expect(card?.blockers.join(' ')).toContain(
      'Tier 2 code connections (tier2) is extraction-unavailable',
    )
    expect(card?.blockers.join(' ')).toContain(
      'Tier 3 data points is missing expected functionality',
    )
    expect(card?.blockers.join(' ')).toContain(
      'Tier 0 capability (tier0) is genuinely-not-applicable without owner approval of its structured support',
    )
    const afterReturn = (await call(server, cookie, '/api/items/F-001')).json as unknown as {
      proof: { tiers: Array<Record<string, unknown>> }
      proofDigest: string
    }
    expect(afterReturn.proof.tiers[0]?.approver).toBeUndefined()
    expect(afterReturn.proofDigest).toMatch(/^[0-9a-f]{64}$/)
    const approved = await call(server, cookie, '/api/board/F-001/approve-inapplicability', {
      by: 'Dana',
      tier: 'tier0',
      expectedProofDigest: afterReturn.proofDigest,
    })
    expect(approved.status).toBe(200)
    const afterApproval = (await call(server, cookie, '/api/items/F-001')).json as unknown as {
      proof: { tiers: Array<Record<string, unknown>> }
    }
    expect(afterApproval.proof.tiers[0]?.approver).toBe('Dana')
    expect(afterApproval.proof.tiers[0]?.gateRecord).toMatchObject({
      identityId: 'owner',
      identityKind: 'owner',
      action: 'inapplicability.approve',
      decision: 'inapplicability approved',
    })
    const boardAfter = (await call(server, cookie, '/api/board')).json as unknown as BoardBody
    const cardAfter = boardAfter.cards.find((candidate) => candidate.itemId === 'F-001')
    expect(cardAfter?.blockers.join(' ')).not.toContain('Tier 0 capability')
  })

  it('refuses a return whose genuinely-not-applicable claim is vague, all-NA, extraction-paraphrased or unstructured', async () => {
    const { server, cookie } = await boot()
    expect((await call(server, cookie, '/api/queue/F-001/enqueue', {})).status).toBe(200)
    expect(
      (await call(server, cookie, '/api/queue/F-001/assign', { agentId: 'agent-a' })).status,
    ).toBe(200)
    const base = {
      tier: 'tier0',
      outcome: 'genuinely-not-applicable',
      sourcePointer: 'agent-desk:File/src/lib.py',
      inapplicability: {
        basis: 'no-capability-layer',
        evidence: ['agent-desk:File/src/lib.py'],
      },
    }
    const cases: Array<[string, Record<string, unknown>]> = [
      ['n/a', { ...base, rationale: 'n/a' }],
      ['not applicable', { ...base, rationale: 'not applicable' }],
      [
        'extraction paraphrase',
        { ...base, rationale: 'the tier was not extracted on the target side' },
      ],
      [
        'extraction paraphrase without extract token',
        { ...base, rationale: 'the parser did not produce tier 3 nodes' },
      ],
      ['missing structured support', { ...base, inapplicability: undefined }],
      [
        'wrong tier basis',
        { ...base, inapplicability: { basis: 'no-data-point-layer', evidence: ['x'] } },
      ],
      [
        'placeholder evidence',
        { ...base, inapplicability: { basis: 'no-capability-layer', evidence: ['n/a'] } },
      ],
      [
        'short placeholder evidence',
        { ...base, inapplicability: { basis: 'no-capability-layer', evidence: ['x'] } },
      ],
    ]
    for (const [name, entry] of cases) {
      const proof = {
        ...returnedProof(),
        tiers: [
          entry,
          ...(['tier1', 'tier2', 'tier3'] as const).map((tier) => ({
            tier,
            outcome: 'matched',
            sourcePointer: `agent-desk:${tier}`,
            targetPointer: `nexuus-bot:${tier}`,
          })),
        ],
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
      }
      const returned = await call(server, cookie, '/api/board/F-001/return', {
        by: 'agent-a',
        proof,
        expectedCriteriaRevision: 1,
      })
      expect(returned.status, name).toBe(400)
      const body = returned.json as unknown as { error: { why: string } }
      expect(body.error.why, name).toContain('genuinely-not-applicable')
    }
    const board = (await call(server, cookie, '/api/board')).json as unknown as BoardBody
    expect(board.cards.find((card) => card.itemId === 'F-001')).toMatchObject({
      column: 'in-progress',
      hasProof: false,
    })
  })
})
