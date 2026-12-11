import {
  documentLines,
  type FlowDocument,
  type MentionVocabulary,
  NO_VOCABULARY,
  plainText,
  pointer,
  resolveMentions,
  slug,
  tableRows,
} from './common.ts'
import type { DocumentedFlow, FlowStep, ParseIssue, ParseResult } from './shapes.ts'

const SURFACE_HEADING = /^###\s+(S\d+)\.\s+(.*)$/
const REQUIREMENT = /^-\s+(R\d+\.\d+)\s+(.*)$/
const ACTION_HEADING = /^##\s+5\.\s+Action inventory/i
const ACTION_ROW = /^A\d+$/

/**
 * Read agent-desk's PRD (`docs/PRD.md`): one flow per surface (its requirement
 * bullets as steps) and one flow for the action inventory table.
 */
export function parsePrd(
  document: FlowDocument,
  vocabulary: MentionVocabulary = NO_VOCABULARY,
): ParseResult {
  const lines = documentLines(document)
  const issues: ParseIssue[] = []
  return {
    flows: [
      ...surfaceFlows(document, lines, issues, vocabulary),
      ...actionFlow(document, lines, issues, vocabulary),
    ],
    issues,
  }
}

/** One flow per `### S<n>. Title` section, each requirement bullet one step. */
function surfaceFlows(
  document: FlowDocument,
  lines: ReturnType<typeof documentLines>,
  issues: ParseIssue[],
  vocabulary: MentionVocabulary,
): DocumentedFlow[] {
  const flows: DocumentedFlow[] = []
  let current: { id: string; title: string; line: number; steps: FlowStep[] } | null = null
  const flush = (): void => {
    if (current === null) return
    if (current.steps.length === 0) {
      issues.push({ line: current.line, message: `Surface ${current.id} has no requirements` })
      current = null
      return
    }
    const last = current.steps.at(-1)?.evidence.endLine ?? current.line
    flows.push({
      schemaVersion: 1,
      id: `${document.repository}:Flow/prd-${slug(current.id)}`,
      name: `${current.id}. ${plainText(current.title)}`,
      kind: 'prd-surfaces',
      sourceDocument: pointer(document.repository, document.path, current.line, last),
      provenance: 'parsed',
      steps: current.steps,
    })
    current = null
  }
  for (const line of lines) {
    const heading = SURFACE_HEADING.exec(line.text)
    if (heading !== null) {
      flush()
      current = { id: heading[1] ?? '', title: heading[2] ?? '', line: line.number, steps: [] }
      continue
    }
    if (/^#{1,3}\s/.test(line.text)) {
      flush()
      continue
    }
    const requirement = REQUIREMENT.exec(line.text)
    if (requirement !== null && current !== null) {
      const text = plainText(`${requirement[1]} ${requirement[2]}`)
      current.steps.push({
        index: current.steps.length + 1,
        text,
        evidence: pointer(document.repository, document.path, line.number, line.number),
        mentions: resolveMentions(requirement[0], vocabulary),
      })
      continue
    }
    const previous = current?.steps.at(-1)
    if (previous !== undefined && /^\s+\S/.test(line.text)) {
      const continuation = plainText(line.text)
      previous.text = `${previous.text} ${continuation}`
      previous.evidence = pointer(
        document.repository,
        document.path,
        previous.evidence.startLine,
        line.number,
      )
      previous.mentions = resolveMentions(`${previous.text} ${line.text}`, vocabulary)
    }
  }
  flush()
  return flows
}

/** The action inventory table as one flow, one row per step. */
function actionFlow(
  document: FlowDocument,
  lines: ReturnType<typeof documentLines>,
  issues: ParseIssue[],
  vocabulary: MentionVocabulary,
): DocumentedFlow[] {
  const start = lines.findIndex((line) => ACTION_HEADING.test(line.text))
  if (start === -1) return []
  const steps: FlowStep[] = []
  for (const row of tableRows(lines.slice(start + 1))) {
    const id = row.cells[0] ?? ''
    if (!ACTION_ROW.test(id)) continue
    const action = plainText(row.cells[1] ?? '')
    if (action === '') {
      issues.push({ line: row.line, message: `Action ${id} has no name` })
      continue
    }
    steps.push({
      index: steps.length + 1,
      text: `${id} ${action}`,
      evidence: pointer(document.repository, document.path, row.line, row.line),
      mentions: resolveMentions(row.cells.join(' | '), vocabulary),
    })
  }
  if (steps.length === 0) {
    issues.push({ line: lines[start]?.number ?? 1, message: 'The action inventory has no rows' })
    return []
  }
  return [
    {
      schemaVersion: 1,
      id: `${document.repository}:Flow/prd-action-inventory`,
      name: 'Action inventory',
      kind: 'prd-actions',
      sourceDocument: pointer(
        document.repository,
        document.path,
        lines[start]?.number ?? 1,
        steps.at(-1)?.evidence.endLine ?? 1,
      ),
      provenance: 'parsed',
      steps,
    },
  ]
}
