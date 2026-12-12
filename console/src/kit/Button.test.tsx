// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DENSITIES } from '../shell/density.ts'
import { Button } from './Button.tsx'

afterEach(cleanup)

/** The smallest side a class list promises for a target, in pixels (Tailwind step 4). */
function minTarget(className: string): { height: number; width: number } {
  const read = (prefix: 'min-h-' | 'min-w-'): number => {
    const match = new RegExp(`(?:^|\\s)${prefix}(\\d+)(?:\\s|$)`).exec(className)
    return match?.[1] === undefined ? 0 : Number(match[1]) * 4
  }
  return { height: read('min-h-'), width: read('min-w-') }
}

describe('Button', () => {
  it('default: renders a button with its label and fires its click', () => {
    const onClick = vi.fn()
    render(<Button onClick={onClick}>Build the graph</Button>)
    const button = screen.getByRole('button', { name: 'Build the graph' })
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('default: is the neutral variant', () => {
    render(<Button>Sync GitHub</Button>)
    expect(screen.getByRole('button', { name: 'Sync GitHub' })).toHaveClass(
      'border-rule-strong',
      'bg-surface-2',
    )
  })

  it('density: keeps a 24 by 24 target at every tier', () => {
    for (const tier of DENSITIES) {
      const { container, unmount } = render(
        <div data-density={tier}>
          <Button>Sync GitHub</Button>
        </div>,
      )
      const size = minTarget(container.querySelector('button')?.className ?? '')
      expect(size.height, tier).toBeGreaterThanOrEqual(24)
      expect(size.width, tier).toBeGreaterThanOrEqual(24)
      unmount()
    }
  })

  it('primary: carries the accent fill for the one accent action', () => {
    render(<Button variant="primary">Build the graph</Button>)
    expect(screen.getByRole('button', { name: 'Build the graph' })).toHaveClass('bg-accent')
  })

  it('quiet: carries no border fill for a low-stakes action', () => {
    render(<Button variant="quiet">Open page</Button>)
    expect(screen.getByRole('button', { name: 'Open page' })).toHaveClass('border-transparent')
  })

  it('hover: the stylesheet hover classes (jsdom does not paint :hover)', () => {
    render(<Button>Retry loading</Button>)
    expect(screen.getByRole('button', { name: 'Retry loading' })).toHaveClass(
      'hover:bg-surface-3',
      'hover:border-muted',
    )
  })

  it('focus-visible: keeps the global focus ring; focus() reaches it and no outline-none is set', () => {
    render(<Button>Keys</Button>)
    const button = screen.getByRole('button', { name: 'Keys' })
    button.focus()
    expect(document.activeElement).toBe(button)
    expect(button.className).not.toContain('outline-none')
  })

  it('disabled: is unavailable and swallows the click', () => {
    const onClick = vi.fn()
    render(
      <Button disabled onClick={onClick}>
        Mine features
      </Button>,
    )
    const button = screen.getByRole('button', { name: 'Mine features' })
    expect(button).toBeDisabled()
    // The disabled styles override the primary accent, as the shell's button always did.
    expect(button.className).toContain('disabled:bg-surface-2')
    expect(button.className).toContain('disabled:text-muted')
    fireEvent.click(button)
    expect(onClick).not.toHaveBeenCalled()
  })

  it('pending: keeps its name, reports busy, disables and shows the pending dot', () => {
    const onClick = vi.fn()
    render(
      <Button pending onClick={onClick}>
        Sync GitHub
      </Button>,
    )
    const button = screen.getByRole('button', { name: 'Sync GitHub' })
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(button).toBeDisabled()
    expect(button.querySelector('[data-testid="pending-dot"]')).toHaveAttribute(
      'aria-hidden',
      'true',
    )
    fireEvent.click(button)
    expect(onClick).not.toHaveBeenCalled()
  })

  it('nav: is a full-width rail row that takes its current state from aria-current', () => {
    render(
      <Button variant="nav" aria-current="page">
        Port map
      </Button>,
    )
    const button = screen.getByRole('button', { name: 'Port map' })
    expect(button).toHaveAttribute('aria-current', 'page')
    expect(button.className).toContain('aria-[current=page]:bg-surface-3')
    expect(button.className).toContain('aria-[current=page]:text-text')
    expect(button.className).toContain('w-full')
    const size = minTarget(button.className)
    expect(size.height).toBeGreaterThanOrEqual(24)
    expect(size.width).toBeGreaterThanOrEqual(24)
  })

  it('tab: is a segmented-control tab whose pressed state comes from aria-pressed', () => {
    render(
      <Button variant="tab" aria-pressed>
        Map
      </Button>,
    )
    const tab = screen.getByRole('button', { name: 'Map' })
    expect(tab).toHaveAttribute('aria-pressed', 'true')
    expect(tab.className).toContain('aria-pressed:bg-surface-3')
    expect(tab.className).toContain('aria-pressed:text-text')
    const size = minTarget(tab.className)
    expect(size.height).toBeGreaterThanOrEqual(24)
    expect(size.width).toBeGreaterThanOrEqual(24)
  })

  it('bare: is a chromeless status-line trigger with a 24 by 24 target', () => {
    render(<Button variant="bare">agent-desk: extracting</Button>)
    const button = screen.getByRole('button', { name: 'agent-desk: extracting' })
    expect(button.className).toContain('min-h-6')
    expect(button.className).toContain('text-text-2')
    const size = minTarget(button.className)
    expect(size.height).toBeGreaterThanOrEqual(24)
    expect(size.width).toBeGreaterThanOrEqual(24)
  })

  it('bareMuted: is the same trigger in the muted tone', () => {
    render(<Button variant="bareMuted">Keys</Button>)
    const button = screen.getByRole('button', { name: 'Keys' })
    expect(button).toHaveClass('text-muted')
    expect(button.className).toContain('min-h-6')
  })

  it('link: is an inline text action with the 24px floor', () => {
    render(<Button variant="link">Orion constellation</Button>)
    const button = screen.getByRole('button', { name: 'Orion constellation' })
    expect(button).toHaveClass('underline')
    expect(button.className).toContain('min-h-6')
    expect(button.className).toContain('min-w-6')
  })

  // jsdom runs no default action for a key press, so Enter and Space cannot be
  // observed activating anything here. What can be proved is the contract that
  // gives them that behaviour for free: a native button, with no ARIA role and
  // no key handler of its own. The browser does the activation.
  it.each(['Enter', ' '])('keyboard: stays a native button, activated by %s in the browser', () => {
    render(<Button>Build the graph</Button>)
    const button = screen.getByRole('button', { name: 'Build the graph' })
    expect(button.tagName).toBe('BUTTON')
    expect(button).toHaveAttribute('type', 'button')
    expect(button).not.toHaveAttribute('role')
    expect(button).not.toHaveAttribute('onkeydown')
  })
})
