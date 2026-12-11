// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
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
})
