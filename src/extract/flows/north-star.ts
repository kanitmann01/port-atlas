import {
  documentLines,
  type FlowDocument,
  issue,
  type MentionVocabulary,
  NO_VOCABULARY,
  plainText,
  pointer,
  resolveMentions,
  tableRows,
} from './common.ts'
import type { DocumentedFlow, FlowStep, ParseIssue, ParseResult } from './shapes.ts'

const NUMBERED = /^(\d+)\.\s+(.*)$/

interface EvidenceItem {
  text: string
  start: number
  end: number
}

/**
 * Read the target repository's North Star statements (`docs/north-star-path.md`) and,
 * when given, their evidence (`docs/north-star-evidence.md`): one flow per
 * statement, its first step the statement and its second the matching
 * evidence item.
 */
export function parseNorthStar(
  statements: FlowDocument,
  evidence?: FlowDocument,
  vocabulary: MentionVocabulary = NO_VOCABULARY,
): ParseResult {
  const issues: ParseIssue[] = []
  const items = evidence === undefined ? new Map<number, EvidenceItem>() : numberedItems(evidence)
  const seen = new Set<number>()
  const flows: DocumentedFlow[] = []
  for (const row of tableRows(documentLines(statements))) {
    const number = /^\d+$/.test(row.cells[0] ?? '') ? Number(row.cells[0]) : Number.NaN
    if (!Number.isInteger(number) || number < 1) continue
    const wording = plainText(row.cells[1] ?? '')
    if (wording === '') {
      issues.push(issue(statements, row.line, `Statement ${number} has no wording`))
      continue
    }
    if (seen.has(number)) {
      issues.push(issue(statements, row.line, `Statement ${number} appears more than once`))
      continue
    }
    seen.add(number)
    const steps: FlowStep[] = [
      {
        index: 1,
        text: wording,
        evidence: pointer(statements.repository, statements.path, row.line, row.line),
        mentions: resolveMentions(row.cells[1] ?? '', vocabulary),
      },
    ]
    const item = items.get(number)
    if (item !== undefined && evidence !== undefined) {
      steps.push(evidenceStep(item, evidence, vocabulary))
    }
    flows.push({
      schemaVersion: 1,
      id: `${statements.repository}:Flow/north-star-${number}`,
      name: `North Star: ${shortName(wording)}`,
      kind: 'north-star',
      sourceDocument: pointer(statements.repository, statements.path, row.line, row.line),
      provenance: 'parsed',
      steps,
    })
  }
  return { flows, issues }
}

/** The evidence document's item for a statement, as the flow's second step. */
function evidenceStep(
  item: EvidenceItem,
  evidence: FlowDocument,
  vocabulary: MentionVocabulary,
): FlowStep {
  return {
    index: 2,
    text: plainText(item.text),
    evidence: pointer(evidence.repository, evidence.path, item.start, item.end),
    mentions: resolveMentions(item.text, vocabulary),
  }
}

/** The statement's leading sentence, which names it: `Arrival`, `It already knows`. */
function shortName(wording: string): string {
  const first = wording.split(/[.:]/)[0]?.trim() ?? ''
  const name = first === '' ? wording : first
  return name.length > 60 ? `${name.slice(0, 57).trimEnd()}...` : name
}

/**
 * The evidence document's numbered items by number. An item runs until a blank
 * line, a heading or the next numbered item; its other lines are continuations.
 */
function numberedItems(document: FlowDocument): Map<number, EvidenceItem> {
  const items = new Map<number, EvidenceItem>()
  let current: (EvidenceItem & { number: number }) | null = null
  const flush = (): void => {
    if (current === null) return
    const text = current.text.trim()
    if (text !== '' && !items.has(current.number)) {
      items.set(current.number, { text, start: current.start, end: current.end })
    }
    current = null
  }
  for (const line of documentLines(document)) {
    if (/^\s*$/.test(line.text) || /^#{1,6}\s/.test(line.text)) {
      flush()
      continue
    }
    const item = NUMBERED.exec(line.text)
    if (item !== null) {
      flush()
      current = {
        number: Number(item[1]),
        text: item[2] ?? '',
        start: line.number,
        end: line.number,
      }
      continue
    }
    if (current !== null) {
      current.text = `${current.text} ${line.text.trim()}`
      current.end = line.number
    }
  }
  flush()
  return items
}
