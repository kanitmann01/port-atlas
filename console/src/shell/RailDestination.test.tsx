// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DestinationMeta } from './destinations.tsx'
import { RailDestination } from './RailDestination.tsx'

afterEach(cleanup)

const OVERVIEW: DestinationMeta = {
  id: 'overview',
  label: 'Overview',
  chord: 'o',
  context: 'How far along the port is',
}

describe('RailDestination', () => {
  it('default: is a navigation button named by its label and its exact count', () => {
    const onNavigate = vi.fn()
    render(
      <RailDestination destination={OVERVIEW} count={12} current={false} onNavigate={onNavigate} />,
    )
    const button = screen.getByRole('button', { name: 'Overview, 12' })
    fireEvent.click(button)
    expect(onNavigate).toHaveBeenCalledWith('overview')
  })

  it('current: marks the showing destination as the current page', () => {
    render(<RailDestination destination={OVERVIEW} count={null} current onNavigate={() => {}} />)
    expect(screen.getByRole('button', { name: 'Overview' })).toHaveAttribute(
      'aria-current',
      'page',
    )
  })

  it('narrow: reveals the label on hover and on focus, never unprompted', () => {
    render(<RailDestination destination={OVERVIEW} count={null} current={false} onNavigate={() => {}} />)
    const button = screen.getByRole('button', { name: 'Overview' })
    const label = screen.getByText('Overview')
    expect(button.className).toContain('group')
    expect(label.className).toContain('max-[1000px]:group-hover:block')
    expect(label.className).toContain('max-[1000px]:group-focus-visible:block')
    expect(label.className).toContain('max-[1000px]:hidden')
  })
})
