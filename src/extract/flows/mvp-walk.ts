import {
  documentLines,
  extendStep,
  type FlowDocument,
  issue,
  type MentionVocabulary,
  NO_VOCABULARY,
  type NumberedLine,
  plainText,
  pointer,
  resolveMentions,
} from './common.ts'
import type { DocumentedFlow, FlowStep, ParseIssue, ParseResult } from './shapes.ts'

const HEADING = /^##\s+the eight steps\s*$/i
const ITEM = /^(\d+)\.\s*(.*)$/

interface Section {
  steps: FlowStep[]
  issues: ParseIssue[]
  end: number
}

/**
 * Read the source repository's MVP walk (`MVP.md`): the numbered steps under
 * "The eight steps" become one flow named as the README names the document.
 */
export function parseMvpWalk(
  document: FlowDocument,
  vocabulary: MentionVocabulary = NO_VOCABULARY,
): ParseResult {
  const lines = documentLines(document)
  const start = lines.findIndex((line) => HEADING.test(line.text))
  if (start === -1) return { flows: [], issues: [] }
  const heading = lines[start]?.number ?? 1
  const section = readSteps(document, lines.slice(start + 1), vocabulary, heading)
  if (section.steps.length === 0) return { flows: [], issues: section.issues }
  const flow: DocumentedFlow = {
    schemaVersion: 1,
    id: `${document.repository}:Flow/mvp-walk`,
    name: 'MVP walk',
    kind: 'mvp-walk',
    sourceDocument: pointer(document.repository, document.path, heading, section.end),
    provenance: 'parsed',
    steps: section.steps,
  }
  return { flows: [flow], issues: section.issues }
}

/** The numbered items of the section, continuation lines joined to their item. */
function readSteps(
  document: FlowDocument,
  lines: readonly NumberedLine[],
  vocabulary: MentionVocabulary,
  heading: number,
): Section {
  let steps: FlowStep[] = []
  const issues: ParseIssue[] = []
  let end = heading
  for (const line of lines) {
    if (/^#{1,2}\s/.test(line.text)) break
    const item = ITEM.exec(line.text)
    if (item !== null) {
      const index = Number(item[1])
      const text = plainText(item[2] ?? '')
      if (text === '') {
        issues.push(issue(document, line.number, `Step ${index} has no text`))
        continue
      }
      steps.push({
        index,
        text,
        evidence: pointer(document.repository, document.path, line.number, line.number),
        mentions: resolveMentions(item[0], vocabulary),
      })
      end = line.number
      continue
    }
    const extended = extendStep(document, steps.at(-1), line, vocabulary)
    if (extended !== null) {
      steps = [...steps.slice(0, -1), extended]
      end = line.number
    }
  }
  if (steps.length === 0) {
    issues.push(issue(document, heading, 'The eight steps section has no steps'))
  }
  return { steps, issues, end }
}
