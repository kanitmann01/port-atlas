import { describe, expect, it } from 'vitest'
import { parseUrlState, patchUrlParams, urlSearchString } from './url-state.ts'

describe('the URL view state (ticket 21)', () => {
  it('restores the destination, filters, paging and focus from a link', () => {
    const parsed = parseUrlState('?view=tickets&tab=open&q=desk&focus=254')
    expect(parsed.destination).toBe('tickets')
    expect(parsed.params).toEqual({ tab: 'open', q: 'desk', focus: '254' })
    expect(parsed.notices).toEqual([])
  })

  it('round-trips through the serializer in fixed key order', () => {
    const search = urlSearchString('runs', { focus: 'job-1', offset: '25', state: 'failed' })
    expect(search).toBe('?view=runs&state=failed&offset=25&focus=job-1')
    expect(parseUrlState(search).params).toEqual({ state: 'failed', offset: '25', focus: 'job-1' })
  })

  it('falls back to Overview with a note for an unknown view, not an error page', () => {
    const parsed = parseUrlState('?view=nope')
    expect(parsed.destination).toBe('overview')
    expect(parsed.notices.join(' ')).toMatch(/view .nope..*not valid/)
  })

  it('drops only the invalid values and keeps the rest of the view', () => {
    const parsed = parseUrlState('?view=map&tier=tier9&q=inbox&whole=yes&tab=sideways')
    expect(parsed.destination).toBe('map')
    expect(parsed.params).toEqual({ q: 'inbox' })
    expect(parsed.notices).toHaveLength(3)
  })

  it('rejects a paging offset that is not a bounded whole number', () => {
    expect(parseUrlState('?view=runs&offset=-5').params).toEqual({})
    expect(parseUrlState('?view=runs&offset=999999999').params).toEqual({})
    expect(parseUrlState('?view=runs&offset=50').params).toEqual({ offset: '50' })
  })

  it('accepts the map tier facets and roots, and drops unknown keys silently', () => {
    const parsed = parseUrlState('?view=map&tier=tier2:function&root=all-files&bogus=1')
    expect(parsed.params).toEqual({ tier: 'tier2:function', root: 'all-files' })
    expect(parsed.notices).toEqual([])
  })

  it('patches params with removal on null or empty', () => {
    const start = { q: 'desk', focus: 'F-001', tab: 'open' } as const
    expect(patchUrlParams(start, { q: null, focus: '' })).toEqual({ tab: 'open' })
    expect(patchUrlParams(start, { state: 'failed' })).toEqual({ ...start, state: 'failed' })
  })
})
