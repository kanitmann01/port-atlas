// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NoResultsEmptyState } from './NoResultsEmptyState.tsx'

afterEach(cleanup)

describe('NoResultsEmptyState', () => {
  it('default: says what was filtered and offers one clear action', () => {
    const onClear = vi.fn()
    render(
      <NoResultsEmptyState
        title="No nodes match these filters"
        description="Nothing matches Repository: agent-desk. Clear them to see every node again."
        onClear={onClear}
      />,
    )
    expect(screen.getByRole('heading', { name: 'No nodes match these filters' })).toBeVisible()
    expect(screen.getByText(/Nothing matches/)).toBeVisible()
    const buttons = screen.getAllByRole('button')
    expect(buttons).toHaveLength(1)
    fireEvent.click(buttons[0] as HTMLElement)
    expect(onClear).toHaveBeenCalledTimes(1)
  })

  it('default: the one action is Clear filters unless the caller names it', () => {
    render(
      <NoResultsEmptyState title="No matches" description="Nothing here." onClear={() => {}} />,
    )
    expect(screen.getByRole('button', { name: 'Clear filters' })).toBeVisible()
  })

  it('default: a caller can name the action after what it clears', () => {
    render(
      <NoResultsEmptyState
        title="No tickets"
        description="Nothing here."
        clearLabel="Clear the search"
        onClear={() => {}}
      />,
    )
    expect(screen.getByRole('button', { name: 'Clear the search' })).toBeVisible()
  })
})
