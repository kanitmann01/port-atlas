// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { TicketMarkdown } from './ticket-markdown.tsx'

afterEach(cleanup)

const FENCE_LINE = '```'

describe('the sanitised ticket Markdown (ticket #15)', () => {
  it('renders headings, emphasis, code and a safe link as elements', () => {
    const body = [
      '## What changed',
      '',
      'A **bold** word, an *italic* one, `code_span` and a [link](https://example.com/page).',
      '',
      'Under_score words stay whole, and _this_ is italic.',
    ].join('\n')
    const { container } = render(<TicketMarkdown body={body} />)
    expect(screen.getByRole('heading', { name: 'What changed' })).toBeVisible()
    expect(screen.getByText('bold')).toBeVisible()
    expect(screen.getByText('italic')).toBeVisible()
    expect(screen.getByText('code_span')).toBeVisible()
    // Underscore words stay whole text; only the spaced span is emphasis.
    expect(container.textContent).toContain('Under_score words stay whole, and this is italic.')
    const emphases = [...container.querySelectorAll('em')].map((node) => node.textContent)
    expect(emphases).toEqual(['italic', 'this'])
    const link = screen.getByRole('link', { name: 'link' })
    expect(link.getAttribute('href')).toBe('https://example.com/page')
  })

  it('renders lists, task items, a quote, a rule and a fence as blocks', () => {
    const body = [
      '- first',
      '- [ ] open task',
      '- [x] done task',
      '',
      '1. one',
      '2. two',
      '',
      '> quoted words',
      '',
      '---',
      '',
      FENCE_LINE,
      '<b>not markup</b>',
      FENCE_LINE,
    ].join('\n')
    const { container } = render(<TicketMarkdown body={body} />)
    expect(screen.getByText('first')).toBeVisible()
    expect(screen.getByText(/open task/)).toBeVisible()
    expect(screen.getByText(/done task/)).toBeVisible()
    expect(screen.getByText('one')).toBeVisible()
    expect(screen.getByText('quoted words')).toBeVisible()
    expect(container.querySelector('hr')).not.toBeNull()
    // The fence content is text inside a code element, never parsed markup.
    expect(container.querySelector('b')).toBeNull()
    expect(screen.getByText('<b>not markup</b>')).toBeVisible()
  })

  it('renders a hostile body inert: no script, no handler, no javascript link', () => {
    const body =
      'Title kept as text. <script>alert("x")</script> <img src=x onerror=alert(1)> [go](javascript:alert(1))\n\n<!-- port-atlas: F-012 -->'
    const { container } = render(<TicketMarkdown body={body} />)
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('img')).toBeNull()
    const hrefs = [...container.querySelectorAll('a')].map((anchor) => anchor.getAttribute('href'))
    expect(hrefs).toEqual([])
    // The dangerous markup is visible as escaped text, the comment is gone.
    expect(container.textContent).toContain('Title kept as text.')
    expect(container.textContent).toContain('go')
    expect(container.textContent).not.toContain('<!--')
    expect(container.textContent).not.toContain('port-atlas:')
  })

  it('keeps an unsafe image as its alt text and an autolink as a safe anchor', () => {
    const body = '![chart](javascript:alert(1)) and <https://example.com/spec>'
    const { container } = render(<TicketMarkdown body={body} />)
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toContain('chart')
    const link = screen.getByRole('link', { name: 'https://example.com/spec' })
    expect(link.getAttribute('href')).toBe('https://example.com/spec')
  })
})
