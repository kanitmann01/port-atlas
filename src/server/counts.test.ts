import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createSeam, git, type Seam } from '../cli/seam.test-utils.ts'
import { migrateLegacyProofQualification } from '../core/board/qualification.ts'
import { saveChecklistRecord } from '../core/checklist/store.ts'
import { GraphStore } from '../core/graph/store.ts'
import { JobStore } from '../core/jobs/store.ts'
import { assignQueuedItem, enqueueItem } from '../core/queue/store.ts'
import { savePortItem } from '../core/registry/items.ts'
import { writeProposalFixture } from '../core/review/fixture.test-utils.ts'
import { DB_FILE, initWorkspace, loadWorkspace, type Workspace } from '../core/workspace/config.ts'
import { buildGraph } from '../extract/build.ts'
import { statusReport } from '../extract/status.ts'
import type { PortItem, ProofRecord } from '../shared/contracts.ts'
import { legacyProofQualification } from '../testing/acceptance-fixture.ts'
import { githubIssuesPageSchema, mapGithubIssue } from '../tracker/gh.ts'
import { repositoryKey } from '../tracker/sync.ts'
import { TrackerStore } from '../tracker/tickets.ts'
import { createServerApp, type ServerApp } from './app.ts'

const PORT = 4319
const ORIGIN = `http://127.0.0.1:${PORT}`
const ISO = '2026-12-13T00:00:00.000Z'
const FETCHED_AT = '2026-12-11T08:00:00.000Z'
const LAST_SYNC = '2026-12-11T08:00:00Z'

interface Fixture {
  seam: Seam
  workspace: Workspace
  server: ServerApp
  cookie: string
}

function criteria(overrides: Partial<NonNullable<PortItem['criteria']>> = {}) {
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
    ...overrides,
  }
}

