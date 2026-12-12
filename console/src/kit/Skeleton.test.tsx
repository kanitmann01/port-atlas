// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Skeleton } from './Skeleton.tsx'

afterEach(cleanup)

describe('Skeleton', () => {
  it('default: announces what is loading once, and hides the placeholder shapes', () => {
    render(<Skeleton rows={3} label="Loading the Port map list" />)
    const status = screen.getByRole('status', { name: 'Loading the Port map list' })
    expect(status).toBeVisible()
    expect(screen.getByText('Loading the Port map list')).toHaveClass('sr-only')
  })

  it('default: draws the header block plus one placeholder per row', () => {
    const { container } = render(<Skeleton rows={3} label="Loading" />)
    const blocks = container.querySelectorAll('span.block')
    expect(blocks).toHaveLength(4)
  })

  it('density: every row placeholder takes its height from var(--row-h), the tier value', () => {
    const { container } = render(<Skeleton rows={2} label="Loading" />)
    const rows = [...container.querySelectorAll('span.block')].slice(1)
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.className).toContain('h-[var(--row-h)]')
    }
  })

  it('default: caps the placeholder rows at the fourteen stable keys', () => {
    const { container } = render(<Skeleton rows={99} label="Loading" />)
    expect(container.querySelectorAll('span.block')).toHaveLength(15)
  })
})
