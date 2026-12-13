import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { CACHE_DIR, DB_FILE } from '../core/workspace/config.ts'
import type { SyncStatus, SyncSummary } from '../tracker/sync.ts'
import { TrackerStore } from '../tracker/tickets.ts'
import { createSeam, parseJson, runAsProcess, type Seam, stubCalls } from './seam.test-utils.ts'

const REPO = 'kanitmann01/nexuus-bot'
const FIXTURES = new URL('../tracker/fixtures/', import.meta.url)

function fixturePath(name: string): string {
  return fileURLToPath(new URL(name, FIXTURES))
}

const seams: Seam[] = []

function seam(): Seam {
  const created = createSeam({ withStub: false, withGhStub: true })
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

function openStore(s: Seam): TrackerStore {
  return new TrackerStore(join(s.workspace, CACHE_DIR, DB_FILE))
}

interface StatusJson {
  sync: SyncStatus | null
}

/**
 * The command-line seam for the tracker: a stub gh on the PATH answers with
 * recorded pages, and the cache is read back through the tracker's queries.
 */
describe('atlas sync as a real process', { timeout: 30_000 }, () => {
  it('syncs read-only, then reports the cache in status', () => {
    const s = seam()
    expect(
      runAsProcess(s, [
        'init',
        '--source',
        s.source,
        '--target',
        s.target,
        '--owner',
        'kanitmann01',
      ]).code,
    ).toBe(0)

    const before = runAsProcess(s, ['status', '--json'])
    expect(before.code, before.stderr).toBe(0)
    expect(parseJson<StatusJson>(before).sync).toBeNull()
    expect(runAsProcess(s, ['status']).stdout).toContain('sync       never')

    const env = {
      ...s.env,
      ATLAS_GH_FIRST_PAGE: fixturePath('issues-page1.json'),
      ATLAS_GH_ETAG: 'etag-1',
    }
    const sync = runAsProcess(s, ['sync', '--json'], env)
    expect(sync.code, sync.stderr).toBe(0)
    expect(parseJson<SyncSummary>(sync)).toMatchObject({
      repository: { owner: 'kanitmann01', name: 'nexuus-bot' },
      full: false,
      requests: 1,
      fetched: 6,
      tickets: { total: 6, open: 1, closed: 3, merged: 2 },
      linked: 0,
      watermark: '2026-12-10T23:24:41Z',
      shortCircuited: false,
    })

    const calls = stubCalls(s)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.argv).toEqual([
      'api',
      '--include',
      `repos/${REPO}/issues?state=all&per_page=100`,
    ])

    const store = openStore(s)
    try {
      expect(store.listTickets(REPO)).toHaveLength(6)
      expect(store.syncState(REPO)).toMatchObject({
        repository: REPO,
        watermark: '2026-12-10T23:24:41Z',
        etag: 'etag-1',
      })
    } finally {
      store.close()
    }

    const after = runAsProcess(s, ['status', '--json'])
    const status = parseJson<StatusJson>(after)
    expect(status.sync).toMatchObject({
      watermark: '2026-12-10T23:24:41Z',
      tickets: { total: 6, open: 1, closed: 3, merged: 2 },
      linked: 0,
    })
    expect(runAsProcess(s, ['status']).stdout).toContain('ago')
  })

  it('sends since with the previous watermark on the next sync', () => {
    const s = seam()
    expect(
      runAsProcess(s, [
        'init',
        '--source',
        s.source,
        '--target',
        s.target,
        '--owner',
        'kanitmann01',
      ]).code,
    ).toBe(0)
    const env = {
      ...s.env,
      ATLAS_GH_FIRST_PAGE: fixturePath('issues-page1.json'),
      ATLAS_GH_ETAG: 'etag-1',
    }
    expect(runAsProcess(s, ['sync', '--json'], env).code).toBe(0)

    const second = runAsProcess(s, ['sync', '--json'], {
      ...env,
      ATLAS_GH_SINCE_PAGE: fixturePath('issues-since.json'),
    })
    expect(second.code, second.stderr).toBe(0)
    const summary = parseJson<SyncSummary>(second)
    expect(summary).toMatchObject({
      requests: 1,
      fetched: 1,
      tickets: { total: 6 },
      watermark: '2026-12-10T23:24:41Z',
    })

    const calls = stubCalls(s)
    expect(calls).toHaveLength(2)
    expect(calls[1]?.argv).toEqual([
      'api',
      '--include',
      '-H',
      'If-None-Match: etag-1',
      `repos/${REPO}/issues?state=all&per_page=100&since=2026-12-10T23:19:41.000Z`,
    ])
  })

  // A .cmd shim cannot carry a double quote; a real gh.exe can. The retry is
  // only observable where the stub is a cmd shim.
  it.runIf(process.platform === 'win32')(
    'retries without a quoted ETag the cmd stub refuses',
    () => {
      const s = seam()
      expect(
        runAsProcess(s, [
          'init',
          '--source',
          s.source,
          '--target',
          s.target,
          '--owner',
          'kanitmann01',
        ]).code,
      ).toBe(0)
      const env = {
        ...s.env,
        ATLAS_GH_FIRST_PAGE: fixturePath('issues-page1.json'),
        ATLAS_GH_ETAG: 'W/"etag-1"',
      }
      expect(runAsProcess(s, ['sync', '--json'], env).code).toBe(0)

      const second = runAsProcess(s, ['sync', '--json'], env)
      expect(second.code, second.stderr).toBe(0)
      expect(parseJson<SyncSummary>(second)).toMatchObject({
        requests: 1,
        fetched: 6,
        conditionalSkipped: true,
      })
      const calls = stubCalls(s)
      expect(calls).toHaveLength(2)
      expect(calls[1]?.argv.some((arg) => arg.startsWith('If-None-Match'))).toBe(false)
    },
  )

  it('short-circuits an unchanged sync when the conditional request answers 304', () => {
    const s = seam()
    expect(
      runAsProcess(s, [
        'init',
        '--source',
        s.source,
        '--target',
        s.target,
        '--owner',
        'kanitmann01',
      ]).code,
    ).toBe(0)
    const env = {
      ...s.env,
      ATLAS_GH_FIRST_PAGE: fixturePath('issues-page1.json'),
      ATLAS_GH_ETAG: 'etag-1',
    }
    expect(runAsProcess(s, ['sync', '--json'], env).code).toBe(0)

    const conditional = runAsProcess(s, ['sync', '--json'], { ...env, ATLAS_GH_304: '1' })
    expect(conditional.code, conditional.stderr).toBe(0)
    expect(parseJson<SyncSummary>(conditional)).toMatchObject({
      requests: 1,
      fetched: 0,
      shortCircuited: true,
      watermark: '2026-12-10T23:24:41Z',
    })
    const store = openStore(s)
    try {
      expect(store.ticketCounts(REPO).total).toBe(6)
    } finally {
      store.close()
    }
  })

  it('keeps the cache and the watermark when page three fails, and a full sync recovers', () => {
    const s = seam()
    expect(
      runAsProcess(s, [
        'init',
        '--source',
        s.source,
        '--target',
        s.target,
        '--owner',
        'kanitmann01',
      ]).code,
    ).toBe(0)
    const env = {
      ...s.env,
      ATLAS_GH_FIRST_PAGE: fixturePath('multi-page-1.json'),
      ATLAS_GH_SECOND_PAGE: fixturePath('multi-page-2.json'),
      ATLAS_GH_THIRD_PAGE: fixturePath('multi-page-3.json'),
      ATLAS_GH_FAIL_PAGE: '3',
    }

    const failed = runAsProcess(s, ['sync', '--json'], env)
    expect(failed.code).toBe(1)
    const payload = JSON.parse(failed.stderr) as {
      error: { code: string; why: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_SYNC_FAILED')
    expect(payload.error.why).toContain('HTTP 500')
    expect(payload.error.preserved).toContain('watermark')

    // Counted by hand: page one and page two hold 100 records each.
    let store = openStore(s)
    try {
      expect(store.ticketCounts(REPO).total).toBe(200)
      expect(store.syncState(REPO)).toBeNull()
    } finally {
      store.close()
    }
    expect(stubCalls(s).map((call) => call.argv[call.argv.length - 1])).toEqual([
      `repos/${REPO}/issues?state=all&per_page=100`,
      `repos/${REPO}/issues?state=all&per_page=100&page=2`,
      `repos/${REPO}/issues?state=all&per_page=100&page=3`,
    ])

    const recovered = runAsProcess(s, ['sync', '--json', '--full'], {
      ...env,
      ATLAS_GH_FAIL_PAGE: '',
    })
    expect(recovered.code, recovered.stderr).toBe(0)
    // Counted by hand from the three recorded pages: 254 records, 8 open,
    // 116 closed, 130 merged, the latest updated_at 2026-12-10T23:24:42Z.
    expect(parseJson<SyncSummary>(recovered)).toMatchObject({
      full: true,
      requests: 3,
      fetched: 254,
      tickets: { total: 254, open: 8, closed: 116, merged: 130 },
      removed: 0,
      watermark: '2026-12-10T23:24:42Z',
    })
    store = openStore(s)
    try {
      expect(store.ticketCounts(REPO)).toEqual({ total: 254, open: 8, closed: 116, merged: 130 })
      expect(store.syncState(REPO)?.watermark).toBe('2026-12-10T23:24:42Z')
    } finally {
      store.close()
    }
    const calls = stubCalls(s)
    expect(calls).toHaveLength(6)
    expect(calls[3]?.argv[calls[3].argv.length - 1]).toBe(
      `repos/${REPO}/issues?state=all&per_page=100`,
    )
  })

  it('prints the full error anatomy when a page fails, keeping the cache', () => {
    const s = seam()
    expect(
      runAsProcess(s, [
        'init',
        '--source',
        s.source,
        '--target',
        s.target,
        '--owner',
        'kanitmann01',
      ]).code,
    ).toBe(0)
    const result = runAsProcess(s, ['sync', '--json'], {
      ...s.env,
      ATLAS_GH_FIRST_PAGE: fixturePath('issues-page1.json'),
      ATLAS_GH_FAIL: 'page',
    })
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; message: string; why: string; fix: string; preserved: string }
    }
    expect(payload.error.code).toBe('ATLAS_SYNC_FAILED')
    expect(payload.error.why).toContain('HTTP 500')
    expect(payload.error.fix).toBeTruthy()
    expect(payload.error.preserved).toContain('watermark')
  })

  it("puts gh's own message in why when the login is refused", () => {
    const s = seam()
    expect(
      runAsProcess(s, [
        'init',
        '--source',
        s.source,
        '--target',
        s.target,
        '--owner',
        'kanitmann01',
      ]).code,
    ).toBe(0)
    const result = runAsProcess(s, ['sync', '--json'], {
      ...s.env,
      ATLAS_GH_FIRST_PAGE: fixturePath('issues-page1.json'),
      ATLAS_GH_FAIL: 'auth',
    })
    expect(result.code).toBe(1)
    const payload = JSON.parse(result.stderr) as {
      error: { code: string; why: string; fix: string }
    }
    expect(payload.error.code).toBe('ATLAS_GH_AUTH')
    expect(payload.error.why).toContain('Bad credentials')
    // A 404 may mean no access, or a misspelled or renamed repository.
    expect(payload.error.why).toContain('no access')
    expect(payload.error.why).toContain('renamed')
    expect(payload.error.fix).toContain('atlas.config.json')
    expect(payload.error.fix).toContain('gh auth status')
  })
})