function proof(overrides: Partial<ProofRecord> = {}): ProofRecord {
  return {
    behaviourChecks: [
      { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-260 test output' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
    qualification: legacyProofQualification(),
    ...overrides,
  }
}

function item(fields: Partial<PortItem> & { id: string }): PortItem {
  return {
    schemaVersion: 1,
    title: `Item ${fields.id}`,
    area: 'Ask',
    parity: 'partial',
    sourceNodeIds: [`agent-desk:File/${fields.id}.py`],
    links: [],
    tickets: [],
    ...fields,
  }
}

/**
 * Seed one item per needs-you derivation plus a done excepted item and a
 * plain waiting item, queue and checklist state, a failed job, the recorded
 * tickets page (6 tickets, 1 linked through F-001), and two pending
 * proposals: every overview count then has a real source to check against.
 */
function seedOverview(workspace: Workspace): void {
  const registryDir = workspace.registryDir
  savePortItem(
    registryDir,
    item({
      id: 'F-001',
      title: 'Done with an approved exception',
      tickets: [{ number: 254, kind: 'issue' }],
      criteria: criteria(),
      proof: proof({
        exceptions: [
          {
            tier: 'tier2',
            sourceBehaviour: 'old wording',
            targetDifference: 'new wording',
            reason: 'localise',
            approver: 'owner',
          },
        ],
        ownerConfirmation: { by: 'owner', at: ISO },
      }),
    }),
  )
  savePortItem(
    registryDir,
    item({
      id: 'F-002',
      title: 'Proof awaiting confirmation',
      criteria: criteria(),
      proof: proof(),
    }),
  )
  savePortItem(
    registryDir,
    item({
      id: 'F-003',
      title: 'Blocked returned proof',
      criteria: criteria(),
      proof: proof({
        behaviourChecks: [
          { kind: 'unit', name: 'zoom works', result: 'failed', evidence: 'pr-261 output' },
        ],
      }),
    }),
  )
  savePortItem(
    registryDir,
    item({
      id: 'F-004',
      title: 'Advisor note pending',
      criteria: criteria({
        advisorNotes: [{ id: 'note-1', text: 'watch the pan race' }],
      }),
    }),
  )
  savePortItem(
    registryDir,
    item({
      id: 'F-005',
      title: 'Criteria not approved',
      criteria: criteria({ approval: undefined }),
    }),
  )
  savePortItem(registryDir, item({ id: 'F-006', title: 'Plain waiting item' }))

  for (const id of ['F-001', 'F-002', 'F-003']) {
    migrateLegacyProofQualification({
      registryDir,
      itemId: id,
      identity: 'owner',
      by: 'owner',
    })
  }
  for (const id of ['F-001', 'F-002']) {
    enqueueItem({ registryDir, itemId: id, now: () => new Date(ISO) })
  }
  assignQueuedItem({
    registryDir,
    itemId: 'F-001',
    agentId: 'agent-a',
    sourcePath: join(registryDir, 'source'),
    targetPath: join(registryDir, 'target'),
    now: () => new Date(ISO),
  })

  saveChecklistRecord(registryDir, {
    schemaVersion: 1,
    entries: [
      {
        id: 'check-1',
        title: 'Done entry',
        itemId: 'F-001',
        criteriaRevision: 1,
        doneWhen: 'done',
        proofRef: 'pr-260 test output',
        status: 'done',
        rev: 1,
      },
      {
        id: 'check-2',
        title: 'Open entry',
        criteriaRevision: 0,
        doneWhen: '',
        status: 'open',
        rev: 1,
      },
      {
        id: 'check-3',
        title: 'Another open entry',
        criteriaRevision: 0,
        doneWhen: '',
        status: 'open',
        rev: 1,
      },
    ],
  })

  const jobs = new JobStore(join(workspace.cacheDir, DB_FILE))
  try {
    const failed = jobs.create({ name: 'Build graph', type: 'build', startedBy: 'command' })
    jobs.update(failed.id, {
      state: 'failed',
      startedAt: ISO,
      endedAt: ISO,
      error: { code: 'TEST_FAILED', message: 'seeded failure' },
    })
  } finally {
    jobs.close()
  }

  const raw = JSON.parse(
    readFileSync(join(process.cwd(), 'src', 'tracker', 'fixtures', 'issues-page1.json'), 'utf8'),
  ) as unknown
  const records = githubIssuesPageSchema
    .parse(raw)
    .map((rawItem) => mapGithubIssue(rawItem, FETCHED_AT))
  const tickets = new TrackerStore(join(workspace.cacheDir, DB_FILE))
  try {
    tickets.upsertTickets(repositoryKey(workspace), records)
    tickets.saveSyncState({
      repository: repositoryKey(workspace),
      watermark: '2026-12-10T23:24:41Z',
      lastSyncAt: LAST_SYNC,
      etag: null,
    })
  } finally {
    tickets.close()
  }

  writeProposalFixture(workspace.cacheDir, {
    runId: 'run-overview',
    id: 'P-001',
    kind: 'feature',
    createdAt: ISO,
    title: 'Ask panel for zoom',
  })
  writeProposalFixture(workspace.cacheDir, {
    runId: 'run-overview',
    id: 'P-002',
    kind: 'ontology',
    createdAt: ISO,
    types: [{ name: 'Screen', definition: 'A product surface' }],
    relations: [],
  })
}

async function boot(build: boolean, seed: boolean): Promise<Fixture> {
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
  if (build) {
    const job = server.jobs.startBuild('command')
    const finished = await server.jobs.waitFor(job.id)
    if (finished.state !== 'succeeded') throw new Error('the fixture build failed')
  }
  if (seed) seedOverview(workspace)
  return { seam, workspace, server, cookie }
}

async function call(fixture: Fixture, path: string): Promise<Response> {
  return fixture.server.app.request(`${ORIGIN}${path}`, {
    headers: { origin: ORIGIN, cookie: fixture.cookie },
  })
}

interface OverviewBody {
  counts: Record<string, number | null>
  itemCounts: { total: number; done: number; excepted: number; notDone: number }
  overview: {
    asOf: string
    mapNodes: number | null
    lifecycle: {
      vocabulary: string
      label: string
      total: number
      byStatus: Record<string, number>
      done: number
      exceptedDone: number
    }
    board: {
      vocabulary: string
      label: string
      total: number
      byColumn: Record<string, number>
    }
    queue: {
      vocabulary: string
      total: number
      waiting: number
      assigned: number
      ready: number
      notReady: number
    }
    checklist: { vocabulary: string; done: number; total: number; open: number }
    jobs: { vocabulary: string; total: number; active: number; byState: Record<string, number> }
    tickets: {
      vocabulary: string
      all: number | null
      open: number | null
      closed: number | null
      merged: number | null
      linked: number | null
      notLinked: number | null
      neverSynced: boolean
      lastSyncAt: string | null
    }
    review: { vocabulary: string; pending: number; incomplete: number; decided: number }
    flows: null
    needsYou: Array<{
      kind: string
      itemId: string
      title: string
      detail: string
      noteId?: string
    }>
  }
}

describe('the extended counts route (ticket #103)', () => {
  let seeded: Fixture
  let empty: Fixture

  beforeAll(async () => {
    seeded = await boot(true, true)
    empty = await boot(false, false)
  }, 120000)

  afterAll(() => {
    seeded.server.close()
    seeded.seam.cleanup()
    empty.server.close()
    empty.seam.cleanup()
  })

  it('fills each overview slot only from its real source, labelled by vocabulary', async () => {
    const response = await call(seeded, '/api/counts')
    expect(response.status).toBe(200)
    const body = (await response.json()) as OverviewBody
    const overview = body.overview

    expect(overview.asOf).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(overview.flows).toBeNull()

    // Lifecycle vocabulary: engine-derived statuses over the 6 registry items.
    expect(overview.lifecycle.vocabulary).toBe('lifecycle-status')
    expect(overview.lifecycle.label).toContain('Lifecycle status')
    expect(overview.lifecycle.label).toMatch(/derived without ticket facts/)
    expect(overview.lifecycle.total).toBe(6)
    expect(overview.lifecycle.byStatus).toEqual({
      unassessed: 3,
      missing: 0,
      planned: 0,
      inport: 0,
      inreview: 2,
      ported: 0,
      verified: 1,
      skipped: 0,
    })
    // Excepted-but-done stays visible beside the done count.
    expect(overview.lifecycle.done).toBe(1)
    expect(overview.lifecycle.exceptedDone).toBe(1)
    expect(body.itemCounts).toEqual({ total: 6, done: 1, excepted: 1, notDone: 5 })

    // Board vocabulary: a separate slot set, never sharing the lifecycle numbers.
    expect(overview.board.vocabulary).toBe('board-column')
    expect(overview.board.label).toContain('Board column')
    expect(overview.board.total).toBe(6)
    expect(overview.board.byColumn).toEqual({
      waiting: 3,
      'in-progress': 0,
      'being-checked': 1,
      blocked: 1,
      done: 1,
    })

    // Queue vocabulary: entries by queue state and readiness.
    expect(overview.queue).toMatchObject({
      vocabulary: 'queue-state',
      total: 2,
      waiting: 1,
      assigned: 1,
      ready: 2,
      notReady: 0,
    })

    expect(overview.checklist).toEqual({
      vocabulary: 'checklist-entry-status',
      label: 'Checklist entry status',
      done: 1,
      total: 3,
      open: 2,
    })

    // Jobs: the build job plus the seeded failed job, by job state.
    expect(overview.jobs.vocabulary).toBe('job-state')
    expect(overview.jobs.total).toBe(2)
    expect(overview.jobs.active).toBe(0)
    expect(overview.jobs.byState.succeeded).toBe(1)
    expect(overview.jobs.byState.failed).toBe(1)

    expect(overview.tickets).toEqual({
      vocabulary: 'ticket-state',
      label: 'Synced ticket state',
      all: 6,
      open: 1,
      closed: 5,
      merged: 2,
      linked: 1,
      notLinked: 5,
      neverSynced: false,
      lastSyncAt: LAST_SYNC,
    })

    expect(overview.review).toEqual({
      vocabulary: 'proposal-decision',
      label: 'Proposal decision',
      pending: 2,
      incomplete: 0,
      decided: 0,
    })

    // Rail slots now carry the sourced numbers; flows and overview stay null.
    const page = (await (await call(seeded, '/api/map?limit=1')).json()) as { total: number }
    expect(body.counts).toMatchObject({
      overview: null,
      items: 6,
      board: 6,
      map: page.total,
      flows: null,
      checklist: 3,
      tickets: 6,
      review: 2,
      runs: 2,
    })
    expect(overview.mapNodes).toBe(page.total)

    // The graph store agrees there is a current build behind the map count.
    const store = new GraphStore(join(seeded.workspace.cacheDir, DB_FILE))
    try {
      expect(store.currentBuild()).not.toBeNull()
    } finally {
      store.close()
    }
  }, 60000)

  it('derives needs-you from the work view only, one owner action per item', async () => {
    const body = (await (await call(seeded, '/api/counts')).json()) as OverviewBody
    expect(body.overview.needsYou).toEqual([
      {
        kind: 'awaiting-confirmation',
        itemId: 'F-002',
        title: 'Proof awaiting confirmation',
        detail: expect.stringContaining('owner confirmation is missing'),
      },
      {
        kind: 'blocked',
        itemId: 'F-003',
        title: 'Blocked returned proof',
        detail: expect.stringContaining('failed'),
      },
      {
        kind: 'advisor-note',
        itemId: 'F-004',
        title: 'Advisor note pending',
        detail: expect.stringContaining('note-1'),
        noteId: 'note-1',
      },
      {
        kind: 'criteria-gate',
        itemId: 'F-005',
        title: 'Criteria not approved',
        detail: expect.stringContaining('not approved'),
      },
    ])
    // Each needs-you source agrees with its own screen resource.
    const board = (await (await call(seeded, '/api/board')).json()) as {
      columns: Array<{ id: string; cards: unknown[] }>
    }
    const column = (id: string) =>
      board.columns.find((entry) => entry.id === id)?.cards.length ?? -1
    expect(column('blocked')).toBe(body.overview.board.byColumn.blocked)
    expect(column('being-checked')).toBe(body.overview.board.byColumn['being-checked'])
    const queue = (await (await call(seeded, '/api/queue')).json()) as {
      entries: Array<{ state: string; ready: boolean }>
    }
    expect(queue.entries).toHaveLength(body.overview.queue.total)
    const checklist = (await (await call(seeded, '/api/checklist')).json()) as {
      progress: { done: number; total: number }
    }
    expect(checklist.progress).toEqual({
      done: body.overview.checklist.done,
      total: body.overview.checklist.total,
    })
    const jobs = (await (await call(seeded, '/api/jobs')).json()) as { total: number }
    expect(jobs.total).toBe(body.overview.jobs.total)
    const tickets = (await (await call(seeded, '/api/tickets')).json()) as {
      counts: { all: number }
    }
    expect(tickets.counts.all).toBe(body.overview.tickets.all)
    const review = (await (await call(seeded, '/api/review')).json()) as { total: number }
    expect(review.total).toBe(body.overview.review.pending)
  }, 60000)

  it('keeps slots with no real source honest: unsynced tickets and flows stay null, never zero', async () => {
    const body = (await (await call(empty, '/api/counts')).json()) as OverviewBody
    expect(body.overview.mapNodes).toBeNull()
    expect(body.overview.flows).toBeNull()
    expect(body.overview.tickets).toEqual({
      vocabulary: 'ticket-state',
      label: 'Synced ticket state',
      all: null,
      open: null,
      closed: null,
      merged: null,
      linked: null,
      notLinked: null,
      neverSynced: true,
      lastSyncAt: null,
    })
    // Sources that exist and are empty answer real zeroes.
    expect(body.overview.lifecycle.total).toBe(0)
    expect(body.overview.board.total).toBe(0)
    expect(body.overview.checklist).toMatchObject({ done: 0, total: 0, open: 0 })
    expect(body.overview.review.pending).toBe(0)
    expect(body.overview.jobs.total).toBe(0)
    expect(body.overview.needsYou).toEqual([])
    expect(body.counts.tickets).toBeNull()
    expect(body.counts.map).toBeNull()
    expect(body.counts.flows).toBeNull()
    expect(body.counts.items).toBe(0)
    expect(body.counts.review).toBe(0)
    expect(body.counts.runs).toBe(0)
    expect(body.counts.checklist).toBe(0)
    expect(body.counts.board).toBe(0)
  }, 60000)

  it('reads no git in the counts route and answers the same shape after a stale commit', async () => {
    git(empty.seam.source, 'commit', '--allow-empty', '-q', '-m', 'move the source')
    const body = (await (await call(empty, '/api/counts')).json()) as OverviewBody
    expect(body.overview.lifecycle.total).toBe(0)
    expect(body.overview.asOf).toMatch(/^\d{4}-/)
  }, 60000)
})
