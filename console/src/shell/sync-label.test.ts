import { describe, expect, it } from 'vitest'
import { ageWords, syncAgeLabel } from './use-console-data.ts'

describe('the top-bar sync age (ticket #15)', () => {
  it('reads No sync yet before the first sync and for an unreadable time', () => {
    expect(syncAgeLabel(null)).toBe('No sync yet')
    expect(syncAgeLabel('not a timestamp')).toBe('No sync yet')
  })

  it('reads the age in short words', () => {
    const now = new Date('2026-12-13T12:00:00Z')
    expect(syncAgeLabel('2026-12-13T11:59:30Z', now)).toBe('Synced 30s ago')
    expect(syncAgeLabel('2026-12-13T11:57:00Z', now)).toBe('Synced 3m ago')
    expect(syncAgeLabel('2026-12-13T07:00:00Z', now)).toBe('Synced 5h ago')
    expect(syncAgeLabel('2026-12-11T12:00:00Z', now)).toBe('Synced 2d ago')
    // A time in the future reads as just now, never a negative age.
    expect(syncAgeLabel('2026-12-13T12:05:00Z', now)).toBe('Synced 0s ago')
  })

  it('formats raw ages the same way', () => {
    expect(ageWords(42_000)).toBe('42s')
    expect(ageWords(3 * 60_000)).toBe('3m')
    expect(ageWords(5 * 3_600_000)).toBe('5h')
    expect(ageWords(2 * 86_400_000)).toBe('2d')
  })
})
