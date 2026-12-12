// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../api/client.ts'
import { ErrorPanel } from './ErrorPanel.tsx'

afterEach(cleanup)

function fullError(): ApiError {
  return new ApiError({
    code: 'ATLAS_GRAPH_CORRUPT',
    message: 'The graph database could not be read.',
    status: 500,
    why: 'The file is not a SQLite database.',
    fix: 'Delete the cache folder and rebuild the graph.',
    preserved: 'The previous build is untouched.',
  })
}

function minimalError(): ApiError {
  return new ApiError({
    code: 'CONSOLE_OFFLINE',
    message: 'The console could not reach the server.',
    status: 503,
  })
}

describe('ErrorPanel', () => {
  it('default: carries the whole error anatomy and one retry action', () => {
    const onRetry = vi.fn()
    render(<ErrorPanel error={fullError()} onRetry={onRetry} />)
    expect(screen.getByRole('heading', { name: 'This view did not load' })).toBeVisible()
    expect(screen.getByText('The graph database could not be read.')).toBeVisible()
    expect(screen.getByText(/The file is not a SQLite database/)).toBeVisible()
    expect(screen.getByText(/Delete the cache folder/)).toBeVisible()
    expect(screen.getByText(/The previous build is untouched/)).toBeVisible()
    expect(screen.getByText('ATLAS_GRAPH_CORRUPT')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('default: a caller can name the view that failed', () => {
    render(
      <ErrorPanel error={minimalError()} onRetry={() => {}} title="The details did not load" />,
    )
    expect(screen.getByRole('heading', { name: 'The details did not load' })).toBeVisible()
  })

  it('default: a minimal error shows only what it has, never empty labels', () => {
    render(<ErrorPanel error={minimalError()} onRetry={() => {}} />)
    expect(screen.getByText('CONSOLE_OFFLINE')).toBeVisible()
    expect(screen.queryByText(/Why:/)).toBeNull()
    expect(screen.queryByText(/What to do:/)).toBeNull()
    expect(screen.queryByText(/Preserved:/)).toBeNull()
  })

  it('pending: a retry in flight reports busy and disables the action', () => {
    render(<ErrorPanel error={minimalError()} onRetry={() => {}} retrying />)
    const retry = screen.getByRole('button', { name: 'Retry loading' })
    expect(retry).toHaveAttribute('aria-busy', 'true')
    expect(retry).toBeDisabled()
  })
})
