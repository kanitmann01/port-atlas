import {
  documentLines,
  type FlowDocument,
  issue,
  type MentionVocabulary,
  NO_VOCABULARY,
  pointer,
  resolveMentions,
} from './common.ts'
import type { DocumentedFlow, FlowStep, ParseIssue, ParseResult } from './shapes.ts'

/** One ticket reference: `#40`, `#43..#46 (#8)`, `#50/#51 (#10)`. */
const TICKET_TOKEN = /#\d+(?:[/,]\s*#\d+)*(?:\.\.#\d+)?(?:\s*\(#\d+\))?/g

/**
 * Read the target repository's dispatch list (`docs/engagement/todos.md`): every run of
 * two or more ticket references joined by `->` is a chain, one flow per run.
 * Prose around a chain is ignored; a line whose references never form a run of
 * two is reported as a broken chain.
 */
export function parseTodos(
  document: FlowDocument,
  vocabulary: MentionVocabulary = NO_VOCABULARY,
): ParseResult {
  const flows: DocumentedFlow[] = []
  const issues: ParseIssue[] = []
  for (const line of documentLines(document)) {
    if (!line.text.includes('->')) continue
    const anchors = line.text.split('->').map((segment, index) => anchorOf(segment, index === 0))
    if (anchors.filter((anchor) => anchor !== null).length < 2) continue
    const runs: string[][] = []
    let run: string[] = []
    for (const anchor of [...anchors, null]) {
      if (anchor === null) {
        if (run.length >= 2) runs.push(run)
        run = []
        continue
      }
      run.push(anchor)
    }
    if (runs.length === 0) {
      issues.push(issue(document, line.number, 'Chain has no run of two steps'))
      continue
    }
    for (const steps of runs) {
      flows.push(chainFlow(document, line.number, flows.length + 1, steps, vocabulary))
    }
  }
  return { flows, issues }
}

/**
 * The ticket a segment contributes: the last reference of the chain's first
 * segment (prose before the chain may name other tickets) and the first
 * reference of every later segment.
 */
function anchorOf(segment: string, first: boolean): string | null {
  const tokens = [...segment.matchAll(TICKET_TOKEN)].map((match) => match[0].trim())
  if (tokens.length === 0) return null
  return first ? (tokens.at(-1) ?? null) : (tokens[0] ?? null)
}

function chainFlow(
  document: FlowDocument,
  line: number,
  number: number,
  steps: readonly string[],
  vocabulary: MentionVocabulary,
): DocumentedFlow {
  const flowSteps: FlowStep[] = steps.map((text, index) => ({
    index: index + 1,
    text,
    evidence: pointer(document.repository, document.path, line, line),
    mentions: resolveMentions(text, vocabulary),
  }))
  return {
    schemaVersion: 1,
    id: `${document.repository}:Flow/todos-chain-${number}`,
    name: `Todos chain ${number}`,
    kind: 'todos-chain',
    sourceDocument: pointer(document.repository, document.path, line, line),
    provenance: 'parsed',
    steps: flowSteps,
  }
}
