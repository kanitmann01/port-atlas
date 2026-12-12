export interface TableColumn {
  key: string
  label: string
  /** The first column usually grows; the rest keep the fixed row width. */
  grow?: boolean
  /** For a fixed column: its width classes. Defaults to the row width, w-24. */
  width?: string
}

/**
 * The header of a list table. It is decorative for assistive tech, because
 * every row carries its own full label; sighted readers get the column names.
 * Horizontal cell padding is the density tier's --cell-x.
 */
export function TableHeader({ columns }: { columns: readonly TableColumn[] }) {
  return (
    <div
      aria-hidden="true"
      className="flex items-center gap-3 border-b border-rule px-[var(--cell-x)] pb-1 text-caption tracking-wide text-muted uppercase"
    >
      {columns.map((column) => (
        <span
          key={column.key}
          className={column.grow === true ? 'min-w-0 flex-1' : (column.width ?? 'w-24')}
        >
          {column.label}
        </span>
      ))}
    </div>
  )
}
