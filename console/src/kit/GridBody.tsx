import { type KeyboardEvent, type ReactNode, useRef } from 'react'
import type { TableColumn } from './TableHeader.tsx'

/**
 * One row of a dense grid: a stable id (selection is by id, never by index),
 * the full label its cells summarise, and one cell node per column. Cells
 * truncate; the full text lives on the cell node's own title or in the
 * detail panel the consumer shows beside the grid.
 */
export interface GridRowData {
  id: string
  ariaLabel: string
  cells: readonly ReactNode[]
}

export interface GridBodyProps {
  /** The grid's accessible name. */
  label: string
  /** The columns, in the same widths the heading row (TableHeader) uses. */
  columns: readonly TableColumn[]
  rows: readonly GridRowData[]
  /** The selected row id, or none when nothing is selected yet. */
  selectedId?: string | undefined
  onSelect(id: string): void
  /** Enter on a row: open it. Without this, Enter selects like a click. */
  onOpen?(id: string): void
}

/**
 * The body of a dense data grid (ticket #98, built for the Items work
 * queue): rows at the active density tier's row height, one tab stop for
 * the whole grid with a roving tabindex, and selection by row id. The
 * arrow keys (and j and k, as on the other lists) move focus and
 * selection together, Home and End jump to the ends, PageUp and PageDown
 * move by ten rows, and Enter opens the row. There is no virtualisation
 * here: the consumers render every row they are given, as the board and
 * checklist lists already do, and a consumer with server pages owns its
 * viewport the way the Port map list does.
 */
export function GridBody({ label, columns, rows, selectedId, onSelect, onOpen }: GridBodyProps) {
  const rowRefs = useRef(new Map<string, HTMLElement>())

  const focusRow = (index: number): void => {
    const row = rows[index]
    if (row === undefined) return
    onSelect(row.id)
    rowRefs.current.get(row.id)?.focus()
  }

  const onRowKeyDown = (event: KeyboardEvent<HTMLElement>, rowId: string): void => {
    const index = rows.findIndex((row) => row.id === rowId)
    if (index < 0) return
    if (event.key === 'ArrowDown' || event.key === 'j') {
      event.preventDefault()
      focusRow(Math.min(rows.length - 1, index + 1))
    } else if (event.key === 'ArrowUp' || event.key === 'k') {
      event.preventDefault()
      focusRow(Math.max(0, index - 1))
    } else if (event.key === 'Home') {
      event.preventDefault()
      focusRow(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      focusRow(rows.length - 1)
    } else if (event.key === 'PageDown') {
      event.preventDefault()
      focusRow(Math.min(rows.length - 1, index + 10))
    } else if (event.key === 'PageUp') {
      event.preventDefault()
      focusRow(Math.max(0, index - 10))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      if (onOpen === undefined) onSelect(rowId)
      else onOpen(rowId)
    } else if (event.key === ' ') {
      event.preventDefault()
      onSelect(rowId)
    }
  }

  if (rows.length === 0) {
    return (
      <div>
        {/* biome-ignore lint/a11y/useSemanticElements: a row-mode grid, not a document table; rows carry selection and focus the table element cannot express here. */}
        <div role="grid" aria-label={label} aria-rowcount={0} />
        <p className="px-[var(--cell-x)] py-3 text-body-sm text-muted">No rows to show.</p>
      </div>
    )
  }

  // The roving tab stop sits on the selected row, or the first row when
  // the selection is not among the visible rows.
  const tabStopId =
    selectedId !== undefined && rows.some((row) => row.id === selectedId)
      ? selectedId
      : (rows[0]?.id ?? '')

  return (
    // biome-ignore lint/a11y/useSemanticElements: a row-mode grid, not a document table; rows carry selection and focus the table element cannot express here.
    <div role="grid" aria-label={label} aria-rowcount={rows.length} aria-colcount={columns.length}>
      {rows.map((row) => {
        const selected = row.id === selectedId
        return (
          // biome-ignore lint/a11y/useSemanticElements: a row-mode grid row; the focusable, selectable row has no native table equivalent.
          <div
            key={row.id}
            ref={(element) => {
              if (element === null) rowRefs.current.delete(row.id)
              else rowRefs.current.set(row.id, element)
            }}
            role="row"
            data-grid-row={row.id}
            aria-selected={selected}
            aria-label={row.ariaLabel}
            tabIndex={row.id === tabStopId ? 0 : -1}
            onClick={() => onSelect(row.id)}
            onKeyDown={(event) => onRowKeyDown(event, row.id)}
            className={`flex h-[var(--row-h)] items-center gap-3 border-b border-rule px-[var(--cell-x)] text-body-sm text-text-2 focus-visible:outline-2 focus-visible:outline-offset-[-2px] ${
              selected ? 'bg-surface-3 text-text' : 'hover:bg-surface-2'
            }`}
          >
            {row.cells.map((cell, index) => {
              const column = columns[index]
              return (
                // biome-ignore lint/a11y/useSemanticElements: a cell of the row-mode grid above; its row owns focus and selection.
                // biome-ignore lint/a11y/useFocusableInteractive: row-mode grid; focus rests on the row, never on a cell.
                <span
                  key={column?.key ?? index}
                  role="gridcell"
                  aria-colindex={index + 1}
                  className={`min-w-0 overflow-hidden ${
                    column?.grow === true ? 'flex-1' : (column?.width ?? 'w-24')
                  }`}
                >
                  {cell}
                </span>
              )
            })}
          </div>
        )
      })}
    </div>
  )
}
