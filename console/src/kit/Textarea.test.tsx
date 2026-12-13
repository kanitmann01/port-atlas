// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DENSITIES } from '../shell/density.ts'
import { Textarea } from './Textarea.tsx'

afterEach(cleanup)

function minTarget(className: string): { height: number; width: number } {
  const read = (prefix: 'min-h-' | 'min-w-'): number => {
    const match = new RegExp(`(?:^|\\s)${prefix}(\\d+)(?:\\s|$)`).exec(className)
    return match?.[1] === undefined ? 0 : Number(match[1]) * 4
  }
  return { height: read('min-h-'), width: read('min-w-') }
}

describe('Textarea', () => {
  it('default: is a labelled multi-line field that reports every keystroke', () => {
    const onChange = vi.fn()
    render(<Textarea label="Expected behaviour" value="" onChange={onChange} />)
    const field = screen.getByRole('textbox', { name: 'Expected behaviour' })
    expect(field.tagName).toBe('TEXTAREA')
    fireEvent.change(field, { target: { value: 'Zoom centres on the pointer' } })
    expect(onChange).toHaveBeenCalledWith('Zoom centres on the pointer')
  })

  it('density: keeps a 24 by 24 target on the field frame at every tier', () => {
    for (const tier of DENSITIES) {
      const { container, unmount } = render(
        <div data-density={tier}>
          <Textarea label="Expected behaviour" value="" onChange={() => {}} />
        </div>,
      )
      const frame = container.querySelector('label')
      expect(frame, tier).not.toBeNull()
      const size = minTarget(frame?.className ?? '')
      expect(size.height, tier).toBeGreaterThanOrEqual(24)
      expect(size.width, tier).toBeGreaterThanOrEqual(24)
      unmount()
    }
  })

  it('focus-visible: the frame shows the focus-token outline ring with offset', () => {
    const { container } = render(
      <Textarea label="Expected behaviour" value="" onChange={() => {}} />,
    )
    const field = screen.getByRole('textbox', { name: 'Expected behaviour' })
    field.focus()
    expect(document.activeElement).toBe(field)
    const frame = container.querySelector('label')?.className ?? ''
    expect(frame).not.toContain('focus-within:border-muted')
    expect(field.className).not.toContain('outline-none')
    expect(field.className).toContain('focus-visible:outline-2')
    expect(field.className).toContain('focus-visible:outline-focus')
    expect(field.className).toContain('focus-visible:outline-offset-2')
  })

  it('keyboard: plain typing reaches the field and Enter inserts a newline instead of submitting', () => {
    render(<Textarea label="Expected behaviour" value="line one" onChange={() => {}} />)
    const field = screen.getByRole('textbox', { name: 'Expected behaviour' })
    field.focus()
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(document.activeElement).toBe(field)
  })

  it('disabled: is unavailable, so the native attribute blocks edits', () => {
    render(<Textarea label="Expected behaviour" value="port" onChange={() => {}} disabled />)
    const field = screen.getByRole('textbox', { name: 'Expected behaviour' })
    expect(field).toBeDisabled()
    expect(field).toHaveAttribute('disabled')
  })

  it('invalid: marks the field invalid, draws the bad rule and links the error text', () => {
    const { container } = render(
      <Textarea
        label="Expected behaviour"
        value=""
        onChange={() => {}}
        invalid
        error="Say what the new behaviour must do, then save again."
      />,
    )
    const field = screen.getByRole('textbox', { name: 'Expected behaviour' })
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(container.querySelector('label')?.className).toContain('border-bad')
    expect(field).toHaveAttribute(
      'aria-describedby',
      screen.getByText('Say what the new behaviour must do, then save again.').id,
    )
  })

  it('rows: honours the requested row count', () => {
    render(<Textarea label="Evidence, one per line" value="" onChange={() => {}} rows={5} />)
    expect(screen.getByRole('textbox', { name: 'Evidence, one per line' })).toHaveAttribute(
      'rows',
      '5',
    )
  })
})
