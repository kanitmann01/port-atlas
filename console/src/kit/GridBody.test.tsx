// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GridBody } from './GridBody.tsx'

afterEach(cleanup)

const COLUMNS = [
  { key: 'id', label: 'Item', grow: true },
  { key: 'area', label: 'Area' },
]

const ROWS = [
  { id: 'F-001', ariaLabel: 'F-001: Ask zoom', cells: ['F-001', 'Ask'] },
  { id: 'F-002', ariaLabel: 'F-002: Zoom pan', cells: ['F-002', 'Zoom'] },
  { id: 'F-003', ariaLabel: 'F-003: Ask search', cells: ['F-003', 'Ask'] },
]

describe('GridBody', () => {
  it('default: renders one grid row per row with its cells, selected by id', () => {
    render(
      <GridBody
        label="Work queue"
        columns={COLUMNS}
        rows={ROWS}
        selectedId="F-002"
        onSelect={() => {}}
      />,
    )
    const grid = screen.getByRole('grid', { name: 'Work queue' })
    expect(grid).toBeVisible()
    const rows = screen.getAllByRole('row')
    expect(rows).toHaveLength(3)
    expect(rows[1]).toHaveAttribute('aria-selected', 'true')
    expect(rows[0]).toHaveAttribute('aria-selected', 'false')
    expect(screen.getAllByRole('gridcell')).toHaveLength(6)
    expect(rows[0]?.textContent).toContain('F-001')
  })

  it('density: rows take the density row height and cell padding from the tier tokens', () => {
    render(<GridBody label="Work queue" columns={COLUMNS} rows={ROWS} onSelect={() => {}} />)
    const row = screen.getAllByRole('row')[0]
    expect(row?.className).toContain('h-[var(--row-h)]')
    expect(row?.className).toContain('px-[var(--cell-x)]')
  })

  it('keyboard: a single tab stop, arrows move focus and selection, Home and End jump', () => {
    const onSelect = vi.fn()
    render(
      <GridBody
        label="Work queue"
        columns={COLUMNS}
        rows={ROWS}
        selectedId="F-001"
        onSelect={onSelect}
      />,
    )
    const rows = screen.getAllByRole('row')
    // Roving tabindex: exactly one row is in the tab order.
    expect(rows.map((row) => row.getAttribute('tabindex'))).toEqual(['0', '-1', '-1'])
    ;(rows[0] as HTMLElement).focus()
    fireEvent.keyDown(rows[0] as HTMLElement, { key: 'ArrowDown' })
    expect(onSelect).toHaveBeenLastCalledWith('F-002')
    expect(document.activeElement).toBe(rows[1])
    fireEvent.keyDown(rows[1] as HTMLElement, { key: 'End' })
    expect(onSelect).toHaveBeenLastCalledWith('F-003')
    fireEvent.keyDown(rows[2] as HTMLElement, { key: 'Home' })
    expect(onSelect).toHaveBeenLastCalledWith('F-001')
    fireEvent.keyDown(rows[0] as HTMLElement, { key: 'ArrowUp' })
    expect(onSelect).toHaveBeenLastCalledWith('F-001')
  })

  it('keyboard: Enter opens the focused row and click selects it', () => {
    const onSelect = vi.fn()
    const onOpen = vi.fn()
    render(
      <GridBody
        label="Work queue"
        columns={COLUMNS}
        rows={ROWS}
        selectedId="F-001"
        onSelect={onSelect}
        onOpen={onOpen}
      />,
    )
    const rows = screen.getAllByRole('row')
    fireEvent.click(rows[2] as HTMLElement)
    expect(onSelect).toHaveBeenLastCalledWith('F-003')
    fireEvent.keyDown(rows[2] as HTMLElement, { key: 'Enter' })
    expect(onOpen).toHaveBeenCalledWith('F-003')
  })

  it('empty: renders no rows and says there is nothing to show', () => {
    render(<GridBody label="Work queue" columns={COLUMNS} rows={[]} onSelect={() => {}} />)
    expect(screen.getByRole('grid', { name: 'Work queue' })).toBeVisible()
    expect(screen.queryAllByRole('row')).toHaveLength(0)
    expect(screen.getByText(/no rows/i)).toBeVisible()
  })
})
