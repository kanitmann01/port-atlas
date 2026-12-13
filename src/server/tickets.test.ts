import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { JobSyncHandler } from '../core/jobs/runner.ts'
import { CACHE_DIR, DB_FILE, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import { githubIssuesPageSchema, mapGithubIssue } from '../tracker/gh.ts'
import { repositoryKey, syncTickets } from '../tracker/sync.ts'
import { TrackerStore } from '../tracker/tickets.ts'
import { createServerApp, type ServerApp } from './app.ts'

const roots: string[] = []
const servers: ServerApp[] = []
const ORIGIN = 'http://127.0.0.1:4398'
const FETCHED_AT = '2026-12-11T08:00:00.000Z'
const LAST_SYNC = '2026-12-11T08:00:00Z'

function testWorkspace(): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-tickets-'))
  roots.push(root)
  mkdirSync(join(root, 'registry', 'items'), { recursive: true })
  // The cache folder exists (the job runner opens its store there) but the
  // database file itself is absent until a sync creates it.
  mkdirSync(join(root, CACHE_DIR), { recursive: true })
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

function writeItem(workspace: Workspace, id: string, ticketNumbers: number[]): void {
  writeFileSync(
    join(workspace.registryDir, 'items', `${id}.json`),
    JSON.stringify({
      schemaVersion: 1,
      id,
      title: `Item ${id}`,
      area: 'Ask',
      parity: 'partial',
      sourceNodeIds: ['agent-desk:File/zoom.py'],
      links: [],
      tickets: ticketNumbers.map((number) => ({ number, kind: 'issue' })),
    }),
  )
}

/** Seed the sync store from the recorded gh page, as a sync would leave it. */
function seedSyncStore(workspace: Workspace): void {
  const raw = JSON.parse(
    readFileSync(new URL('../tracker/fixtures/issues-page1.json', import.meta.url), 'utf8'),
  ) as unknown
  const page = githubIssuesPageSchema.parse(raw)
  const records = page.map((item) => mapGithubIssue(item, FETCHED_AT))
  const withMarker = records.map((record) =>
    record.number === 254 ? { ...record, itemIds: ['F-012'] } : record,
  )
  mkdirSync(workspace.cacheDir, { recursive: true })
  const store = new TrackerStore(join(workspace.cacheDir, DB_FILE))
  try {
    store.upsertTickets(repositoryKey(workspace), withMarker)
    store.saveSyncState({
      repository: repositoryKey(workspace),
      watermark: '2026-12-10T23:24:41Z',
      lastSyncAt: LAST_SYNC,
      etag: null,
    })
  } finally {
    store.close()
  }
}

async function boot(
  seed: boolean,
  options: { runSync?: ((workspace: Workspace) => JobSyncHandler) | undefined } = {},
): Promise<{ workspace: Workspace; server: ServerApp; cookie: string }> {
  const workspace = testWorkspace()
  if (seed) {
    writeItem(workspace, 'F-001', [254])
    writeItem(workspace, 'F-002', [])
    seedSyncStore(workspace)
  }
  const server = createServerApp({
    workspace,
    version: '0.1.0',
    port: 4398,
    ...(options.runSync === undefined ? {} : { runSync: options.runSync(workspace) }),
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
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await server.app.request(`${ORIGIN}${path}`, {
    headers: { origin: ORIGIN, cookie },
  })
  return { status: res.status, json: (await res.json()) as Record<string, unknown> }
}

interface LedgerRow {
  number: number
  kind: string
  title: string
  state: string
  labels: string[]
  linkedItems: string[]
  markerItemIds: string[]
  portItemIds: string[]
  updatedAt: string
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.close()
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true })
})

