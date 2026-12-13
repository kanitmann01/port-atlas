import { describe, expect, it } from 'vitest'
import { mapQueryString } from './query.ts'

describe('the Port map filter tuple to query', () => {
  it('sends only limit and offset when nothing is filtered', () => {
    expect(mapQueryString({ repo: '', kind: '', tier: '', q: '', limit: 200, offset: 0 })).toBe(
      'limit=200&offset=0',
    )
  })

  it('sends each filter that is set, encoded, in a fixed order', () => {
    expect(
      mapQueryString({
        repo: 'nexuus-bot',
        kind: 'File',
        tier: '',
        q: 'app ts',
        limit: 50,
        offset: 100,
      }),
    ).toBe('repo=nexuus-bot&kind=File&q=app+ts&limit=50&offset=100')
  })

  it('keeps a paging request stable for the second page', () => {
    expect(
      mapQueryString({ repo: 'agent-desk', kind: '', tier: '', q: '', limit: 200, offset: 200 }),
    ).toBe('repo=agent-desk&limit=200&offset=200')
  })

  it('sends the tier filter between kind and search', () => {
    expect(
      mapQueryString({
        repo: '',
        kind: '',
        tier: 'tier2:function',
        q: '',
        limit: 200,
        offset: 0,
      }),
    ).toBe('tier=tier2%3Afunction&limit=200&offset=0')
  })
})
