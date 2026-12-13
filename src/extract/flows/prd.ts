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
  slug,
  tableRows,
} from './common.ts'
import type { DocumentedFlow, FlowStep, ParseIssue, ParseResult } from './shapes.ts'

const SURFACE_HEADING = /^###\s+(S\d+)\.\s+(.*)$/
const REQUIREMENT = /^-\s+(R\d+\.\d+)\s+(.*)$/
const ACTION_HEADING = /^##\s+5\.\s+Action inventory/i
const ACTION_ROW = /^A\d+$/

/**
 * Read the source repository's PRD (`docs/PRD.md`): one flow per surface (its requirement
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

/** A surface being read: its heading and the requirement steps under it. */
interface Surface {
  id: string
  title: string
  line: number
  steps: FlowStep[]
}

/** One flow per `### S<n>. Title` section, each requirement bullet one step. */
function surfaceFlows(
  document: FlowDocument,
  lines: ReturnType<typeof documentLines>,
  issues: ParseIssue[],
  vocabulary: MentionVocabulary,
): DocumentedFlow[] {
  const flows: DocumentedFlow[] = []
  let current: Surface | null = null
  const flush = (): void => {
    if (current === null) return
    const flow = surfaceFlow(document, current, issues)
    if (flow !== null) flows.push(flow)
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
      const index = current.steps.length + 1
      current.steps.push(requirementStep(document, line, requirement, index, vocabulary))
      continue
    }
    const extended = extendStep(document, current?.steps.at(-1), line, vocabulary)
    if (extended !== null && current !== null) {
      current.steps = [...current.steps.slice(0, -1), extended]
    }
  }
  flush()
  return flows
}

/** The flow for one finished surface, or an issue when it has no requirements. */
function surfaceFlow(
  document: FlowDocument,
  surface: Surface,
  issues: ParseIssue[],
): DocumentedFlow | null {
  if (surface.steps.length === 0) {
    issues.push(issue(document, surface.line, `Surface ${surface.id} has no requirements`))
    return null
  }
  const last = surface.steps.at(-1)?.evidence.endLine ?? surface.line
  return {
    schemaVersion: 1,
    id: `${document.repository}:Flow/prd-${slug(surface.id)}`,
    name: `${surface.id}. ${plainText(surface.title)}`,
    kind: 'prd-surfaces',
    sourceDocument: pointer(document.repository, document.path, surface.line, last),
    provenance: 'parsed',
    steps: surface.steps,
  }
}

function requirementStep(
  document: FlowDocument,
  line: NumberedLine,
  requirement: RegExpExecArray,
  index: number,
  vocabulary: MentionVocabulary,
): FlowStep {
  return {
    index,
    text: plainText(`${requirement[1]} ${requirement[2]}`),
    evidence: pointer(document.repository, document.path, line.number, line.number),
    mentions: resolveMentions(requirement[0], vocabulary),
  }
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
      issues.push(issue(document, row.line, `Action ${id} has no name`))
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
    issues.push(issue(document, lines[start]?.number, 'The action inventory has no rows'))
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
