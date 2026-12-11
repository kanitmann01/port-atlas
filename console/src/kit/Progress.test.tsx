// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Progress } from './Progress.tsx'

afterEach(cleanup)

describe('Progress', () => {
  it('default: reports a real fraction with the job label as its name', () => {
    render(<Progress done={12} total={48} label="Build graph" />)
    const bar = screen.getByRole('progressbar', { name: 'Build graph' })
    expect(bar).toHaveAttribute('aria-valuemin', '0')
    expect(bar).toHaveAttribute('aria-valuemax', '100')
    expect(bar).toHaveAttribute('aria-valuenow', '25')
  })

  it('pending: caps a running job at 95 percent even when every slice is done', () => {
    render(<Progress done={48} total={48} label="Build graph" />)
    expect(screen.getByRole('progressbar', { name: 'Build graph' })).toHaveAttribute(
      'aria-valuenow',
      '95',
    )
  })

  it('complete: reaches 100 only in a terminal state', () => {
    render(<Progress done={48} total={48} complete label="Build graph" />)
    expect(screen.getByRole('progressbar', { name: 'Build graph' })).toHaveAttribute(
      'aria-valuenow',
      '100',
    )
  })

  it('default: an unknown total is 0, never a guess', () => {
    render(<Progress done={3} total={0} label="Build graph" />)
    expect(screen.getByRole('progressbar', { name: 'Build graph' })).toHaveAttribute(
      'aria-valuenow',
      '0',
    )
  })
})
