// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DENSITIES } from '../shell/density.ts'
import { TextInput } from './TextInput.tsx'

afterEach(cleanup)

function minTarget(className: string): { height: number; width: number } {
  const read = (prefix: 'min-h-' | 'min-w-'): number => {
    const match = new RegExp(`(?:^|\\s)${prefix}(\\d+)(?:\\s|$)`).exec(className)
    return match?.[1] === undefined ? 0 : Number(match[1]) * 4
  }
  return { height: read('min-h-'), width: read('min-w-') }
}

describe('TextInput', () => {
  it('default: is a labelled text field that reports every keystroke', () => {
    const onChange = vi.fn()
    render(<TextInput label="Search nodes" value="" onChange={onChange} />)
    const input = screen.getByRole('textbox', { name: 'Search nodes' })
    fireEvent.change(input, { target: { value: 'port' } })
    expect(onChange).toHaveBeenCalledWith('port')
  })

  it('density: keeps a 24 by 24 target on the field frame at every tier', () => {
    for (const tier of DENSITIES) {
      const { container, unmount } = render(
        <div data-density={tier}>
          <TextInput label="Search nodes" value="" onChange={() => {}} />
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

  it('hover: the stylesheet hover border (jsdom does not paint :hover)', () => {
    const { container } = render(<TextInput label="Search nodes" value="" onChange={() => {}} />)
    expect(container.querySelector('label')?.className).toContain('hover:border-muted')
  })

  it('focus-visible: focus reaches the input; the frame border is its ring replacement', () => {
    const { container } = render(<TextInput label="Search nodes" value="" onChange={() => {}} />)
    const input = screen.getByRole('textbox', { name: 'Search nodes' })
    input.focus()
    expect(document.activeElement).toBe(input)
    expect(input.className).toContain('outline-none')
    expect(container.querySelector('label')?.className).toContain('focus-within:border-muted')
  })

  it('disabled: is unavailable, so the native attribute blocks edits', () => {
    render(<TextInput label="Search nodes" value="port" onChange={() => {}} disabled />)
    const input = screen.getByRole('textbox', { name: 'Search nodes' })
    expect(input).toBeDisabled()
    expect(input).toHaveAttribute('disabled')
  })

  it('invalid: marks the field invalid, draws the bad rule and links the error text', () => {
    const { container } = render(
      <TextInput
        label="Search nodes"
        value="?"
        onChange={() => {}}
        invalid
        error="Ports must be numbers"
      />,
    )
    const input = screen.getByRole('textbox', { name: 'Search nodes' })
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(container.querySelector('label')?.className).toContain('border-bad')
    expect(input).toHaveAttribute('aria-describedby', screen.getByText('Ports must be numbers').id)
  })

  it('default: draws the optional leading icon, hidden from assistive tech', () => {
    const { container } = render(
      <TextInput label="Search nodes" value="" onChange={() => {}} icon="search" />,
    )
    const svg = container.querySelector('label svg')
    expect(svg).not.toBeNull()
    expect(svg).toHaveAttribute('aria-hidden', 'true')
  })
})
