// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { PROVENANCES } from '../../../src/shared/vocab.ts'
import { ProvenanceChip } from './ProvenanceChip.tsx'

afterEach(cleanup)

const LABELS = {
  parsed: 'Parsed',
  proposed: 'AI proposed',
  confirmed: 'Confirmed',
  override: 'Override',
} as const

describe('ProvenanceChip', () => {
  it('default: every provenance reads as its word', () => {
    for (const provenance of PROVENANCES) {
      render(<ProvenanceChip provenance={provenance} />)
      expect(screen.getByText(LABELS[provenance]), provenance).toBeVisible()
      cleanup()
    }
  })

  it('default: parsed and proposed differ in visible text style, not only in colour', () => {
    const parsed = render(<ProvenanceChip provenance="parsed" />)
    const parsedChip = parsed.container.firstElementChild
    parsed.unmount()
    const proposed = render(<ProvenanceChip provenance="proposed" />)
    const proposedChip = proposed.container.firstElementChild
    expect(parsedChip?.className).not.toContain('italic')
    expect(proposedChip?.className).toContain('italic')
    expect(parsedChip?.className).toContain('text-muted')
    expect(proposedChip?.className).toContain('text-text-2')
  })

  it('default: names its provenance in a data attribute for styling and tests', () => {
    const { container } = render(<ProvenanceChip provenance="override" />)
    expect(container.firstElementChild).toHaveAttribute('data-provenance', 'override')
  })
})
