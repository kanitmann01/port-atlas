import {
  documentLines,
  type FlowDocument,
  type MentionVocabulary,
  NO_VOCABULARY,
  plainText,
  pointer,
  resolveMentions,
} from './common.ts'
import type { DocumentedFlow, FlowStep, ParseIssue, ParseResult } from './shapes.ts'

const HEADING = /^##\s+the eight steps\s*$/i
const ITEM = /^(\d+)\.\s*(.*)$/

/**
 * Read agent-desk's MVP walk (`MVP.md`): the numbered steps under
 * "The eight steps" become one flow named as the README names the document.
 */
export function parseMvpWalk(
  document: FlowDocument,
  vocabulary: MentionVocabulary = NO_VOCABULARY,
): ParseResult {
  const lines = documentLines(document)
  const start = lines.findIndex((line) => HEADING.test(line.text))
  if (start === -1) return { flows: [], issues: [] }
  const issues: ParseIssue[] = []
  const steps: FlowStep[] = []
  let end = lines[start]?.number ?? 1
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2}\s/.test(line.text)) break
    const item = ITEM.exec(line.text)
    if (item !== null) {
      const index = Number(item[1])
      const text = plainText(item[2] ?? '')
      if (text === '') {
        issues.push({ line: line.number, message: `Step ${index} has no text` })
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
    const previous = steps.at(-1)
    const continuation = plainText(line.text)
    if (previous !== undefined && continuation !== '' && /^\s/.test(line.text)) {
      previous.text = `${previous.text} ${continuation}`
      previous.evidence = pointer(
        document.repository,
        document.path,
        previous.evidence.startLine,
        line.number,
      )
      previous.mentions = resolveMentions(`${previous.text} ${line.text}`, vocabulary)
      end = line.number
    }
  }
  if (steps.length === 0) {
    issues.push({
      line: lines[start]?.number ?? 1,
      message: 'The eight steps section has no steps',
    })
    return { flows: [], issues }
  }
  const flow: DocumentedFlow = {
    schemaVersion: 1,
    id: `${document.repository}:Flow/mvp-walk`,
    name: 'MVP walk',
    kind: 'mvp-walk',
    sourceDocument: pointer(document.repository, document.path, lines[start]?.number ?? 1, end),
    provenance: 'parsed',
    steps,
  }
  return { flows: [flow], issues }
}
