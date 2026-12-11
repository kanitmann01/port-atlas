// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { STATUSES, type Status } from '../../../src/shared/vocab.ts'
import { STATUS_LABELS, StatusTag } from './StatusTag.tsx'

afterEach(cleanup)

const LABELS: Record<Status, string> = {
  unassessed: 'Unassessed',
  missing: 'Missing',
  planned: 'Planned',
  inport: 'In port',
  inreview: 'In review',
  ported: 'Ported',
  verified: 'Verified',
  skipped: 'Skipped',
}

describe('StatusTag', () => {
  it('default: every status reads as its word', () => {
    for (const status of STATUSES) {
      render(<StatusTag status={status} />)
      expect(screen.getByText(LABELS[status]), status).toBeVisible()
      cleanup()
    }
  })

  it('default: the word is the prose form for the middle two', () => {
    render(<StatusTag status="inport" />)
    render(<StatusTag status="inreview" />)
    expect(screen.getByText('In port')).toBeVisible()
    expect(screen.getByText('In review')).toBeVisible()
    expect(STATUS_LABELS.inport).toBe('In port')
    expect(STATUS_LABELS.inreview).toBe('In review')
  })

  it('default: every status draws a distinct shape, never colour alone', () => {
    const shapes = STATUSES.map((status) => {
      const { container, unmount } = render(<StatusTag status={status} />)
      const svg = container.querySelector('svg')
      expect(svg, status).toHaveAttribute('aria-hidden', 'true')
      const markup = svg?.innerHTML ?? ''
      unmount()
      return markup
    })
    expect(new Set(shapes).size).toBe(STATUSES.length)
  })

  it('default: names its status in a data attribute for styling and tests', () => {
    const { container } = render(<StatusTag status="verified" />)
    expect(container.firstElementChild).toHaveAttribute('data-status', 'verified')
  })
})
