import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import { type GhClient, type GhRequest, type GithubIssue, githubIssuesPageSchema } from './gh.ts'
import { formatAge, type SyncSummary, syncStatus, syncTickets } from './sync.ts'
import { TrackerStore } from './tickets.ts'

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))
}

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing fixture record')
  return value
}

const RAW_PAGE = githubIssuesPageSchema.parse(fixture('issues-page1.json'))
const REPO = 'kanitmann01/nexuus-bot'
const NOW = new Date('2026-12-11T08:00:00.000Z')
const NOW_TEXT = NOW.toISOString()
const WATERMARK = '2026-12-10T23:24:41Z'

const roots: string[] = []

afterEach(() => {
  while (roots.length > 0) rmSync(must(roots.pop()), { recursive: true, force: true })
})

function makeWorkspace(targetFolder = 'nexuus-bot'): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-sync-'))
  roots.push(root)
  return workspaceFrom(root, {
    schemaVersion: 1,
    repositories: [
      {
        name: 'agent-desk',
        path: '../agent-desk',
        role: 'source',
        github: { owner: 'kanitmann01', name: 'agent-desk' },
      },
      {
        // The repository name is fixed by role; only the folder may differ.
        name: 'nexuus-bot',
        path: `../${targetFolder}`,
        role: 'target',
        github: { owner: 'kanitmann01', name: 'nexuus-bot' },
      },
    ],
    adapters: { substrate: 'graphify' },
    runner: 'hermes',
  })
}

interface FakePage {
  status?: number
  etag?: string | null
  json?: unknown
  raw?: string
  /** Thrown instead of answered, as a failing gh would. */
  error?: AtlasError
}

interface FakeClient {
  client: GhClient
  requests: GhRequest[]
  maxInFlight: () => number
}

/** A gh client double that answers queued pages in order and counts concurrency. */
function fakeClient(pages: FakePage[]): FakeClient {
  const requests: GhRequest[] = []
  let inFlight = 0
  let maxInFlight = 0
  const client: GhClient = {
    async request(request) {
      requests.push(request)
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        await new Promise((resolve) => setTimeout(resolve, 2))
        const page = pages[requests.length - 1]
        if (page === undefined) throw new Error(`unexpected request ${requests.length}`)
        if (page.error !== undefined) throw page.error
        return {
          status: page.status ?? 200,
          etag: page.etag ?? null,
          body: page.raw ?? JSON.stringify(page.json ?? []),
        }
      } finally {
        inFlight -= 1
      }
    },
  }
  return { client, requests, maxInFlight: () => maxInFlight }
}

function endpoint(request: GhRequest): string {
  const last = request.args[request.args.length - 1]
  if (last === undefined) throw new Error('no endpoint')
  return last
}

/** Distinct records, so a page of the endpoint's size can be faked honestly. */
function manyRecords(count: number, start: number, updatedBase: string): GithubIssue[] {
  const base = must(RAW_PAGE[0])
  const startMs = Date.parse(updatedBase)
  return Array.from({ length: count }, (_, index) => {
    const number = start + index
    return {
      ...base,
      number,
      title: `Generated record ${number}`,
      state: 'open' as const,
      state_reason: null,
      closed_at: null,
      pull_request: null,
      updated_at: new Date(startMs + number * 1000).toISOString(),
    }
  })
}

/** One record with a chosen number, update time and title. */
function recordWith(number: number, updatedAt: string, title: string): GithubIssue {
  return {
    ...must(RAW_PAGE[0]),
    number,
    title,
    state: 'open',
    state_reason: null,
    closed_at: null,
    pull_request: null,
    updated_at: updatedAt,
  }
}

