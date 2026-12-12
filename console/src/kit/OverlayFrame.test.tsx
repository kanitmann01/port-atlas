// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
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

  it('focus: opening moves focus to the first control inside the dialog', () => {
    render(
      <OverlayFrame open label="Keyboard">
        <button type="button">First</button>
        <button type="button">Last</button>
      </OverlayFrame>,
    )
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First' }))
  })

  it('focus: Tab wraps from the last control to the first, Shift+Tab back to the last', () => {
    render(
      <OverlayFrame open label="Keyboard">
        <button type="button">First</button>
        <button type="button">Last</button>
      </OverlayFrame>,
    )
    const first = screen.getByRole('button', { name: 'First' })
    const last = screen.getByRole('button', { name: 'Last' })
    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
  })

  it('focus: a dialog with nothing focusable keeps focus on the panel itself', () => {
    render(
      <OverlayFrame open label="Keyboard">
        <p>body</p>
      </OverlayFrame>,
    )
    const dialog = screen.getByRole('dialog', { name: 'Keyboard' })
    expect(document.activeElement).toBe(dialog)
    fireEvent.keyDown(dialog, { key: 'Tab' })
    expect(document.activeElement).toBe(dialog)
  })

  it('focus: Shift+Tab from the panel itself wraps to the last control', () => {
    render(
      <OverlayFrame open label="Keyboard">
        <button type="button">First</button>
        <button type="button">Last</button>
      </OverlayFrame>,
    )
    const dialog = screen.getByRole('dialog', { name: 'Keyboard' })
    dialog.focus()
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Last' }))
  })

  it('focus: any key but Tab is left to the shell', () => {
    render(
      <OverlayFrame open label="Keyboard">
        <button type="button">First</button>
      </OverlayFrame>,
    )
    const first = screen.getByRole('button', { name: 'First' })
    fireEvent.keyDown(first, { key: 'Escape' })
    expect(document.activeElement).toBe(first)
  })

  it('focus: closing restores focus to the control that opened it', () => {
    render(<Harness />)
    const trigger = screen.getByRole('button', { name: 'Open the keys' })
    trigger.focus()
    fireEvent.click(trigger)
    const close = screen.getByRole('button', { name: 'Close the keys' })
    expect(document.activeElement).toBe(close)
    fireEvent.click(close)
    expect(document.activeElement).toBe(trigger)
  })
})

/** Opens and closes the overlay, so the focus round trip can be observed. */
function Harness() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open the keys
      </button>
      <OverlayFrame open={open} label="Keyboard">
        <button type="button" onClick={() => setOpen(false)}>
          Close the keys
        </button>
      </OverlayFrame>
    </>
  )
}
