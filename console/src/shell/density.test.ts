// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  DENSITIES,
  DENSITY_ROW_HEIGHT,
  DENSITY_STORAGE_KEY,
  loadDensity,
  saveDensity,
} from './density.ts'

const css = readFileSync(resolve('console/src/index.css'), 'utf8')

function rowHeight(selector: string): string | undefined {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const body = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css)?.[1]
  return body === undefined ? undefined : /--row-h:\s*([^;]+);/.exec(body)?.[1]?.trim()
}

describe('density', () => {
  it('names the three tiers in order', () => {
    expect(DENSITIES).toEqual(['compact', 'default', 'comfortable'])
  })

  it('matches the stylesheet row heights, which stay the one source of values', () => {
    expect(rowHeight(':root')).toBe(`${DENSITY_ROW_HEIGHT.default}px`)
    expect(rowHeight('[data-density="compact"]')).toBe(`${DENSITY_ROW_HEIGHT.compact}px`)
    expect(rowHeight('[data-density="comfortable"]')).toBe(`${DENSITY_ROW_HEIGHT.comfortable}px`)
    expect([
      DENSITY_ROW_HEIGHT.compact,
      DENSITY_ROW_HEIGHT.default,
      DENSITY_ROW_HEIGHT.comfortable,
    ]).toEqual([32, 40, 48])
  })

  describe('per-view persistence', () => {
    beforeEach(() => localStorage.clear())

    it('remembers a tier per view and defaults to the middle tier', () => {
      expect(loadDensity('map')).toBe('default')
      saveDensity('map', 'compact')
      saveDensity('items', 'comfortable')
      expect(loadDensity('map')).toBe('compact')
      expect(loadDensity('items')).toBe('comfortable')
      expect(loadDensity('board')).toBe('default')
    })

    it('ignores a stored value that is not a tier', () => {
      localStorage.setItem(DENSITY_STORAGE_KEY, 'not json')
      expect(loadDensity('map')).toBe('default')
      localStorage.setItem(DENSITY_STORAGE_KEY, JSON.stringify({ map: 'huge' }))
      expect(loadDensity('map')).toBe('default')
    })
  })
})
