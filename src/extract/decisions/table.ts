export interface TableRow {
  cells: string[]
  line: number
}

/** Data rows of every markdown table in the text, with 1-based line numbers. */
export function parseTableRows(text: string): TableRow[] {
  const rows: TableRow[] = []
  const lines = text.split(/\r?\n/)
  let inTable = false
  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = (lines[index] ?? '').trim()
    if (!trimmed.startsWith('|')) {
      inTable = false
      continue
    }
    // A `\|` inside a cell (common in code spans) is an escaped pipe, not a
    // cell boundary: split on unescaped pipes only, then unescape the cells.
    const cells = trimmed
      .replace(/^\|/, '')
      .replace(/(?<!\\)\|$/, '')
      .split(/(?<!\\)\|/)
      .map((cell) => cell.trim().replace(/\\\|/g, '|'))
    if (!inTable) {
      inTable = true
      continue
    }
    if (cells.every((cell) => /^:?-+:?$/.test(cell))) continue
    rows.push({ cells, line: index + 1 })
  }
  return rows
}