/** A client double that filters like GitHub: records updated at or after `since`. */
function sinceFilteringClient(records: GithubIssue[]): FakeClient {
  const requests: GhRequest[] = []
  let inFlight = 0
  let maxInFlight = 0
  const client: GhClient = {
    async request(request) {
      requests.push(request)
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        await new Promise((resolve) => setTimeout(resolve, 2))
        const since = /[?&]since=([^&]+)/.exec(endpoint(request))?.[1]
        const selected =
          since === undefined ? records : records.filter((record) => record.updated_at >= since)
        return { status: 200, etag: null, body: JSON.stringify(selected) }
      } finally {
        inFlight -= 1
      }
    },
  }
  return { client, requests, maxInFlight: () => maxInFlight }
}

function openStore(workspace: Workspace): TrackerStore {
  return new TrackerStore(join(workspace.cacheDir, 'graph.db'))
}

/** Damage the stored watermark behind the store's back, as a bad write would. */
function tamperWatermark(workspace: Workspace, watermark: string): void {
  const db = new Database(join(workspace.cacheDir, 'graph.db'))
  try {
    db.prepare('UPDATE sync_state SET watermark = ?').run(watermark)
  } finally {
    db.close()
  }
}

function summaryOf(overrides: Partial<SyncSummary> = {}): Partial<SyncSummary> {
  return {
    repository: { owner: 'kanitmann01', name: 'nexuus-bot' },
    full: false,
    requests: 1,
    fetched: 6,
    tickets: { total: 6, open: 1, closed: 3, merged: 2 },
    linked: 0,
    watermark: WATERMARK,
    shortCircuited: false,
    ...overrides,
  }
}

