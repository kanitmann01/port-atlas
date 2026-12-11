// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { PARITIES } from '../../../src/shared/contracts.ts'
import { ParityBadge } from './ParityBadge.tsx'

afterEach(cleanup)

const LABELS = { none: 'None', partial: 'Partial', full: 'Full', replaced: 'Replaced' } as const

describe('ParityBadge', () => {
  it('default: every parity reads as its word', () => {
    for (const parity of PARITIES) {
      render(<ParityBadge parity={parity} />)
      expect(screen.getByText(LABELS[parity]), parity).toBeVisible()
      cleanup()
    }
  })

  it('default: every parity draws a distinct shape, never colour alone', () => {
    const shapes = PARITIES.map((parity) => {
      const { container, unmount } = render(<ParityBadge parity={parity} />)
      const svg = container.querySelector('svg')
      expect(svg, parity).toHaveAttribute('aria-hidden', 'true')
      const markup = svg?.innerHTML ?? ''
      unmount()
      return markup
    })
    expect(new Set(shapes).size).toBe(PARITIES.length)
  })

  it('default: names its parity in a data attribute for styling and tests', () => {
    const { container } = render(<ParityBadge parity="partial" />)
    expect(container.firstElementChild).toHaveAttribute('data-parity', 'partial')
  })
})
