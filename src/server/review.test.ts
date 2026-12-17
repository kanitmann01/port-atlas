import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EventLog } from '../core/events/log.ts'
import { writeProposalFixture } from '../core/review/fixture.test-utils.ts'
import { CACHE_DIR, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import { createServerApp, type ServerApp } from './app.ts'

const roots: string[] = []
const servers: ServerApp[] = []
const ORIGIN = 'http://127.0.0.1:4397'
const ISO = '2026-12-13T00:00:00.000Z'
const RUN = 'run-20261211T100000Z-aaaa'
const KEY = `${RUN}/P-001`
const OTHER = `${RUN}/P-002`

function testWorkspace(): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-review-'))
  roots.push(root)
  mkdirSync(join(root, CACHE_DIR, 'proposals'), { recursive: true })
  mkdirSync(join(root, 'registry', 'items'), { recursive: true })
  writeFileSync(
    join(root, 'registry', 'items', 'F-001.json'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'F-001',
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

async function boot(): Promise<{ workspace: Workspace; server: ServerApp; cookie: string }> {
  const workspace = testWorkspace()
  const server = createServerApp({
    workspace,
    version: '0.1.0',
    port: 4397,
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

interface QueueBody {
  items: Array<Record<string, unknown> & { key: string; kind: string }>
  next: unknown
  total: number
  remaining: Record<string, number>
  incomplete: Array<{ key: string; decision: string; missing: string[] }>
  decidedCount: number
}

interface ErrorBody {
  error: { code: string; message: string; why?: string; fix?: string; preserved?: string }
}

function eventLog(workspace: Workspace): EventLog {
  return new EventLog(join(workspace.registryDir, 'events.jsonl'))
}

function feature(workspace: Workspace, id: string, title = 'Ask panel'): void {
  writeProposalFixture(workspace.cacheDir, {
    runId: RUN,
    id,
    kind: 'feature',
    createdAt: '2026-12-11T10:00:00.000Z',
    title,
    confidence: 0.8,
  })
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('the review resource (real builder, real handler)', () => {
  it('serves the pending queue grouped by kind, and reading it writes nothing', async () => {
    const { workspace, server, cookie } = await boot()
    feature(workspace, 'P-001')
    feature(workspace, 'P-002', 'Second panel')
    const before = readFileSync(
      join(workspace.cacheDir, 'proposals', 'feature', RUN, 'P-001.json'),
      'utf8',
    )

    const read = await call(server, cookie, '/api/review')
    expect(read.status).toBe(200)
    const body = read.json as unknown as QueueBody
    expect(body.total).toBe(2)
    expect(body.items.map((item) => item.key)).toEqual([KEY, OTHER])
    expect(body.remaining.feature).toBe(2)
    expect(body.decidedCount).toBe(0)
    expect(body.incomplete).toEqual([])

    expect(
      readFileSync(join(workspace.cacheDir, 'proposals', 'feature', RUN, 'P-001.json'), 'utf8'),
    ).toBe(before)
    expect(eventLog(workspace).read()).toEqual([])
  })

  it('returns one proposal with its content and evidence', async () => {
    const { workspace, server, cookie } = await boot()
    feature(workspace, 'P-001')
    const read = await call(server, cookie, `/api/review/${RUN}/P-001`)
    expect(read.status).toBe(200)
    const body = read.json as unknown as {
      proposal: {
        key: string
        title: string
        rationale: string
        sourceEvidence: string[]
        sourceExcerpts: string[]
        content: unknown
        decision: string
      }
    }
    expect(body.proposal.key).toBe(KEY)
    expect(body.proposal.title).toBe('Ask panel')
    expect(body.proposal.sourceEvidence.length).toBeGreaterThan(0)
    expect(body.proposal.sourceExcerpts.join(' ')).toContain('class App')
    expect(body.proposal.content).toEqual({ summary: 'ports to the target' })
    expect(body.proposal.decision).toBe('pending')

    const missing = await call(server, cookie, `/api/review/${RUN}/P-999`)
    expect(missing.status).toBe(404)
    expect((missing.json as unknown as ErrorBody).error.code).toBe('ATLAS_PROPOSAL_UNKNOWN')
  })

  it('records accept, reject, duplicate and snooze in both the cache file and the event log', async () => {
    const { workspace, server, cookie } = await boot()
    const runs = ['run-a', 'run-b', 'run-c', 'run-d']
    for (const [index, runId] of runs.entries()) {
      writeProposalFixture(workspace.cacheDir, {
        runId,
        id: 'P-001',
        kind: 'feature',
        createdAt: `2026-12-11T1${index}:00:00.000Z`,
        title: `Panel ${index}`,
      })
    }
    const path = (runId: string) =>
      join(workspace.cacheDir, 'proposals', 'feature', runId, 'P-001.json')

    const accepted = await call(server, cookie, '/api/review/run-a/P-001/decide', {
      action: 'accept',
    })
    expect(accepted.status).toBe(200)
    expect(accepted.json).toMatchObject({ decision: 'accepted', decidedBy: 'owner' })
    expect(JSON.parse(readFileSync(path('run-a'), 'utf8'))).toMatchObject({
      decision: 'accepted',
      provenance: 'confirmed',
    })

    expect(
      (await call(server, cookie, '/api/review/run-b/P-001/decide', { action: 'reject' })).status,
    ).toBe(200)
    expect(JSON.parse(readFileSync(path('run-b'), 'utf8'))).toMatchObject({ decision: 'rejected' })

    const duplicate = await call(server, cookie, '/api/review/run-c/P-001/decide', {
      action: 'duplicate',
      duplicateOf: 'run-d/P-001',
    })
    expect(duplicate.status).toBe(200)
    expect(duplicate.json).toMatchObject({ decision: 'duplicate', duplicateOf: 'run-d/P-001' })

    expect(
      (await call(server, cookie, '/api/review/run-d/P-001/decide', { action: 'snooze' })).status,
    ).toBe(200)

    const events = eventLog(workspace).read()
    expect(events.map((event) => event.kind)).toEqual([
      'review.accepted',
      'review.rejected',
      'review.duplicate',
      'review.snoozed',
    ])
    expect(events.map((event) => event.subjectId)).toEqual([
      'run-a/P-001',
      'run-b/P-001',
      'run-c/P-001',
      'run-d/P-001',
    ])

    const queue = (await call(server, cookie, '/api/review')).json as unknown as QueueBody
    expect(queue.total).toBe(0)
    expect(queue.decidedCount).toBe(4)
  })

  it('accepting a mined proposal records a discovered feature and no item, and a rejection keeps its reason (tickets #14, #146)', async () => {
    const { workspace, server, cookie } = await boot()
    const minedEntry = {
      tier: 'tier0',
      title: 'Ask questions',
      area: 'ask',
      sourceNodeIds: ['agent-desk:Capability/ask'],
      evidence: ['docs/ask.md:3'],
      confidence: 0.9,
    }
    writeProposalFixture(workspace.cacheDir, {
      runId: RUN,
      id: 'P-001',
      kind: 'feature',
      createdAt: '2026-12-13T10:00:00.000Z',
      title: 'Mined features for Main',
      content: { entries: [minedEntry] },
    })
    writeProposalFixture(workspace.cacheDir, {
      runId: RUN,
      id: 'P-002',
      kind: 'feature',
      createdAt: '2026-12-13T11:00:00.000Z',
      title: 'Mined features for Other',
      content: {
        entries: [
          {
            ...minedEntry,
            title: 'Other capability',
            sourceNodeIds: ['agent-desk:Capability/other'],
          },
        ],
      },
    })

    const accepted = await call(server, cookie, `/api/review/${RUN}/P-001/decide`, {
      action: 'accept',
    })
    expect(accepted.status).toBe(200)
    expect(accepted.json).toMatchObject({ decision: 'accepted', createdFeatureIds: ['DF-001'] })

    // Acceptance records a discovered feature only: no port item exists.
    const item = await call(server, cookie, '/api/items/F-002')
    expect(item.status).toBe(404)

    const rejected = await call(server, cookie, `/api/review/${RUN}/P-002/decide`, {
      action: 'reject',
      reason: 'Already covered by the seeded capability',
    })
    expect(rejected.status).toBe(200)
    const proposal = await call(server, cookie, `/api/review/${RUN}/P-002`)
    expect(proposal.status).toBe(200)
    expect(
      (proposal.json as unknown as { proposal: { decision: string; note: string | null } })
        .proposal,
    ).toMatchObject({ decision: 'rejected', note: 'Already covered by the seeded capability' })
  })

  it('refuses a conflicting second decision, an unnamed duplicate and a bad body with the full anatomy', async () => {
    const { workspace, server, cookie } = await boot()
    feature(workspace, 'P-001')
    expect(
      (await call(server, cookie, `/api/review/${RUN}/P-001/decide`, { action: 'accept' })).status,
    ).toBe(200)

    const conflict = await call(server, cookie, `/api/review/${RUN}/P-001/decide`, {
      action: 'reject',
    })
    expect(conflict.status).toBe(409)
    const conflictBody = (conflict.json as unknown as ErrorBody).error
    expect(conflictBody.code).toBe('ATLAS_PROPOSAL_DECIDED')
    expect(conflictBody.why).toBeTruthy()
    expect(conflictBody.fix).toBeTruthy()
    expect(conflictBody.preserved).toContain('accepted')

    feature(workspace, 'P-002', 'Other panel')
    const unnamed = await call(server, cookie, `/api/review/${RUN}/P-002/decide`, {
      action: 'duplicate',
    })
    expect(unnamed.status).toBe(400)
    expect((unnamed.json as unknown as ErrorBody).error.code).toBe('ATLAS_DUPLICATE_INVALID')

    const bad = await call(server, cookie, `/api/review/${RUN}/P-002/decide`, { action: 'maybe' })
    expect(bad.status).toBe(400)
    expect((bad.json as unknown as ErrorBody).error.code).toBe('CONSOLE_BAD_REQUEST')

    expect(eventLog(workspace).read()).toHaveLength(1)
  })

  it('edits a pending proposal before deciding, and refuses disallowed fields and decided proposals', async () => {
    const { workspace, server, cookie } = await boot()
    feature(workspace, 'P-001')
    const edited = await call(server, cookie, `/api/review/${RUN}/P-001/edit`, {
      title: 'Renamed panel',
      note: 'Only the main window',
    })
    expect(edited.status).toBe(200)
    expect(edited.json).toMatchObject({
      proposal: { title: 'Renamed panel', note: 'Only the main window', decision: 'pending' },
    })
    expect(
      eventLog(workspace)
        .read()
        .map((event) => event.kind),
    ).toEqual(['review.edited'])

    const disallowed = await call(server, cookie, `/api/review/${RUN}/P-001/edit`, {
      types: [{ name: 'Screen', definition: 'A surface' }],
    })
    expect(disallowed.status).toBe(400)
    expect((disallowed.json as unknown as ErrorBody).error.code).toBe('ATLAS_PROPOSAL_NOT_EDITABLE')

    expect(
      (await call(server, cookie, `/api/review/${RUN}/P-001/decide`, { action: 'accept' })).status,
    ).toBe(200)
    const late = await call(server, cookie, `/api/review/${RUN}/P-001/edit`, { note: 'too late' })
    expect(late.status).toBe(409)
    expect((late.json as unknown as ErrorBody).error.code).toBe('ATLAS_PROPOSAL_DECIDED')
  })

  it('completes an incomplete recorded decision from the log and writes no second event', async () => {
    const { workspace, server, cookie } = await boot()
    feature(workspace, 'P-001')
    const log = eventLog(workspace)
    log.append({
      kind: 'review.accepted',
      subjectId: KEY,
      actor: 'owner',
      before: { decision: 'pending' },
      after: { decision: 'accepted', decidedAt: ISO, decidedBy: 'owner' },
      time: ISO,
    })

    const queue = (await call(server, cookie, '/api/review')).json as unknown as QueueBody
    expect(queue.incomplete).toEqual([
      { key: KEY, id: 'P-001', decision: 'accepted', missing: ['proposal'] },
    ])

    const done = await call(server, cookie, `/api/review/${RUN}/P-001/complete`, {})
    expect(done.status).toBe(200)
    expect(done.json).toMatchObject({ key: KEY, decision: 'accepted', completed: ['proposal'] })
    expect(log.read()).toHaveLength(1)
    expect(
      JSON.parse(
        readFileSync(join(workspace.cacheDir, 'proposals', 'feature', RUN, 'P-001.json'), 'utf8'),
      ),
    ).toMatchObject({ decision: 'accepted', provenance: 'confirmed' })

    const again = (await call(server, cookie, '/api/review')).json as unknown as QueueBody
    expect(again.incomplete).toEqual([])
  })

  it('refuses to complete a proposal with no recorded decision', async () => {
    const { workspace, server, cookie } = await boot()
    feature(workspace, 'P-001')
    const refused = await call(server, cookie, `/api/review/${RUN}/P-001/complete`, {})
    expect(refused.status).toBe(409)
    const body = (refused.json as unknown as ErrorBody).error
    expect(body.code).toBe('ATLAS_PROPOSAL_PENDING')
    expect(body.why).toBeTruthy()
    expect(body.fix).toBeTruthy()
    expect(body.preserved).toBeTruthy()
    expect(eventLog(workspace).read()).toEqual([])
  })

  it('reads D35 mapping outcomes and a historical legacy excepted proposal unchanged, and blocks Done on acceptance', async () => {
    const { workspace, server, cookie } = await boot()
    writeProposalFixture(workspace.cacheDir, {
      runId: RUN,
      id: 'P-001',
      kind: 'ports_to',
      createdAt: '2026-12-13T10:00:00.000Z',
      item: 'F-001',
      content: {
        itemId: 'F-001',
        conformance: [
          {
            tier: 'tier0',
            outcome: 'excepted',
            sourcePointer: 'agent-desk:File/parser.py',
            targetPointer: 'nexuus-bot:File/parser.ts',
            evidence: ['agent-desk:File/parser.py'],
          },
          {
            tier: 'tier1',
            outcome: 'mismatched',
            sourcePointer: 'agent-desk:File/parser.py',
            targetPointer: 'nexuus-bot:File/parser.ts',
            evidence: ['agent-desk:File/parser.py'],
          },
          {
            tier: 'tier2',
            outcome: 'extraction-unavailable',
            sourcePointer: 'agent-desk:File/parser.py',
            evidence: ['agent-desk:File/parser.py'],
            rationale: 'tier not present in source/target extraction',
          },
          {
            tier: 'tier3',
            outcome: 'missing',
            sourcePointer: 'agent-desk:File/parser.py',
            evidence: ['agent-desk:File/parser.py'],
          },
        ],
        exceptions: [
          {
            tier: 'tier0',
            sourceBehaviour: 'source tier not extracted',
            targetDifference: 'target tier not extracted',
            reason: 'tier not present in source/target extraction',
          },
        ],
      },
    })
    const read = await call(server, cookie, `/api/review/${RUN}/P-001`)
    expect(read.status).toBe(200)
    const proposal = (read.json as unknown as { proposal: { content: { conformance: unknown[] } } })
      .proposal
    expect(proposal.content.conformance).toHaveLength(4)
    expect(proposal.content.conformance[0]).toMatchObject({ outcome: 'excepted' })

    const accepted = await call(server, cookie, `/api/review/${RUN}/P-001/decide`, {
      action: 'accept',
    })
    expect(accepted.status).toBe(200)
    const item = (await call(server, cookie, '/api/items/F-001')).json as unknown as {
      proof: { tiers: Array<{ tier: string; outcome: string; rationale?: string }> }
      board: { column: string | null; blockers: string[] }
    }
    expect(item.proof.tiers).toEqual([
      {
        tier: 'tier0',
        outcome: 'excepted',
        sourcePointer: 'agent-desk:File/parser.py',
        targetPointer: 'nexuus-bot:File/parser.ts',
      },
      {
        tier: 'tier1',
        outcome: 'mismatched',
        sourcePointer: 'agent-desk:File/parser.py',
        targetPointer: 'nexuus-bot:File/parser.ts',
      },
      {
        tier: 'tier2',
        outcome: 'extraction-unavailable',
        sourcePointer: 'agent-desk:File/parser.py',
        rationale: 'tier not present in source/target extraction',
      },
      {
        tier: 'tier3',
        outcome: 'missing',
        sourcePointer: 'agent-desk:File/parser.py',
      },
    ])
    expect(item.board.column).toBe('blocked')
    expect(item.board.blockers.join(' ')).toContain('legacy excepted for an extraction gap')
    expect(item.board.blockers.join(' ')).toContain('is mismatched')
    expect(item.board.blockers.join(' ')).toContain('is extraction-unavailable')
    expect(item.board.blockers.join(' ')).toContain('is missing expected functionality')
  })

  it('records an advisor-kind acceptance and skips the attach when no criteria exist (ticket #162)', async () => {
    const { workspace, server, cookie } = await boot()
    const advisorDir = join(workspace.cacheDir, 'proposals', 'advisor', RUN)
    mkdirSync(advisorDir, { recursive: true })
    writeFileSync(
      join(advisorDir, 'P-001.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          id: 'P-001',
          runId: RUN,
          kind: 'advisor',
          item: 'F-001',
          title: 'Watch the zoom path',
          module: 'agent-desk:Module/zoom',
          slice: 'advisor:agent-desk:Area/(root)',
          notes: [{ id: 'note-1', text: 'watch the pan race' }],
          sourceEvidence: ['agent-desk:File/zoom.py'],
          rationale: 'The zoom path looks tangled.',
          quotedExcerpts: ['def zoom():\n    pass\n'],
          decision: 'pending',
          createdAt: '2026-12-11T10:00:00.000Z',
        },
        null,
        2,
      ),
      'utf8',
    )
    const itemBefore = readFileSync(join(workspace.registryDir, 'items', 'F-001.json'), 'utf8')

    const accepted = await call(server, cookie, `/api/review/${RUN}/P-001/decide`, {
      action: 'accept',
    })
    expect(accepted.status).toBe(200)
    expect(accepted.json).toMatchObject({
      decision: 'accepted',
      advisorNotesAttached: [],
      advisorNotesSkipped: 'no-criteria',
    })

    expect(readFileSync(join(workspace.registryDir, 'items', 'F-001.json'), 'utf8')).toBe(
      itemBefore,
    )
    const criteria = (await call(server, cookie, '/api/items/F-001/criteria')).json as unknown as {
      criteria: unknown
    }
    expect(criteria.criteria).toBeNull()
    expect(existsSync(join(workspace.registryDir, 'events.jsonl'))).toBe(true)
  })

  it('serves a criteria-draft proposal and accepts it into an unapproved criteria draft only (ticket #203)', async () => {
    const { workspace, server, cookie } = await boot()
    writeProposalFixture(workspace.cacheDir, {
      runId: RUN,
      id: 'P-001',
      kind: 'criteria',
      createdAt: '2026-12-11T10:00:00.000Z',
      item: 'F-001',
      title: 'Criteria draft for F-001',
      entries: [
        {
          id: 'criterion-1',
          tier: 'tier2',
          currentBehaviour: 'hello returns hi plus the name',
          expectedBehaviour: 'hello returns hi plus the name',
          evidence: ['src/app.py:1'],
        },
      ],
    })

    const queue = await call(server, cookie, '/api/review')
    expect(queue.status).toBe(200)
    const queueBody = queue.json as unknown as QueueBody
    expect(queueBody.items[0]).toMatchObject({ key: KEY, kind: 'criteria' })
    expect(queueBody.remaining.criteria).toBe(1)

    const read = await call(server, cookie, `/api/review/${RUN}/P-001`)
    expect(read.status).toBe(200)
    expect(read.json).toMatchObject({
      proposal: {
        kind: 'criteria',
        item: 'F-001',
        content: {
          itemId: 'F-001',
          entries: [
            {
              id: 'criterion-1',
              tier: 'tier2',
              evidence: ['src/app.py:1'],
            },
          ],
        },
      },
    })

    const accepted = await call(server, cookie, `/api/review/${RUN}/P-001/decide`, {
      action: 'accept',
    })
    expect(accepted.status).toBe(200)
    expect(accepted.json).toMatchObject({
      decision: 'accepted',
      criteriaDrafted: { itemId: 'F-001', revision: 1 },
    })

    const item = JSON.parse(
      readFileSync(join(workspace.registryDir, 'items', 'F-001.json'), 'utf8'),
    ) as {
      criteria: {
        revision: number
        entries: Array<{ id: string; evidence: string[] }>
        approval?: unknown
        advisorNotes: unknown[]
      }
    }
    expect(item.criteria.revision).toBe(1)
    expect(item.criteria.entries.map((entry) => entry.id)).toEqual(['criterion-1'])
    expect(item.criteria.entries[0]?.evidence).toEqual(['src/app.py:1'])
    expect(item.criteria.approval).toBeUndefined()
    expect(item.criteria.advisorNotes).toEqual([])
    expect(existsSync(join(workspace.registryDir, 'queue.json'))).toBe(false)

    const readItem = (await call(server, cookie, '/api/items/F-001')).json as unknown as {
      gate: { passes: boolean; approved: boolean; blockers: string[] }
    }
    expect(readItem.gate.passes).toBe(false)
    expect(readItem.gate.approved).toBe(false)
    expect(readItem.gate.blockers.join(' ')).toContain('not approved by the owner')

    expect(
      eventLog(workspace)
        .read()
        .map((event) => event.kind),
    ).toEqual(['review.accepted', 'criteria.drafted'])
  })

  it('writes no criteria when a criteria-draft proposal is rejected', async () => {
    const { workspace, server, cookie } = await boot()
    writeProposalFixture(workspace.cacheDir, {
      runId: RUN,
      id: 'P-001',
      kind: 'criteria',
      createdAt: '2026-12-11T10:00:00.000Z',
      item: 'F-001',
      title: 'Criteria draft for F-001',
    })
    const itemBefore = readFileSync(join(workspace.registryDir, 'items', 'F-001.json'), 'utf8')
    const rejected = await call(server, cookie, `/api/review/${RUN}/P-001/decide`, {
      action: 'reject',
      reason: 'needs work',
    })
    expect(rejected.status).toBe(200)
    expect(readFileSync(join(workspace.registryDir, 'items', 'F-001.json'), 'utf8')).toBe(
      itemBefore,
    )
  })

  it('refuses a criteria-draft acceptance that would invalidate a converted advisor note, writing nothing (ticket #203 review)', async () => {
    const { workspace, server, cookie } = await boot()
    const itemPath = join(workspace.registryDir, 'items', 'F-001.json')
    writeFileSync(
      itemPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          id: 'F-001',
          title: 'Zoom',
          area: 'Canvas',
          parity: 'none',
          sourceNodeIds: ['agent-desk:File/zoom.py'],
          links: [],
          tickets: [],
          criteria: {
            revision: 2,
            entries: [
              {
                id: 'old-check',
                tier: 'tier2',
                currentBehaviour: 'old behaviour',
                expectedBehaviour: 'old behaviour',
                evidence: ['agent-desk:File/zoom.py'],
              },
            ],
            advisorNotes: [
              {
                id: 'note-1',
                text: 'watch the pan race',
                disposition: {
                  kind: 'converted',
                  criterionId: 'old-check',
                  by: 'owner',
                  at: ISO,
                },
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    const proposalPath = writeProposalFixture(workspace.cacheDir, {
      runId: RUN,
      id: 'P-001',
      kind: 'criteria',
      createdAt: '2026-12-11T10:00:00.000Z',
      item: 'F-001',
      title: 'Criteria draft for F-001',
      entries: [
        {
          id: 'criterion-1',
          tier: 'tier2',
          currentBehaviour: 'new behaviour',
          expectedBehaviour: 'new behaviour',
          evidence: ['agent-desk:File/zoom.py'],
        },
      ],
    })
    const itemBefore = readFileSync(itemPath, 'utf8')
    const proposalBefore = readFileSync(proposalPath, 'utf8')

    const refused = await call(server, cookie, `/api/review/${RUN}/P-001/decide`, {
      action: 'accept',
    })
    expect(refused.status).toBe(409)
    const body = refused.json as unknown as ErrorBody
    expect(body.error.code).toBe('ATLAS_CRITERIA_DRAFT_INCOMPATIBLE')
    expect(body.error.why).toContain('Advisor note note-1 is converted to criterion old-check')
    expect(body.error.fix).toContain('Keep the criterion')
    expect(readFileSync(itemPath, 'utf8')).toBe(itemBefore)
    expect(readFileSync(proposalPath, 'utf8')).toBe(proposalBefore)
    expect(existsSync(join(workspace.registryDir, 'events.jsonl'))).toBe(false)

    const queue = await call(server, cookie, '/api/review')
    expect(queue.status).toBe(200)
    const queueBody = queue.json as unknown as QueueBody
    expect(queueBody.items.map((entry) => entry.key)).toEqual([KEY])
    expect(queueBody.incomplete).toEqual([])
  })
})
