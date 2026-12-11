import { describe, expect, it } from 'vitest'
import { abbreviateCount } from './counts.ts'

describe('the rail count abbreviation', () => {
  it('keeps small numbers exact', () => {
    expect(abbreviateCount(0)).toBe('0')
    expect(abbreviateCount(9)).toBe('9')
    expect(abbreviateCount(999)).toBe('999')
  })

  it('shortens thousands and millions for the narrow rail', () => {
    expect(abbreviateCount(1000)).toBe('1k')
    expect(abbreviateCount(1234)).toBe('1.2k')
    expect(abbreviateCount(28_123)).toBe('28k')
    expect(abbreviateCount(1_200_000)).toBe('1.2M')
  })
})
