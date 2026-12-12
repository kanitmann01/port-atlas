// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DENSITIES } from '../shell/density.ts'
import { Select } from './Select.tsx'

afterEach(cleanup)

const OPTIONS = [
  { value: '', label: 'All repositories' },
  { value: 'agent-desk', label: 'agent-desk (12)' },
  { value: 'nexuus-bot', label: 'nexuus-bot (8)' },
]

function minTarget(className: string): { height: number; width: number } {
  const read = (prefix: 'min-h-' | 'min-w-'): number => {
    const match = new RegExp(`(?:^|\\s)${prefix}(\\d+)(?:\\s|$)`).exec(className)
    return match?.[1] === undefined ? 0 : Number(match[1]) * 4
  }
  return { height: read('min-h-'), width: read('min-w-') }
}

describe('Select', () => {
  it('default: is a labelled native select with its options and its value', () => {
    const onChange = vi.fn()
    render(<Select label="Repository" value="agent-desk" options={OPTIONS} onChange={onChange} />)
    const select = screen.getByRole('combobox', { name: 'Repository' })
    expect(select).toHaveValue('agent-desk')
    expect(screen.getAllByRole('option')).toHaveLength(OPTIONS.length)
    fireEvent.change(select, { target: { value: 'nexuus-bot' } })
    expect(onChange).toHaveBeenCalledWith('nexuus-bot')
  })

  it('density: keeps a 24 by 24 target at every tier', () => {
    for (const tier of DENSITIES) {
      const { container, unmount } = render(
        <div data-density={tier}>
          <Select label="Repository" value="" options={OPTIONS} onChange={() => {}} />
        </div>,
      )
      const size = minTarget(container.querySelector('select')?.className ?? '')
      expect(size.height, tier).toBeGreaterThanOrEqual(24)
      expect(size.width, tier).toBeGreaterThanOrEqual(24)
      unmount()
    }
  })

  it('hover: the stylesheet hover border (jsdom does not paint :hover)', () => {
    render(<Select label="Repository" value="" options={OPTIONS} onChange={() => {}} />)
    expect(screen.getByRole('combobox', { name: 'Repository' }).className).toContain(
      'hover:border-muted',
    )
  })

  it('focus-visible: focus reaches the select and keeps the global ring', () => {
    render(<Select label="Repository" value="" options={OPTIONS} onChange={() => {}} />)
    const select = screen.getByRole('combobox', { name: 'Repository' })
    select.focus()
    expect(document.activeElement).toBe(select)
    expect(select.className).not.toContain('outline-none')
  })

  it('disabled: is unavailable, so the native attribute blocks changes', () => {
    render(<Select label="Repository" value="" options={OPTIONS} onChange={() => {}} disabled />)
    const select = screen.getByRole('combobox', { name: 'Repository' })
    expect(select).toBeDisabled()
    expect(select).toHaveAttribute('disabled')
  })

  it('invalid: marks the select invalid, draws the bad rule and links the error text', () => {
    render(
      <Select
        label="Repository"
        value=""
        options={OPTIONS}
        onChange={() => {}}
        invalid
        error="Pick a repository"
      />,
    )
    const select = screen.getByRole('combobox', { name: 'Repository' })
    expect(select).toHaveAttribute('aria-invalid', 'true')
    expect(select.className).toContain('border-bad')
    expect(select).toHaveAttribute('aria-describedby', screen.getByText('Pick a repository').id)
  })
})
