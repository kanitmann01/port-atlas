import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { ticketFactsSchema } from '../shared/contracts.ts'
import { githubIssuesPageSchema, mapGithubIssue } from './gh.ts'
import { parseMarkers, TrackerStore, ticketFactsOf } from './tickets.ts'

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))
}

const FETCHED_AT = '2026-12-11T08:00:00.000Z'
const REPO = 'kanitmann01/nexuus-bot'

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing fixture record')
  return value
}

describe('parseMarkers', () => {
  it.each([
    ['none in plain text', 'No marker here.', []],
    ['none in a different comment', '<!-- port-atlas -->', []],
    ['none with a missing colon', '<!-- port-atlas F-012 -->', []],
    ['none with a short id', '<!-- port-atlas: F-12 -->', []],
    ['none with a lowercase id', '<!-- port-atlas: f-012 -->', []],
    ['none without spaces', '<!--port-atlas: F-012-->', []],
    ['none with extra words', '<!-- port-atlas: item F-012 -->', []],
    ['one', 'Body\n\n<!-- port-atlas: F-012 -->\n', ['F-012']],
    ['one with a longer id', '<!-- port-atlas: F-1234 -->', ['F-1234']],
    [
      'several in order',
      '<!-- port-atlas: F-034 -->\n<!-- port-atlas: F-012 -->',
      ['F-034', 'F-012'],
    ],
    [
      'a duplicate counted once',
      '<!-- port-atlas: F-012 --> <!-- port-atlas: F-012 -->',
      ['F-012'],
    ],
    ['a marker inside hostile markup', '<script>x</script>\n<!-- port-atlas: F-007 -->', ['F-007']],
    ['an exact match only, not a substring', 'x<!-- port-atlas: F-012 -->y', ['F-012']],
    ['none in a fenced block', 'Example:\n\n```md\n<!-- port-atlas: F-099 -->\n```\n', []],
    ['none in a tilde fence', '~~~\n<!-- port-atlas: F-099 -->\n~~~', []],
    ['none in a quoted reply', '> <!-- port-atlas: F-077 -->', []],
    ['none in a quoted paragraph', '> The ticket said:\n>\n> <!-- port-atlas: F-077 -->\n', []],
    [
      'one after a fence closes',
      '```\n<!-- port-atlas: F-099 -->\n```\n<!-- port-atlas: F-012 -->',
      ['F-012'],
    ],
    [
      'one after a quote ends',
      '> <!-- port-atlas: F-077 -->\n<!-- port-atlas: F-012 -->',
      ['F-012'],
    ],
  ])('%s', (_name, body, expected) => {
    expect(parseMarkers(body)).toEqual(expected)
  })

  it('keeps only the marker outside the examples of a real body', () => {
    const raw = githubIssuesPageSchema.parse([fixture('issue-markers-in-context.json')])
    const record = mapGithubIssue(raw[0] as (typeof raw)[number], FETCHED_AT)
    expect(record.body).toContain('F-099')
    expect(record.body).toContain('F-077')
    expect(record.itemIds).toEqual(['F-012'])
  })
})

describe('ticketFactsOf', () => {
  const page = githubIssuesPageSchema.parse(fixture('issues-page1.json'))
  const records = page.map((raw) => mapGithubIssue(raw, FETCHED_AT))

  it('gives facts the shared ticket contract accepts', () => {
    for (const record of records) {
      const facts = ticketFactsOf(record)
      expect(ticketFactsSchema.parse(facts)).toEqual(facts)
      expect(facts.number).toBe(record.number)
      expect(facts.kind).toBe(record.kind)
      expect(facts.state).toBe(record.state)
    }
  })

  it('carries the close reason and the merge time', () => {
    const notPlanned = records.find((record) => record.number === 236)
    const merged = records.find((record) => record.number === 252)
    expect(ticketFactsOf(must(notPlanned)).stateReason).toBe('completed')
    expect(ticketFactsOf(must(merged)).mergedAt).toBe('2026-12-10T23:24:40Z')
  })

  it('drops a raw close reason the ticket contract does not know', () => {
    const reopened = {
      ...must(records.find((record) => record.number === 254)),
      stateReason: 'reopened',
    }
    const facts = ticketFactsOf(reopened)
    expect(facts.stateReason).toBeUndefined()
    expect(ticketFactsSchema.parse(facts)).toEqual(facts)
  })

  it('leaves out the relations another ticket owns', () => {
    const facts = ticketFactsOf(must(records[0]))
    expect(facts.closingIssues).toBeUndefined()
    expect(facts.blockedBy).toBeUndefined()
  })
})

