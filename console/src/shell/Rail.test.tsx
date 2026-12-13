// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Rail } from './Rail.tsx'

afterEach(cleanup)

describe('Rail', () => {
  it('names the settings pair when the shell passes one', () => {
    render(
      <Rail
        current="overview"
        counts={{}}
        onNavigate={() => {}}
        pairLabel="legacy-app to shiny-app"
      />,
    )
    expect(screen.getByText('legacy-app to shiny-app')).toBeInTheDocument()
  })

  it('falls back to generic wording before status loads', () => {
    render(<Rail current="overview" counts={{}} onNavigate={() => {}} />)
    expect(screen.getByText('source to target')).toBeInTheDocument()
  })
})
