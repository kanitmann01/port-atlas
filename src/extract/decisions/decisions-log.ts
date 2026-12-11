import type { Node } from '../../shared/contracts.ts'
import { nodeIdSchema } from '../../shared/ids.ts'
import type { ExtractorIssue } from '../extractor.ts'
import { DECISIONS_DOC, DECISIONS_EXTRACTOR } from './common.ts'
import type { TableRow } from './table.ts'
import { parseTableRows } from './table.ts'
import { BACKTICKED } from './tokens.ts'

const BARE_HEX = /(?<![0-9a-zA-Z`])[0-9a-f]{7,40}(?![0-9a-zA-Z`])/g
const HEX_COMMIT = /^[0-9a-f]{7,40}$/

/**
 * Commit ids a decision cites: backticked hex tokens plus bare hex tokens.
 * A token needs a letter a-f, so a numeric id such as a run number is not
 * mistaken for a commit. Whether an id exists is checked later by git.
 */
export function commitRefs(text: string): string[] {
  const found: string[] = []
  for (const match of text.matchAll(BACKTICKED)) {
    const token = match[1] ?? ''
    if (HEX_COMMIT.test(token) && /[a-f]/.test(token)) found.push(token)
  }
  for (const match of text.matchAll(BARE_HEX)) {
    if (/[a-f]/.test(match[0])) found.push(match[0])
  }
  return [...new Set(found)]
}

// A hex colour written in a code span, `#060609`: not a ticket reference.
const HEX_COLOUR = /`#[0-9a-fA-F]{6}`/g

/** Ticket numbers a decision row cites as `#123`, never a colour's digits. */
export function ticketRefs(text: string): number[] {
  const prose = text.replace(HEX_COLOUR, (span) => ' '.repeat(span.length))
  const numbers = new Set<number>()
  for (const match of prose.matchAll(/#(\d+)/g)) numbers.add(Number(match[1]))
  return [...numbers].sort((left, right) => left - right)
}

/** Decision nodes of the decisions log; malformed rows are issues, not nodes. */
export function decisionLogNodes(
  text: string,
  pinnedCommit: string,
  issues: ExtractorIssue[],
): Node[] {
  const nodes: Node[] = []
  for (const row of parseTableRows(text)) {
    const id = decisionRowId(row, issues)
    if (id !== null) nodes.push(decisionNode(row, id, pinnedCommit))
  }
  return nodes
}

/** The row's decision id, or null with an issue when the row is unusable. */
function decisionRowId(row: TableRow, issues: ExtractorIssue[]): string | null {
  if (row.cells.length !== 4) {
    issues.push({
      path: DECISIONS_DOC,
      line: row.line,
      message: `Decision row has ${row.cells.length} cells; expected 4`,
    })
    return null
  }
  const id = (row.cells[0] ?? '').trim()
  if (id === '') {
    issues.push({ path: DECISIONS_DOC, line: row.line, message: 'Decision row has no id' })
    return null
  }
  if (!nodeIdSchema.safeParse(`shared:Decision/${id}`).success) {
    issues.push({
      path: DECISIONS_DOC,
      line: row.line,
      message: `Decision id is not addressable: ${id}`,
    })
    return null
  }
  return id
}

/** One Decision node for a valid row of the decisions log. */
function decisionNode(row: TableRow, id: string, pinnedCommit: string): Node {
  const [, date = '', decision = '', why = ''] = row.cells
  const rowText = row.cells.join(' ')
  return {
    id: `shared:Decision/${id}`,
    repo: 'shared',
    kind: 'Decision',
    label: id,
    file: DECISIONS_DOC,
    line: row.line,
    props: {
      source: 'decisions_log',
      decisionId: id,
      date,
      decision,
      why,
      tickets: ticketRefs(rowText),
      commits: commitRefs(rowText),
      pinnedCommit,
    },
    provenance: 'parsed',
    extractor: DECISIONS_EXTRACTOR,
  }
}
