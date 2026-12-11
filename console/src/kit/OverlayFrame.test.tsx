// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { OverlayFrame } from './OverlayFrame.tsx'

afterEach(cleanup)

describe('OverlayFrame', () => {
  it('default: renders nothing while closed', () => {
    const { container } = render(
      <OverlayFrame open={false} label="Go to a destination">
        <p>body</p>
      </OverlayFrame>,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('default: an open overlay is a modal dialog named by its label', () => {
    render(
      <OverlayFrame open label="Go to a destination">
        <p>body</p>
      </OverlayFrame>,
    )
    const dialog = screen.getByRole('dialog', { name: 'Go to a destination' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    expect(screen.getByText('body')).toBeVisible()
  })

  it('default: can take its name from a heading inside it instead', () => {
    render(
      <OverlayFrame open labelledBy="help-heading">
        <h2 id="help-heading">Keyboard</h2>
      </OverlayFrame>,
    )
    expect(screen.getByRole('dialog', { name: 'Keyboard' })).toBeVisible()
  })

  it('default: keeps the shell frame, a scrim over the whole view', () => {
    const { container } = render(
      <OverlayFrame open label="Keyboard">
        <p>body</p>
      </OverlayFrame>,
    )
    expect(container.firstElementChild?.className).toContain('bg-scrim')
  })
})
