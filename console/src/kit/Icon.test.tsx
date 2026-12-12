// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Icon, type IconName } from './Icon.tsx'

afterEach(cleanup)

const NAMES: IconName[] = [
  'overview',
  'items',
  'board',
  'map',
  'flows',
  'checklist',
  'tickets',
  'review',
  'runs',
  'alert',
  'search',
  'close',
  'chevron',
  'arrowLeft',
  'arrowRight',
  'check',
]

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