describe('syncTickets', () => {
  it('reads the first page and stores the records with their watermark', async () => {
    const workspace = makeWorkspace()
    const fake = fakeClient([{ json: RAW_PAGE, etag: 'etag-1' }])
    const summary = await syncTickets({
      workspace,
      client: fake.client,
      now: () => NOW,
    })
    expect(summary).toMatchObject(summaryOf())
    expect(summary.durationMs).toBeGreaterThanOrEqual(0)
    expect(fake.requests).toHaveLength(1)
    expect(endpoint(must(fake.requests[0]))).toBe(
      'repos/kanitmann01/nexuus-bot/issues?state=all&per_page=100',
    )
    const store = openStore(workspace)
    try {
      expect(store.listTickets(REPO)).toHaveLength(6)
      expect(store.syncState(REPO)).toEqual({
        repository: REPO,
        watermark: WATERMARK,
        lastSyncAt: NOW_TEXT,
        etag: 'etag-1',
      })
    } finally {
      store.close()
    }
  })

  it('uses the target GitHub repository, not the target folder name', async () => {
    const workspace = makeWorkspace('my-target')
    const fake = fakeClient([{ json: RAW_PAGE }])
    await syncTickets({ workspace, client: fake.client, now: () => NOW })
    expect(endpoint(must(fake.requests[0]))).toContain('repos/kanitmann01/nexuus-bot/issues')
  })

  it('continues from the watermark on the next sync, upserting the boundary record', async () => {
    const workspace = makeWorkspace()
    const first = fakeClient([{ json: RAW_PAGE }])
    await syncTickets({ workspace, client: first.client, now: () => NOW })
    const sincePage = githubIssuesPageSchema.parse(fixture('issues-since.json'))
    const second = fakeClient([{ json: sincePage }])
    const later = new Date('2026-12-11T09:00:00.000Z')
    const summary = await syncTickets({ workspace, client: second.client, now: () => later })
    expect(endpoint(must(second.requests[0]))).toBe(
      `repos/kanitmann01/nexuus-bot/issues?state=all&per_page=100&since=2026-12-10T23:19:41.000Z`,
    )
    expect(summary.fetched).toBe(1)
    expect(summary.watermark).toBe(WATERMARK)
    expect(summary.tickets.total).toBe(6)
    const store = openStore(workspace)
    try {
      expect(store.syncState(REPO)?.lastSyncAt).toBe(later.toISOString())
    } finally {
      store.close()
    }
  })

  it('runs the requests one at a time, in page order', async () => {
    const workspace = makeWorkspace()
    const fake = fakeClient([
      { json: manyRecords(100, 1, '2026-12-01T00:00:00Z') },
      { json: manyRecords(100, 101, '2026-12-01T00:00:00Z') },
      { json: manyRecords(1, 201, '2026-12-01T00:00:00Z') },
    ])
    const summary = await syncTickets({ workspace, client: fake.client, now: () => NOW })
    expect(fake.maxInFlight()).toBe(1)
    expect(fake.requests).toHaveLength(3)
    expect(endpoint(must(fake.requests[0]))).not.toContain('&page=')
    expect(endpoint(must(fake.requests[1]))).toContain('page=2')
    expect(endpoint(must(fake.requests[2]))).toContain('page=3')
    expect(must(fake.requests[0]).headers).toBe(true)
    expect(must(fake.requests[1]).headers).toBe(false)
    expect(summary.fetched).toBe(201)
    expect(summary.tickets.total).toBe(201)
  })

  it('short-circuits on a 304 and stores nothing', async () => {
    const workspace = makeWorkspace()
    await syncTickets({
      workspace,
      client: fakeClient([{ json: RAW_PAGE, etag: 'etag-1' }]).client,
      now: () => NOW,
    })
    const fake = fakeClient([{ status: 304, etag: 'etag-1' }])
    const later = new Date('2026-12-11T09:00:00.000Z')
    const summary = await syncTickets({ workspace, client: fake.client, now: () => later })
    expect(summary.shortCircuited).toBe(true)
    expect(summary.fetched).toBe(0)
    expect(summary.watermark).toBe(WATERMARK)
    expect(fake.requests[0]?.args).toContain('If-None-Match: etag-1')
    const store = openStore(workspace)
    try {
      expect(store.listTickets(REPO)).toHaveLength(6)
      expect(store.syncState(REPO)).toEqual({
        repository: REPO,
        watermark: WATERMARK,
        lastSyncAt: later.toISOString(),
        etag: 'etag-1',
      })
    } finally {
      store.close()
    }
  })

  it('ends in the same cache state with and without a 304', async () => {
    const withEtag = makeWorkspace()
    const withoutEtag = makeWorkspace()
    for (const workspace of [withEtag, withoutEtag]) {
      await syncTickets({
        workspace,
        client: fakeClient([{ json: RAW_PAGE, etag: 'etag-1' }]).client,
        now: () => NOW,
      })
    }
    const later = new Date('2026-12-11T09:00:00.000Z')
    await syncTickets({
      workspace: withEtag,
      client: fakeClient([{ status: 304, etag: 'etag-1' }]).client,
      now: () => later,
    })
    await syncTickets({
      workspace: withoutEtag,
      client: fakeClient([{ json: RAW_PAGE, etag: 'etag-1' }]).client,
      now: () => later,
    })
    const a = openStore(withEtag)
    const b = openStore(withoutEtag)
    try {
      expect(a.listTickets(REPO)).toEqual(b.listTickets(REPO))
      expect(a.syncState(REPO)).toEqual(b.syncState(REPO))
    } finally {
      a.close()
      b.close()
    }
  })

  it('--full ignores the watermark and reads everything again', async () => {
    const workspace = makeWorkspace()
    await syncTickets({
      workspace,
      client: fakeClient([{ json: RAW_PAGE }]).client,
      now: () => NOW,
    })
    const fake = fakeClient([{ json: RAW_PAGE }])
    const summary = await syncTickets({
      workspace,
      client: fake.client,
      full: true,
      now: () => NOW,
    })
    expect(endpoint(must(fake.requests[0]))).not.toContain('since=')
    expect(summary.full).toBe(true)
    expect(summary.fetched).toBe(6)
    expect(summary.watermark).toBe(WATERMARK)
  })

  it('--full removes cached tickets the read no longer returns, an incremental sync never does', async () => {
    const workspace = makeWorkspace()
    await syncTickets({
      workspace,
      client: fakeClient([{ json: RAW_PAGE }]).client,
      now: () => NOW,
    })
    const kept = RAW_PAGE.filter((record) => record.number !== 219)
    const full = await syncTickets({
      workspace,
      client: fakeClient([{ json: kept }]).client,
      full: true,
      now: () => NOW,
    })
    expect(full.removed).toBe(1)
    let store = openStore(workspace)
    try {
      expect(store.ticketCounts(REPO).total).toBe(5)
      expect(store.getTicket(REPO, 219)).toBeNull()
    } finally {
      store.close()
    }

    await syncTickets({
      workspace,
      client: fakeClient([{ json: kept.filter((record) => record.number !== 236) }]).client,
      now: () => NOW,
    })
    store = openStore(workspace)
    try {
      expect(store.ticketCounts(REPO).total).toBe(5)
      expect(store.getTicket(REPO, 236)).not.toBeNull()
    } finally {
      store.close()
    }
  })

  it('re-reads five minutes before the watermark so a mid-sync update is not lost', async () => {
    const workspace = makeWorkspace()
    await syncTickets({
      workspace,
      client: fakeClient([
        {
          json: [
            recordWith(901, '2026-12-10T23:20:00Z', 'before'),
            recordWith(902, '2026-12-10T23:24:00Z', 'newest'),
          ],
        },
      ]).client,
      now: () => NOW,
    })
    // #901 was updated at 23:21 while the sync was reading, below #902's
    // updated_at, so a strict watermark would never ask for it again.
    const fake = sinceFilteringClient([
      recordWith(901, '2026-12-10T23:21:00Z', 'after the sync'),
      recordWith(902, '2026-12-10T23:24:00Z', 'newest'),
    ])
    await syncTickets({ workspace, client: fake.client, now: () => NOW })
    expect(endpoint(must(fake.requests[0]))).toContain('since=2026-12-10T23:19:00.000Z')
    const store = openStore(workspace)
    try {
      expect(store.getTicket(REPO, 901)?.title).toBe('after the sync')
    } finally {
      store.close()
    }
  })

  it('retries once without the ETag when the tool refuses the argument', async () => {
    const workspace = makeWorkspace()
    await syncTickets({
      workspace,
      client: fakeClient([{ json: RAW_PAGE, etag: 'W/"etag-1"' }]).client,
      now: () => NOW,
    })
    const fake = fakeClient([
      {
        error: new AtlasError({
          code: ATLAS_CODES.toolArgument,
          message: 'The tool gh could not be run',
          why: 'The value contains a double quote',
        }),
      },
      { json: RAW_PAGE, etag: 'W/"etag-1"' },
    ])
    const summary = await syncTickets({ workspace, client: fake.client, now: () => NOW })
    expect(fake.requests).toHaveLength(2)
    expect(must(fake.requests[0]).conditional).toBe(true)
    expect(must(fake.requests[0]).args).toContain('If-None-Match: W/"etag-1"')
    expect(must(fake.requests[1]).conditional).toBe(false)
    expect(must(fake.requests[1]).args).not.toContain('-H')
    expect(summary.conditionalSkipped).toBe(true)
    expect(summary.tickets.total).toBe(6)
  })

  it('does not retry a refusal when the request had no conditional header', async () => {
    const workspace = makeWorkspace()
    const fake = fakeClient([
      {
        error: new AtlasError({
          code: ATLAS_CODES.toolArgument,
          message: 'The tool gh could not be run',
          why: 'The value contains a double quote',
        }),
      },
    ])
    await expect(
      syncTickets({ workspace, client: fake.client, now: () => NOW }),
    ).rejects.toMatchObject({ code: ATLAS_CODES.toolArgument })
    expect(fake.requests).toHaveLength(1)
  })

  it('treats an unparsable watermark as absent and warns once', async () => {
    const workspace = makeWorkspace()
    await syncTickets({
      workspace,
      client: fakeClient([{ json: RAW_PAGE }]).client,
      now: () => NOW,
    })
    tamperWatermark(workspace, 'yesterday')
    const fake = fakeClient([{ json: RAW_PAGE }])
    const summary = await syncTickets({ workspace, client: fake.client, now: () => NOW })
    expect(endpoint(must(fake.requests[0]))).not.toContain('since=')
    expect(summary.warnings).toHaveLength(1)
    expect(must(summary.warnings[0])).toContain('yesterday')
    expect(summary.watermark).toBe(WATERMARK)
  })

  it('--full never reads an unparsable watermark', async () => {
    const workspace = makeWorkspace()
    await syncTickets({
      workspace,
      client: fakeClient([{ json: RAW_PAGE }]).client,
      now: () => NOW,
    })
    tamperWatermark(workspace, 'yesterday')
    const fake = fakeClient([{ json: RAW_PAGE }])
    const summary = await syncTickets({
      workspace,
      client: fake.client,
      full: true,
      now: () => NOW,
    })
    expect(summary.warnings).toEqual([])
    expect(endpoint(must(fake.requests[0]))).not.toContain('since=')
    expect(summary.watermark).toBe(WATERMARK)
  })

  it('a failure on the third page keeps the first two and the old watermark', async () => {
    const workspace = makeWorkspace()
    await syncTickets({
      workspace,
      client: fakeClient([{ json: RAW_PAGE }]).client,
      now: () => NOW,
    })
    const fake = fakeClient([
      { json: manyRecords(100, 1001, '2026-12-11T00:00:00Z') },
      { json: manyRecords(100, 1101, '2026-12-11T00:00:00Z') },
      {
        error: new AtlasError({
          code: ATLAS_CODES.syncFailed,
          message: 'Reading the tickets from GitHub failed',
          why: 'gh: HTTP 500: Internal Server Error',
        }),
      },
    ])
    const failure = syncTickets({ workspace, client: fake.client, now: () => NOW })
    await expect(failure).rejects.toMatchObject({
      name: 'AtlasError',
      code: ATLAS_CODES.syncFailed,
      why: 'gh: HTTP 500: Internal Server Error',
      preserved: expect.stringContaining('watermark'),
    })
    const store = openStore(workspace)
    try {
      expect(store.ticketCounts(REPO).total).toBe(206)
      expect(store.syncState(REPO)?.watermark).toBe(WATERMARK)
    } finally {
      store.close()
    }
  })

  it.each([
    ['invalid JSON', { raw: 'not json' }],
    ['a page that fails validation', { json: [{ number: 'one' }] }],
  ])('stores nothing when a page is %s', async (_name, page) => {
    const workspace = makeWorkspace()
    const fake = fakeClient([page])
    await expect(
      syncTickets({ workspace, client: fake.client, now: () => NOW }),
    ).rejects.toMatchObject({
      code: ATLAS_CODES.ghInvalid,
      // The shared issuesText helper names the failing field.
      ...('json' in page ? { why: expect.stringContaining('0.number') } : {}),
    })
    const store = openStore(workspace)
    try {
      expect(store.listTickets(REPO)).toEqual([])
      expect(store.syncState(REPO)).toBeNull()
    } finally {
      store.close()
    }
  })
})

describe('syncStatus', () => {
  it('is null before the first sync', () => {
    const workspace = makeWorkspace()
    expect(syncStatus(workspace, NOW)).toBeNull()
  })

  it('reports the last sync, its age, the watermark and the counts', async () => {
    const workspace = makeWorkspace()
    await syncTickets({
      workspace,
      client: fakeClient([{ json: RAW_PAGE }]).client,
      now: () => NOW,
    })
    const later = new Date(NOW.getTime() + 90_000)
    expect(syncStatus(workspace, later)).toEqual({
      lastSyncAt: NOW_TEXT,
      ageMs: 90_000,
      watermark: WATERMARK,
      tickets: { total: 6, open: 1, closed: 3, merged: 2 },
      linked: 0,
    })
  })
})

describe('formatAge', () => {
  it.each([
    [0, '0s'],
    [42_000, '42s'],
    [90_000, '1m'],
    [3_600_000, '1h'],
    [2 * 86_400_000, '2d'],
  ])('formats %j ms as %j', (ms, expected) => {
    expect(formatAge(ms)).toBe(expected)
  })
})
