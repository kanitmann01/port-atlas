// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import fixture from '../__fixtures__/tokens.fixture.json'
import { TableHeader } from './TableHeader.tsx'

afterEach(cleanup)

const COLUMNS = [
  { key: 'node', label: 'Node', grow: true },
  { key: 'kind', label: 'Kind' },
  { key: 'repo', label: 'Repository' },
]

describe('TableHeader', () => {
  it('default: names every column of the list it heads', () => {
    render(<TableHeader columns={COLUMNS} />)
    for (const column of COLUMNS) {
      expect(screen.getByText(column.label), column.key).toBeVisible()
    }
  })

  it('default: stays out of the accessibility tree, because the rows carry the facts', () => {
    const { container } = render(<TableHeader columns={COLUMNS} />)
    expect(container.firstElementChild).toHaveAttribute('aria-hidden', 'true')
  })

  it('default: lets the first column grow and fixes the rest at the row width', () => {
    const { container } = render(<TableHeader columns={COLUMNS} />)
    const cells = [...(container.firstElementChild?.children ?? [])]
    expect(cells[0]?.className).toContain('flex-1')
    expect(cells[1]?.className).toContain('w-24')
    expect(cells[2]?.className).toContain('w-24')
  })

  it('default: a fixed column can name its own width', () => {
    const { container } = render(
      <TableHeader columns={[{ key: 'caret', label: '', width: 'w-3 flex-none' }]} />,
    )
    const cell = container.firstElementChild?.children[0]
    expect(cell?.className).toContain('w-3')
    expect(cell?.className).toContain('flex-none')
  })

  it('density: cell padding comes from var(--cell-x), which every tier sets', () => {
    const { container } = render(<TableHeader columns={COLUMNS} />)
    expect(container.firstElementChild?.className).toContain('px-[var(--cell-x)]')
    expect(fixture.root['--cell-x']).toBe('12px')
    expect(fixture.density.compact['--cell-x']).toBe('8px')
    expect(fixture.density.comfortable['--cell-x']).toBe('16px')
  })
})
