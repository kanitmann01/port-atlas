// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HelpOverlay } from './HelpOverlay.tsx'

beforeEach(() => {
  // jsdom never lays out; every element counts as rendered here.
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (
    this: HTMLElement,
  ) {
    return [this.getBoundingClientRect()] as unknown as DOMRectList
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
})

describe('HelpOverlay', () => {
  it('focus: Tab from the page body stays inside the dialog', () => {
    render(<HelpOverlay open onClose={vi.fn()} />)
    const dialog = screen.getByRole('dialog', { name: 'Keyboard' })
    ;(document.activeElement as HTMLElement | null)?.blur()
    fireEvent.keyDown(document.body, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close keyboard help' }))
    expect(dialog.contains(document.activeElement)).toBe(true)
  })
})
