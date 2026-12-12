// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Chip } from './Chip.tsx'

afterEach(cleanup)

describe('Chip', () => {
  it('default: shows a short fact as text, not as a control', () => {
    render(<Chip>Symbol</Chip>)
    expect(screen.getByText('Symbol')).toBeVisible()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('default: uses the strong rule for a fact that stands out', () => {
    render(<Chip>File</Chip>)
    expect(screen.getByText('File')).toHaveClass('border-rule-strong', 'text-text-2')
  })

  it('muted: uses the quiet rule for a secondary fact', () => {
    render(<Chip muted>contains</Chip>)
    expect(screen.getByText('contains')).toHaveClass('border-rule', 'text-muted')
  })

  it('default: carries no remove action unless the caller gives one', () => {
    render(<Chip>Symbol</Chip>)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('interactive: a removable chip shows a named remove button that fires onRemove', () => {
    const onRemove = vi.fn()
    render(
      <Chip onRemove={onRemove} removeLabel="Remove filter Kind: Symbol">
        Kind: Symbol
      </Chip>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter Kind: Symbol' }))
    expect(onRemove).toHaveBeenCalledTimes(1)
  })

  it('interactive: the remove target is 24 by 24, the floor at every density tier', () => {
    render(
      <Chip onRemove={() => {}} removeLabel="Remove filter Kind: Symbol">
        Kind: Symbol
      </Chip>,
    )
    expect(screen.getByRole('button', { name: 'Remove filter Kind: Symbol' })).toHaveClass(
      'h-6',
      'w-6',
    )
  })

  it('interactive hover: the remove button carries the stylesheet hover classes', () => {
    render(
      <Chip onRemove={() => {}} removeLabel="Remove filter Kind: Symbol">
        Kind: Symbol
      </Chip>,
    )
    expect(screen.getByRole('button', { name: 'Remove filter Kind: Symbol' })).toHaveClass(
      'hover:bg-surface-3',
      'hover:text-text',
    )
  })

  it('interactive focus-visible: the remove button takes focus and keeps the global ring', () => {
    render(
      <Chip onRemove={() => {}} removeLabel="Remove filter Kind: Symbol">
        Kind: Symbol
      </Chip>,
    )
    const remove = screen.getByRole('button', { name: 'Remove filter Kind: Symbol' })
    remove.focus()
    expect(document.activeElement).toBe(remove)
    expect(remove.className).not.toContain('outline-none')
  })
})