describe('the tickets resource (ticket #102)', () => {
  it('serves ledger rows from the seeded sync store in number order, with counts and sync facts', async () => {
    const { server, cookie } = await boot(true)
    const { status, json } = await call(server, cookie, '/api/tickets')

    expect(status).toBe(200)
    const rows = json.tickets as LedgerRow[]
    // The recorded page (#219, #236, #243, #252, #253 merged/closed, #254 open),
    // stated order: issue number ascending.
    expect(rows.map((row) => row.number)).toEqual([219, 236, 243, 252, 253, 254])
    expect(json.order).toBe('number ascending')
    expect(json.counts).toEqual({
      all: 6,
      open: 1,
      closed: 5,
      merged: 2,
      linked: 1,
      notLinked: 5,
    })
    expect(json.neverSynced).toBe(false)

    const sync = json.sync as { lastSyncAt: string; ageMs: number; watermark: string | null }
    expect(sync.lastSyncAt).toBe(LAST_SYNC)
    expect(sync.watermark).toBe('2026-12-10T23:24:41Z')
    expect(sync.ageMs).toBeGreaterThanOrEqual(0)

    const first = rows[0] as LedgerRow
    expect(first.kind).toBe('issue')
    expect(first.title).toContain('Ask:')
    expect(first.labels).toEqual(expect.any(Array))
    expect(first.updatedAt).toEqual(expect.any(String))
  })

  it('marks linked items from both the body marker and the port item tickets linkage', async () => {
    const { server, cookie } = await boot(true)
    const { json } = await call(server, cookie, '/api/tickets')
    const rows = json.tickets as LedgerRow[]
    const linked = rows.find((row) => row.number === 254) as LedgerRow
    // F-001 is the registry item whose tickets claim #254; F-012 is the marker
    // the seeded record carries. Both are already-stored linkage, shown as-is.
    expect(linked.portItemIds).toEqual(['F-001'])
    expect(linked.markerItemIds).toEqual(['F-012'])
    expect(linked.linkedItems).toEqual(['F-001', 'F-012'])
    const unlinked = rows.find((row) => row.number === 219) as LedgerRow
    expect(unlinked.linkedItems).toEqual([])
  })

  it('filters by tab (All, Open, Closed including merged, Not linked) and by search text', async () => {
    const { server, cookie } = await boot(true)
    const numbers = async (path: string): Promise<number[]> => {
      const { status, json } = await call(server, cookie, path)
      expect(status, path).toBe(200)
      return (json.tickets as LedgerRow[]).map((row) => row.number)
    }
    expect(await numbers('/api/tickets?tab=open')).toEqual([254])
    expect(await numbers('/api/tickets?tab=closed')).toEqual([219, 236, 243, 252, 253])
    expect(await numbers('/api/tickets?tab=not-linked')).toEqual([219, 236, 243, 252, 253])
    expect(await numbers('/api/tickets?q=onboarding')).toEqual([236, 253])
    expect(await numbers('/api/tickets?q=254')).toEqual([254])
    expect(await numbers('/api/tickets?q=F-012')).toEqual([254])
    expect(await numbers('/api/tickets?q=no-such-ticket')).toEqual([])
    // Counts stay the whole-store counts whatever the filter shows.
    const { json } = await call(server, cookie, '/api/tickets?tab=open&q=no-such-ticket')
    expect(json.counts).toMatchObject({ all: 6, open: 1, closed: 5, notLinked: 5 })
  })

  it('refuses an unknown tab with a coded bad request', async () => {
    const { server, cookie } = await boot(true)
    const { status, json } = await call(server, cookie, '/api/tickets?tab=merged-only')
    expect(status).toBe(400)
    const error = json.error as { code: string; message: string }
    expect(error.code).toBe('CONSOLE_BAD_REQUEST')
    expect(error.message).toContain('tab')
  })

  it('serves one synced ticket detail with its body, and refuses an unknown number with a coded error', async () => {
    const { server, cookie } = await boot(true)
    const found = await call(server, cookie, '/api/tickets/254')
    expect(found.status).toBe(200)
    const ticket = found.json.ticket as LedgerRow & { body: string; url: string }
    expect(ticket.number).toBe(254)
    expect(ticket.body).toContain('desk health signal')
    expect(ticket.url).toContain('/issues/254')
    expect(ticket.linkedItems).toEqual(['F-001', 'F-012'])
    expect(found.json.sync).toMatchObject({ lastSyncAt: LAST_SYNC })

    const missing = await call(server, cookie, '/api/tickets/9999')
    expect(missing.status).toBe(404)
    const error = missing.json.error as { code: string; message: string; fix?: string }
    expect(error.code).toBe('CONSOLE_TICKET_NOT_FOUND')
    expect(error.message).toContain('9999')

    const invalid = await call(server, cookie, '/api/tickets/nope')
    expect(invalid.status).toBe(400)
    expect((invalid.json.error as { code: string }).code).toBe('CONSOLE_BAD_REQUEST')
  })

  it('answers an empty ledger, not an error, when the sync store has no tickets yet', async () => {
    const { server, cookie, workspace } = await boot(false)
    // The store file exists (as atlas sync would leave it) but holds nothing.
    mkdirSync(workspace.cacheDir, { recursive: true })
    const store = new TrackerStore(join(workspace.cacheDir, DB_FILE))
    store.saveSyncState({
      repository: repositoryKey(workspace),
      watermark: null,
      lastSyncAt: LAST_SYNC,
      etag: null,
    })
    store.close()
    expect(existsSync(join(workspace.cacheDir, DB_FILE))).toBe(true)

    const { status, json } = await call(server, cookie, '/api/tickets')
    expect(status).toBe(200)
    expect(json.tickets).toEqual([])
    expect(json.counts).toEqual({ all: 0, open: 0, closed: 0, merged: 0, linked: 0, notLinked: 0 })
    expect(json.sync).toMatchObject({ lastSyncAt: LAST_SYNC })
    expect(json.neverSynced).toBe(false)
  })

  it('names a never-synced store plainly instead of inventing an empty sync', async () => {
    const { server, cookie, workspace } = await boot(false)
    // The shared workspace database file exists by now (the job runner
    // opened it at boot), but no sync has ever been recorded in it.
    const { status, json } = await call(server, cookie, '/api/tickets')
    expect(status).toBe(200)
    expect(json.tickets).toEqual([])
    expect(json.sync).toBeNull()
    expect(json.neverSynced).toBe(true)
    void workspace
  })

  it('filters by kind and label end to end, with whole-store facets beside them', async () => {
    const { server, cookie } = await boot(true)
    const numbers = async (path: string): Promise<number[]> => {
      const { status, json } = await call(server, cookie, path)
      expect(status, path).toBe(200)
      return (json.tickets as LedgerRow[]).map((row) => row.number)
    }
    // The recorded page: issues #219, #236, #254; pull requests #243, #252, #253.
    expect(await numbers('/api/tickets?kind=pr')).toEqual([243, 252, 253])
    expect(await numbers('/api/tickets?kind=issue')).toEqual([219, 236, 254])
    expect(await numbers('/api/tickets?kind=all')).toEqual([219, 236, 243, 252, 253, 254])
    // Label matching is case-insensitive and combines with kind and tab.
    expect(await numbers('/api/tickets?label=READY-FOR-AGENT')).toEqual([219])
    expect(await numbers('/api/tickets?kind=issue&label=needs-triage')).toEqual([254])
    expect(await numbers('/api/tickets?kind=pr&label=needs-triage')).toEqual([])
    expect(await numbers('/api/tickets?label=no-such-label')).toEqual([])

    const { json } = await call(server, cookie, '/api/tickets?kind=pr&label=needs-triage')
    // Facets and counts describe the whole store whatever the filters show.
    expect(json.facets).toEqual({
      labels: [
        { label: 'needs-triage', count: 1 },
        { label: 'ready-for-agent', count: 1 },
      ],
      kinds: [
        { kind: 'issue', count: 3 },
        { kind: 'pr', count: 3 },
      ],
    })
    expect(json.counts).toMatchObject({ all: 6, open: 1, closed: 5 })

    const bad = await call(server, cookie, '/api/tickets?kind=comment')
    expect(bad.status).toBe(400)
    const error = bad.json.error as { code: string; message: string }
    expect(error.code).toBe('CONSOLE_BAD_REQUEST')
    expect(error.message).toContain('kind')
  })

  it('starts the sync job over the stub gh, serialised to one job at a time', async () => {
    const page = readFileSync(
      new URL('../tracker/fixtures/issues-page1.json', import.meta.url),
      'utf8',
    )
    const { server, cookie } = await boot(false, {
      runSync: (workspace) => async () => {
        // Keep the job in flight long enough for a second start to join it.
        await new Promise((resolve) => setTimeout(resolve, 200))
        const summary = await syncTickets({
          workspace,
          client: {
            async request() {
              return { status: 200, etag: null, body: page }
            },
          },
        })
        return { fetched: summary.fetched, total: summary.tickets.total }
      },
    })
    const postSync = async (): Promise<{ id: string; type: string; state: string }> => {
      const res = await server.app.request(`${ORIGIN}/api/jobs/sync`, {
        method: 'POST',
        headers: { origin: ORIGIN, cookie },
      })
      expect(res.status).toBe(200)
      const json = (await res.json()) as { job: { id: string; type: string; state: string } }
      return json.job
    }

    const first = await postSync()
    const second = await postSync()
    expect(second.id).toBe(first.id)
    expect(first.type).toBe('sync')

    const finished = await server.jobs.waitFor(first.id)
    expect(finished.state).toBe('succeeded')
    expect(finished.phase).toBe('Synced 6 tickets (6 fetched)')

    // The ledger now reads what the stub gh page filled.
    const { json } = await call(server, cookie, '/api/tickets')
    expect(json.counts).toMatchObject({ all: 6, open: 1, closed: 5, merged: 2 })
    expect(json.neverSynced).toBe(false)

    // After it lands, a new start is a new job (an incremental re-read).
    const third = await postSync()
    expect(third.id).not.toBe(first.id)
    expect((await server.jobs.waitFor(third.id)).state).toBe('succeeded')
  })

  it('offers no write route: creation stays deferred and posting is refused', async () => {
    const { server, cookie } = await boot(true)
    const res = await server.app.request(`${ORIGIN}/api/tickets`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'A new ticket' }),
    })
    expect(res.status).toBe(404)
    // And the seeded store is unchanged by the attempt.
    const { json } = await call(server, cookie, '/api/tickets')
    expect(json.counts).toMatchObject({ all: 6 })
  })

  it('previews the link dry run for a synced ticket, naming gate blockers and writing nothing (ticket #27)', async () => {
    const { workspace, server, cookie } = await boot(true)
    const dbPath = join(workspace.cacheDir, DB_FILE)
    const before = readFileSync(dbPath)

    // F-001 has no criteria in this seed, so the gate blockers are named.
    const preview = await call(server, cookie, '/api/tickets/254/link-preview?item=F-001')
    expect(preview.status).toBe(200)
    expect(preview.json).toMatchObject({
      mode: 'preview',
      action: 'link',
      itemId: 'F-001',
      ticketNumber: 254,
      repository: 'kanitmann01/nexuus-bot',
      marker: '<!-- port-atlas: F-001 -->',
      alreadyMarked: false,
      ready: false,
      linked: 0,
    })
    expect(preview.json.gateBlockers).toEqual([
      'acceptance criteria are not recorded for this item',
    ])
    const argv = preview.json.wouldRunGhArgv as string[]
    expect(argv.slice(0, 4)).toEqual([
      'api',
      'repos/kanitmann01/nexuus-bot/issues/254',
      '--method',
      'PATCH',
    ])
    expect(
      (preview.json.bodyAfter as string).trimEnd().endsWith('<!-- port-atlas: F-001 -->'),
    ).toBe(true)

    // The preview is a read: the sync store bytes are unchanged.
    expect(readFileSync(dbPath)).toEqual(before)

    const missingItem = await call(server, cookie, '/api/tickets/254/link-preview')
    expect(missingItem.status).toBe(400)

    const unknownItem = await call(server, cookie, '/api/tickets/254/link-preview?item=F-404')
    expect(unknownItem.status).toBe(404)
    expect((unknownItem.json.error as { code: string }).code).toBe('ATLAS_ITEM_UNKNOWN')

    const unknownTicket = await call(server, cookie, '/api/tickets/999/link-preview?item=F-001')
    expect(unknownTicket.status).toBe(404)
    expect((unknownTicket.json.error as { code: string }).code).toBe('ATLAS_TICKET_UNKNOWN')

    expect(readFileSync(dbPath)).toEqual(before)
  })
})
