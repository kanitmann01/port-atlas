// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Icon, type IconName } from './Icon.tsx'

afterEach(cleanup)

/**
 * Every name in the IconName union, keyed so a name added to the union without
 * a test entry fails typecheck. The arrowRight glyph is deleted in this ticket.
 * New glyphs and their consuming tickets: tier0, tier1, tier2, tier3 to issue
 * 101 (also issues 96 and 100); shield, lock and badge to issue 96, badge also
 * to issue 98 assign; pass, fail, waive and convert to issue 96; clock and
 * refresh to issue 98; treeToggle and filter to issue 101, filter also to
 * issue 98; diamond and unassessed to issue 5 (canvas conformance shapes).
 * inapplicable and unavailable to issue 197 (the six D35 tier outcomes).
 * The caret predates this set and is not the treeToggle glyph. The
 * features glyph is the destination icon for ticket 155.
 */
const NAMES_BY_NAME: Record<IconName, true> = {
  overview: true,
  items: true,
  board: true,
  map: true,
  features: true,
  flows: true,
  checklist: true,
  tickets: true,
  review: true,
  runs: true,
  alert: true,
  search: true,
  close: true,
  chevron: true,
  caret: true,
  arrowLeft: true,
  check: true,
  tier0: true,
  tier1: true,
  tier2: true,
  tier3: true,
  shield: true,
  lock: true,
  badge: true,
  pass: true,
  fail: true,
  waive: true,
  convert: true,
  clock: true,
  refresh: true,
  treeToggle: true,
  filter: true,
  diamond: true,
  unassessed: true,
  inapplicable: true,
  unavailable: true,
}

const NAMES = Object.keys(NAMES_BY_NAME) as IconName[]

describe('Icon', () => {
  it('default: draws every named icon as a decorative inline SVG', () => {
    for (const name of NAMES) {
      const { container, unmount } = render(<Icon name={name} />)
      const svg = container.querySelector('svg')
      expect(svg, name).not.toBeNull()
      expect(svg, name).toHaveAttribute('aria-hidden', 'true')
      expect(svg, name).toHaveAttribute('focusable', 'false')
      expect(svg?.innerHTML.length, name).toBeGreaterThan(0)
      unmount()
    }
  })

  it('default: each name draws distinct markup, so no two icons collapse into one', () => {
    const shapes = NAMES.map((name) => {
      const { container, unmount } = render(<Icon name={name} />)
      const markup = container.querySelector('svg')?.innerHTML ?? ''
      unmount()
      return markup
    })
    expect(new Set(shapes).size).toBe(NAMES.length)
  })

  it('default: inherits its colour from the text and accepts a size class', () => {
    const { container } = render(<Icon name="alert" className="h-6 w-6" />)
    const svg = container.querySelector('svg')
    expect(svg).toHaveAttribute('stroke', 'currentColor')
    expect(svg).toHaveClass('h-6', 'w-6')
  })
})
