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

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
  const linear = channels.map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  )
  return (
    0.2126 * (linear[0] as number) + 0.7152 * (linear[1] as number) + 0.0722 * (linear[2] as number)
  )
}

function contrast(foreground: string, background: string): number {
  const first = luminance(foreground)
  const second = luminance(background)
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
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

  // The palette is Port Atlas own neutral dark slate with a calm steel-blue
  // accent (decision D27). These literals are the recorded values: a value
  // edit must update this test, the stylesheet and the fixture together.
  it('pins the slate palette and steel-blue accent values', () => {
    expect(fixture.root).toMatchObject({
      '--canvas': '#0b0e13',
      '--surface': '#10141b',
      '--surface-2': '#151a22',
      '--surface-3': '#1c232e',
      '--rule': '#2a3340',
      '--rule-strong': '#3d4a5c',
      '--text': '#f2f5f8',
      '--text-2': '#c3ccd6',
      '--muted': '#9aa7b5',
      '--accent': '#7fa8c9',
      '--accent-text': '#7fa8c9',
      '--accent-tint': 'rgb(127 168 201 / 0.1)',
      '--on-accent': '#0b0e13',
      '--focus': '#f2b950',
      '--live': '#62b879',
      '--bad': '#f0716e',
      '--scrim': 'rgb(4 6 10 / 0.72)',
    })
  })

  it('decouples the running colour and the focus colour from the accent', () => {
    expect(fixture.root['--live']).not.toBe(fixture.root['--accent'])
    expect(fixture.root['--focus']).not.toBe(fixture.root['--accent'])
    expect(fixture.root['--focus']).not.toBe(fixture.root['--live'])
    expect(fixture.root['--bad']).not.toBe(fixture.root['--accent'])
  })

  it('meets 4.5 to 1 for every text colour on every surface and 3 to 1 for focus', () => {
    const surfaces = ['--canvas', '--surface', '--surface-2', '--surface-3']
    for (const foreground of ['--text', '--text-2', '--muted', '--accent-text', '--bad']) {
      for (const surface of surfaces) {
        const ratio = contrast(fixture.root[foreground] as string, fixture.root[surface] as string)
        expect(ratio, `${foreground} on ${surface}`).toBeGreaterThanOrEqual(4.5)
      }
    }
    for (const surface of surfaces) {
      const ratio = contrast(fixture.root['--focus'] as string, fixture.root[surface] as string)
      expect(ratio, `--focus on ${surface}`).toBeGreaterThanOrEqual(3)
    }
    const onAccent = contrast(
      fixture.root['--on-accent'] as string,
      fixture.root['--accent'] as string,
    )
    expect(onAccent, '--on-accent on --accent').toBeGreaterThanOrEqual(4.5)
  })

  it('records the measured ratios against the lightest surface', () => {
    const onSurface3 = (foreground: string) =>
      contrast(fixture.root[foreground] as string, fixture.root['--surface-3'] as string)
    expect(onSurface3('--text')).toBeCloseTo(14.4, 1)
    expect(onSurface3('--text-2')).toBeCloseTo(9.7, 1)
    expect(onSurface3('--muted')).toBeCloseTo(6.4, 1)
    expect(onSurface3('--accent-text')).toBeCloseTo(6.3, 1)
    expect(onSurface3('--bad')).toBeCloseTo(5.5, 1)
    expect(onSurface3('--focus')).toBeCloseTo(8.9, 1)
    expect(onSurface3('--live')).toBeCloseTo(6.5, 1)
    expect(
      contrast(fixture.root['--focus'] as string, fixture.root['--canvas'] as string),
    ).toBeCloseTo(10.9, 1)
  })

  it('keeps the three density tiers at 32, 40 and 48 pixel rows', () => {
    expect(block(':root').get('--row-h')).toBe('40px')
    expect(block('[data-density="compact"]').get('--row-h')).toBe('32px')
    expect(block('[data-density="comfortable"]').get('--row-h')).toBe('48px')
  })
})
