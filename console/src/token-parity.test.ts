/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(resolve('console/src/index.css'), 'utf8')
const fixture = JSON.parse(
  readFileSync(resolve('console/src/__fixtures__/tokens.fixture.json'), 'utf8'),
) as {
  root: Record<string, string>
  density: Record<string, Record<string, string>>
}

/** The custom properties declared in the block for `selector`. */
function block(selector: string): Map<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const body = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css)?.[1]
  if (!body) {
    throw new Error(`No ${selector} block in index.css`)
  }
  return new Map(
    [...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((match) => [
      match[1] as string,
      (match[2] as string).trim(),
    ]),
  )
}

describe('console token parity', () => {
  // A token rename or a value edit must fail here until the fixture is
  // updated in the same change: that is what makes it a parity guard.
  it('pins the :root token block to the fixture', () => {
    expect(Object.fromEntries(block(':root'))).toEqual(fixture.root)
  })

  it('pins each density override to the fixture', () => {
    for (const [tier, values] of Object.entries(fixture.density)) {
      expect(Object.fromEntries(block(`[data-density="${tier}"]`)), tier).toEqual(values)
    }
  })

  it('declares each token once', () => {
    const names = [...block(':root').keys()]
    expect(new Set(names).size).toBe(names.length)
  })

  it('keeps the three density tiers at 32, 40 and 48 pixel rows', () => {
    expect(block(':root').get('--row-h')).toBe('40px')
    expect(block('[data-density="compact"]').get('--row-h')).toBe('32px')
    expect(block('[data-density="comfortable"]').get('--row-h')).toBe('48px')
  })
})