describe('TrackerStore', () => {
  const stores: TrackerStore[] = []
  const roots: string[] = []

  function store(path = ':memory:'): TrackerStore {
    const created = new TrackerStore(path)
    stores.push(created)
    return created
  }

  afterEach(() => {
    while (stores.length > 0) stores.pop()?.close()
    while (roots.length > 0) rmSync(must(roots.pop()), { recursive: true, force: true })
  })

  const page = githubIssuesPageSchema
    .parse(fixture('issues-page1.json'))
    .map((raw) => mapGithubIssue(raw, FETCHED_AT))

  it('starts empty', () => {
    const s = store()
    expect(s.listTickets(REPO)).toEqual([])
    expect(s.ticketCounts(REPO)).toEqual({ total: 0, open: 0, closed: 0, merged: 0 })
    expect(s.linkedCount(REPO)).toBe(0)
    expect(s.syncState(REPO)).toBeNull()
  })

  it('stores records keyed by number and reads them back in number order', () => {
    const s = store()
    s.upsertTickets(REPO, page)
    const listed = s.listTickets(REPO)
    expect(listed.map((record) => record.number)).toEqual([219, 236, 243, 252, 253, 254])
    expect(s.getTicket(REPO, 254)).toMatchObject({ number: 254, state: 'open', kind: 'issue' })
    expect(s.getTicket(REPO, 999)).toBeNull()
  })

  it('upserts idempotently and replaces a changed record', () => {
    const s = store()
    s.upsertTickets(REPO, page)
    s.upsertTickets(REPO, page)
    expect(s.ticketCounts(REPO).total).toBe(6)
    const changed = { ...must(page[0]), title: 'A new title', updatedAt: '2026-12-11T09:00:00Z' }
    s.upsertTickets(REPO, [changed])
    expect(s.getTicket(REPO, changed.number)?.title).toBe('A new title')
    expect(s.ticketCounts(REPO).total).toBe(6)
  })

  it('counts by state and counts a linked ticket once', () => {
    const s = store()
    s.upsertTickets(REPO, page)
    expect(s.ticketCounts(REPO)).toEqual({ total: 6, open: 1, closed: 3, merged: 2 })
    const hostile = githubIssuesPageSchema
      .parse([fixture('issue-hostile-body.json')])
      .map((raw) => mapGithubIssue(raw, FETCHED_AT))
    s.upsertTickets(REPO, hostile)
    // #219 now carries the F-012 marker; it is still one ticket.
    expect(s.linkedCount(REPO)).toBe(1)
  })

  it('deletes only the tickets it is not told to keep', () => {
    const s = store()
    s.upsertTickets(REPO, page)
    s.upsertTickets('acme/other', page.slice(0, 2))
    expect(s.deleteTicketsNotIn(REPO, [219, 236])).toBe(4)
    expect(s.listTickets(REPO).map((record) => record.number)).toEqual([219, 236])
    expect(s.ticketCounts('acme/other').total).toBe(2)
    expect(s.deleteTicketsNotIn(REPO, [])).toBe(2)
    expect(s.ticketCounts(REPO).total).toBe(0)
  })

  it('keeps two repositories apart', () => {
    const s = store()
    s.upsertTickets(REPO, page)
    s.upsertTickets('acme/other', page.slice(0, 2))
    expect(s.ticketCounts(REPO).total).toBe(6)
    expect(s.ticketCounts('acme/other').total).toBe(2)
  })

  it('round-trips the sync watermark', () => {
    const s = store()
    s.saveSyncState({
      repository: REPO,
      watermark: '2026-12-10T23:24:41Z',
      lastSyncAt: '2026-12-11T08:00:00Z',
      etag: 'abc123',
    })
    expect(s.syncState(REPO)).toEqual({
      repository: REPO,
      watermark: '2026-12-10T23:24:41Z',
      lastSyncAt: '2026-12-11T08:00:00Z',
      etag: 'abc123',
    })
    s.saveSyncState({
      repository: REPO,
      watermark: null,
      lastSyncAt: '2026-12-11T09:00:00Z',
      etag: null,
    })
    expect(s.syncState(REPO)).toEqual({
      repository: REPO,
      watermark: null,
      lastSyncAt: '2026-12-11T09:00:00Z',
      etag: null,
    })
    expect(s.syncState('acme/other')).toBeNull()
  })

  it('reads an unparsable watermark as absent and keeps the raw text', () => {
    const root = mkdtempSync(join(tmpdir(), 'port-atlas-watermark-'))
    roots.push(root)
    const path = join(root, 'graph.db')
    const s = store(path)
    s.saveSyncState({
      repository: REPO,
      watermark: '2026-12-10T23:24:41Z',
      lastSyncAt: '2026-12-11T08:00:00Z',
      etag: null,
    })
    const raw = new Database(path)
    try {
      raw.prepare("UPDATE sync_state SET watermark = 'yesterday', last_sync_at = 'soon'").run()
    } finally {
      raw.close()
    }
    expect(s.syncState(REPO)).toEqual({
      repository: REPO,
      watermark: null,
      lastSyncAt: null,
      etag: null,
    })
    expect(s.storedWatermark(REPO)).toBe('yesterday')
  })
})
