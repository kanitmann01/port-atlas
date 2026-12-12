import {
  documentLines,
  type FlowDocument,
  issue,
  type MentionVocabulary,
  NO_VOCABULARY,
  plainText,
  pointer,
  resolveMentions,
  slug,
} from './common.ts'
import type { DocumentedFlow, FlowStep, ParseIssue, ParseResult } from './shapes.ts'

const CHECKBOX = /^\s*[-*]\s+\[[ xX]\]\s*(.*)$/
const ACCEPTANCE = /^\s*(?:\*\*)?Acceptance:?(?:\*\*)?\s*(.*)$/i
const HEADING = /^#\s+(.*)$/

/**
 * Read one agent-desk ticket spec (`docs/tickets/<group>/<n>-<slug>.md`): its
 * acceptance criteria become the flow's steps. Criteria are the checkbox
 * items, or, when a ticket has none, its `Acceptance:` lines.
 */
export function parseTicketSpecs(
  document: FlowDocument,
  vocabulary: MentionVocabulary = NO_VOCABULARY,
): ParseResult {
  const lines = documentLines(document)
  const issues: ParseIssue[] = []
  const steps = readSteps(lines, document, issues, vocabulary)
  if (steps.length === 0) return { flows: [], issues }
  const heading = lines.find((line) => HEADING.test(line.text))
  const title = plainText(HEADING.exec(heading?.text ?? '')?.[1] ?? '')
  const flow: DocumentedFlow = {
    schemaVersion: 1,
    id: `${document.repository}:Flow/ticket-${slug(twoPartStem(document.path))}`,
    name: title === '' ? twoPartStem(document.path) : title,
    kind: 'ticket-spec',
    sourceDocument: pointer(
      document.repository,
      document.path,
      heading?.number ?? lines[0]?.number ?? 1,
      steps.at(-1)?.evidence.endLine ?? 1,
    ),
    provenance: 'parsed',
    steps,
  }
  return { flows: [flow], issues }
}

/** The criteria in document order, checkbox items first and Acceptance lines as a fallback. */
function readSteps(
  lines: ReturnType<typeof documentLines>,
  document: FlowDocument,
  issues: ParseIssue[],
  vocabulary: MentionVocabulary,
): FlowStep[] {
  const checkboxes = collect(lines, CHECKBOX)
  const items = checkboxes.length > 0 ? checkboxes : collect(lines, ACCEPTANCE)
  const steps: FlowStep[] = []
  for (const item of items) {
    const text = plainText(item.text)
    if (text === '') {
      issues.push(issue(document, item.start, `Criterion ${steps.length + 1} has no text`))
      continue
    }
    steps.push({
      index: steps.length + 1,
      text,
      evidence: pointer(document.repository, document.path, item.start, item.end),
      mentions: resolveMentions(item.text, vocabulary),
    })
  }
  return steps
}

interface Collected {
  text: string
  start: number
  end: number
}

/** Items matching a pattern, with indented continuation lines joined to them. */
function collect(lines: ReturnType<typeof documentLines>, pattern: RegExp): Collected[] {
  const items: Collected[] = []
  let current: Collected | null = null
  for (const line of lines) {
    const match = pattern.exec(line.text)
    if (match !== null) {
      if (current !== null) items.push(current)
      current = { text: match[1] ?? '', start: line.number, end: line.number }
      continue
    }
    if (current !== null && /^\s+\S/.test(line.text)) {
      current.text = `${current.text} ${line.text.trim()}`
      current.end = line.number
      continue
    }
    if (current !== null) items.push(current)
    current = null
  }
  if (current !== null) items.push(current)
  return items
}

/** The last two path parts without the extension: `deck-async/01-presentation-timeout-default`. */
function twoPartStem(path: string): string {
  const parts = path.replace(/\.\w+$/, '').split('/')
  return parts.slice(-2).join('-')
}
