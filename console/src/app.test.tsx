// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { App } from './App'

// Vitest runs without globals, so Testing Library cannot register its own
// cleanup; without this the second render sees the first test's DOM too.
afterEach(cleanup)

describe('the console shell', () => {
  it('renders one h1 with the honest empty state', () => {
    render(<App />)
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
      'Port Atlas console is not built yet.',
    )
  })

  it('keeps the empty state inside the main landmark and names the wait', () => {
    render(<App />)
    expect(screen.getByRole('main')).toHaveTextContent(/review of the HTML prototype/i)
  })
})
