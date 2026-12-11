import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import {
  buildIssuesRequest,
  createGhClient,
  type GhRequest,
  githubIssuesPageSchema,
  mapGithubIssue,
} from './gh.ts'

/** A recorded answer from the real repository, trimmed to the kept fields. */
function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))
}

const FETCHED_AT = '2026-12-11T08:00:00.000Z'

const BASE = { owner: 'kanitmann01', name: 'nexuus-bot' }

/** The endpoint argument is always the last one. */
function endpoint(request: GhRequest): string {
  const last = request.args[request.args.length - 1]
  if (last === undefined) throw new Error('no endpoint')
  return last
}

function endpointPath(request: GhRequest): string {
  return endpoint(request).split('?')[0] ?? ''
}

function expectReadOnly(request: GhRequest): void {
  expect(request.args[0]).toBe('api')
  for (const forbidden of ['--method', '-X', '-f', '-F', '--input']) {
    expect(request.args).not.toContain(forbidden)
  }
  expect(request.args.some((arg) => arg.startsWith('--method'))).toBe(false)
  expect(endpointPath(request)).toMatch(
    /^repos\/[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*\/issues$/,
  )
}

describe('buildIssuesRequest', () => {
  it('builds a read of the issues endpoint with the default page size', () => {
    const request = buildIssuesRequest(BASE)
    expect(request).toEqual({
      args: ['api', 'repos/kanitmann01/nexuus-bot/issues?state=all&per_page=100'],
      headers: false,
      conditional: false,
    })
    expectReadOnly(request)
  })

  it('adds the page, the since timestamp, the response headers and the conditional header', () => {
    const request = buildIssuesRequest({
      ...BASE,
      page: 2,
      since: '2026-12-10T23:24:41Z',
      etag: 'abc123',
      headers: true,
    })
    expect(request).toEqual({
      args: [
        'api',
        '--include',
        '-H',
        'If-None-Match: abc123',
        'repos/kanitmann01/nexuus-bot/issues?state=all&per_page=100&page=2&since=2026-12-10T23:24:41Z',
      ],
      headers: true,
      conditional: true,
    })
    expectReadOnly(request)
  })

  it('passes a weak quoted ETag through as If-None-Match', () => {
    // Real GitHub ETags look like W/"...". The process helper takes any
    // character for a real executable, and refuses it only for a .cmd tool,
    // which the caller handles by retrying without the header.
    const request = buildIssuesRequest({ ...BASE, etag: 'W/"abc123"', headers: true })
    expect(request.args).toContain('-H')
    expect(request.args).toContain('If-None-Match: W/"abc123"')
    expect(request.conditional).toBe(true)
    expectReadOnly(request)
  })

  it('can leave out the conditional header on request', () => {
    const request = buildIssuesRequest({
      ...BASE,
      etag: 'abc123',
      headers: true,
      conditional: false,
    })
    expect(request.args).not.toContain('-H')
    expect(request.conditional).toBe(false)
    expectReadOnly(request)
  })

  it.each([
    '--method=POST',
    '-X',
    'DELETE',
    'a b',
    'a/b',
    '..',
    '.',
    '-f',
    '--input',
    'x%00',
    'x"y',
    'a\nb',
    'repos/other',
    '',
  ])('never lets the value %j escape the issues path', (hostile) => {
    for (const field of ['owner', 'name'] as const) {
      let request: GhRequest
      try {
        request = buildIssuesRequest({ ...BASE, [field]: hostile })
      } catch (error) {
        expect(error).toBeInstanceOf(AtlasError)
        expect((error as AtlasError).code).toBe(ATLAS_CODES.configInvalid)
        continue
      }
      expectReadOnly(request)
    }
  })

  it.each(['2026-12-10T23:24:41Z', '2026-12-10T23:24:41.123Z'])(
    'accepts the since timestamp %j',
    (since) => {
      const request = buildIssuesRequest({ ...BASE, since })
      expect(endpoint(request)).toContain(`since=${since}`)
      expectReadOnly(request)
    },
  )

  it.each([
    '2026-12-10T23:24:41+01:00',
    '2026-13-01T00:00:00Z',
    '2026-12-10T23:24:41Z&method=POST',
    '--method',
    '; rm -rf',
    '',
  ])('rejects the since timestamp %j', (since) => {
    expect(() => buildIssuesRequest({ ...BASE, since })).toThrow(AtlasError)
  })

  it.each([0, -1, 1.5])('rejects the page %j', (page) => {
    expect(() => buildIssuesRequest({ ...BASE, page })).toThrow(AtlasError)
  })
})

describe('createGhClient', () => {
  it('reports a missing gh with the full anatomy', async () => {
    const client = createGhClient({ env: { ...process.env, PATH: '' } })
    await expect(client.request(buildIssuesRequest(BASE))).rejects.toMatchObject({
      name: 'AtlasError',
      code: ATLAS_CODES.ghMissing,
      message: expect.stringContaining('gh'),
      why: expect.stringContaining('PATH'),
      fix: expect.stringContaining('gh'),
    })
  })
})

describe('githubIssuesPageSchema', () => {
  it('accepts the recorded page', () => {
    const page = githubIssuesPageSchema.parse(fixture('issues-page1.json'))
    expect(page).toHaveLength(6)
  })

  it.each([
    ['an object', {}],
    ['a record without a number', [{ title: 'x', state: 'open' }]],
    [
      'a record with an unknown state',
      [{ ...githubIssuesPageSchema.parse(fixture('issues-page1.json'))[0], state: 'draft' }],
    ],
    [
      'a record with a bad date',
      [
        {
          ...githubIssuesPageSchema.parse(fixture('issues-page1.json'))[0],
          updated_at: 'yesterday',
        },
      ],
    ],
  ])('rejects %s', (_name, value) => {
    expect(githubIssuesPageSchema.safeParse(value).success).toBe(false)
  })
})

describe('mapGithubIssue', () => {
  const page = githubIssuesPageSchema.parse(fixture('issues-page1.json'))
  const records = page.map((raw) => mapGithubIssue(raw, FETCHED_AT))
  const byNumber = (number: number) => {
    const found = records.find((record) => record.number === number)
    if (found === undefined) throw new Error(`no record ${number}`)
    return found
  }

  it('maps the recorded page in order', () => {
    expect(records.map((record) => record.number)).toEqual([254, 253, 252, 243, 236, 219])
    expect(records.every((record) => record.fetchedAt === FETCHED_AT)).toBe(true)
  })

  it('maps an open issue', () => {
    expect(byNumber(254)).toMatchObject({
      number: 254,
      kind: 'issue',
      state: 'open',
      labels: ['needs-triage'],
      url: 'https://github.com/kanitmann01/nexuus-bot/issues/254',
      createdAt: '2026-12-10T23:21:41Z',
      updatedAt: '2026-12-10T23:21:41Z',
      itemIds: [],
    })
    expect(byNumber(254).stateReason).toBeUndefined()
    expect(byNumber(254).mergedAt).toBeUndefined()
    expect(byNumber(254).closedAt).toBeUndefined()
  })

  it('maps an issue closed as completed', () => {
    expect(byNumber(236)).toMatchObject({
      kind: 'issue',
      state: 'closed',
      stateReason: 'completed',
      closedAt: '2026-12-10T18:38:07Z',
    })
  })

  it('maps a reopened issue instead of failing its whole page', () => {
    const raw = githubIssuesPageSchema.parse([fixture('issue-reopened.json')])
    const record = mapGithubIssue(raw[0] as (typeof raw)[number], FETCHED_AT)
    expect(record).toMatchObject({
      number: 236,
      kind: 'issue',
      state: 'open',
      stateReason: 'reopened',
    })
  })

  it('maps an issue closed as not planned', () => {
    const raw = githubIssuesPageSchema.parse([fixture('issue-not-planned.json')])
    expect(mapGithubIssue(raw[0] as (typeof raw)[number], FETCHED_AT)).toMatchObject({
      number: 133,
      kind: 'issue',
      state: 'closed',
      stateReason: 'not_planned',
      labels: ['needs-triage'],
    })
  })

  it('maps a merged pull request', () => {
    expect(byNumber(252)).toMatchObject({
      number: 252,
      kind: 'pr',
      state: 'merged',
      mergedAt: '2026-12-10T23:24:40Z',
      closedAt: '2026-12-10T23:24:41Z',
    })
    expect(byNumber(252).stateReason).toBeUndefined()
  })

  it('maps a closed pull request that was not merged', () => {
    expect(byNumber(243)).toMatchObject({ kind: 'pr', state: 'closed' })
    expect(byNumber(243).mergedAt).toBeUndefined()
  })

  it('maps an open pull request', () => {
    const raw = githubIssuesPageSchema.parse([fixture('pull-request-open.json')])
    expect(mapGithubIssue(raw[0] as (typeof raw)[number], FETCHED_AT)).toMatchObject({
      number: 243,
      kind: 'pr',
      state: 'open',
    })
  })

  it('keeps a hostile body as plain text and still reads its marker', () => {
    const raw = githubIssuesPageSchema.parse([fixture('issue-hostile-body.json')])
    const record = mapGithubIssue(raw[0] as (typeof raw)[number], FETCHED_AT)
    expect(record.body).toContain('<script>alert("x")</script>')
    expect(record.body).toContain('<img src=x onerror=alert(1)>')
    expect(record.body).toContain('[go](javascript:alert(1))')
    expect(record.itemIds).toEqual(['F-012'])
  })

  it('treats a missing body as empty', () => {
    const raw = githubIssuesPageSchema.parse([{ ...(page[0] as object), body: null }])
    expect(mapGithubIssue(raw[0] as (typeof raw)[number], FETCHED_AT).body).toBe('')
  })
})
