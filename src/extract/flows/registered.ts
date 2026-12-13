import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Edge, Node } from '../../shared/contracts.ts'
import type { Extractor, ExtractorInput, ExtractorResult } from '../extractor.ts'
import { walkFiles } from '../registries/agent-desk/walk.ts'
import { type FlowDocument, NO_VOCABULARY } from './common.ts'
import { parseE2eTitles } from './e2e-titles.ts'
import { parseMvpWalk } from './mvp-walk.ts'
import { parsePrd } from './prd.ts'
import { flowRecords } from './records.ts'
import type { DocumentedFlow, ParseResult } from './shapes.ts'
import { parseTicketSpecs } from './ticket-specs.ts'
import { parseTodos } from './todos.ts'
import { type FlowVocabulary, mentionVocabulary, readVocabulary } from './vocabulary.ts'

/**
 * The documented-flow parsers registered as criteria sources in the build
 * (decisions D8 and D23): the source MVP walk, PRD and ticket specs, and
 * the target dispatch list and end-to-end titles. Each parsed flow becomes
 * Flow and FlowStep graph nodes rebuilt from the pinned export on every
 * build, so the document stays the truth and no separate registry writer
 * is needed for these parsed records.
 *
 * The North Star parser is deliberately not registered here: it reads the
 * target's future-goals documents, which are neither proof nor criteria
 * sources for a port (D12). Its code stays in the tree, unregistered.
 */
export const SOURCE_FLOWS_EXTRACTOR = 'source-flows'
export const TARGET_FLOWS_EXTRACTOR = 'target-flows'

function readDocument(exportDir: string, repository: string, path: string): FlowDocument | null {
  try {
    const text = readFileSync(join(exportDir, ...path.split('/')), 'utf8')
    return { repository, path, text }
  } catch {
    return null
  }
}

interface Aggregate {
  nodes: Node[]
  edges: Edge[]
  issues: ExtractorResult['issues']
  summary: Record<string, number>
}

function aggregate(
  results: readonly ParseResult[],
  vocabulary: FlowVocabulary,
  extractor: string,
): Aggregate {
  const nodes = new Map<string, Node>()
  const edges = new Map<string, Edge>()
  const issues: ExtractorResult['issues'] = []
  const summary: Record<string, number> = {
    flows: 0,
    steps: 0,
    screenLinks: 0,
    actionLinks: 0,
    caseVariants: 0,
    unknownMentions: 0,
    issues: 0,
  }
  for (const result of results) {
    for (const issue of result.issues) {
      issues.push({
        path: issue.path,
        ...(issue.line === undefined ? {} : { line: issue.line }),
        message: issue.message,
      })
    }
    for (const flow of result.flows) {
      const records = flowRecords(flow, vocabulary, extractor)
      summary.flows = (summary.flows ?? 0) + records.counts.flows
      summary.steps = (summary.steps ?? 0) + records.counts.steps
      summary.screenLinks = (summary.screenLinks ?? 0) + records.counts.screenLinks
      summary.actionLinks = (summary.actionLinks ?? 0) + records.counts.actionLinks
      summary.caseVariants = (summary.caseVariants ?? 0) + records.counts.caseVariants
      summary.unknownMentions = (summary.unknownMentions ?? 0) + records.counts.unknownMentions
      for (const node of records.nodes) {
        if (!nodes.has(node.id)) nodes.set(node.id, node)
      }
      for (const edge of records.edges) {
        if (!edges.has(edge.id)) edges.set(edge.id, edge)
      }
    }
  }
  summary.issues = issues.length
  return { nodes: [...nodes.values()], edges: [...edges.values()], issues, summary }
}

function runSourceFlows(input: ExtractorInput, sourceName: string): ExtractorResult {
  const vocabulary = readVocabulary(input.exportDir, sourceName)
  const mentions = mentionVocabulary(vocabulary)
  const results: ParseResult[] = []
  const mvp = readDocument(input.exportDir, sourceName, 'MVP.md')
  if (mvp !== null) results.push(parseMvpWalk(mvp, mentions))
  const prd = readDocument(input.exportDir, sourceName, 'docs/PRD.md')
  if (prd !== null) results.push(parsePrd(prd, mentions))
  for (const file of walkFiles(input.exportDir)) {
    if (!file.startsWith('docs/tickets/') || !file.endsWith('.md')) continue
    const document = readDocument(input.exportDir, sourceName, file)
    if (document !== null) results.push(parseTicketSpecs(document, mentions))
  }
  return aggregate(results, vocabulary, SOURCE_FLOWS_EXTRACTOR)
}

function runTargetFlows(input: ExtractorInput, targetName: string): ExtractorResult {
  // The target has no navigation or route-table vocabulary to link against,
  // so its steps keep their mentions verbatim and link to nothing: a link
  // would dangle, and an honest unknown beats an invented one.
  const vocabulary: FlowVocabulary = { screens: [], actions: [] }
  const results: ParseResult[] = []
  const todos = readDocument(input.exportDir, targetName, 'docs/engagement/todos.md')
  if (todos !== null) results.push(parseTodos(todos, NO_VOCABULARY))
  for (const file of walkFiles(input.exportDir)) {
    const inE2e = file.startsWith('e2e/') || file.includes('/e2e/')
    if (!inE2e || !/\.spec\.ts$/.test(file)) continue
    const document = readDocument(input.exportDir, targetName, file)
    if (document !== null) results.push(parseE2eTitles(document, NO_VOCABULARY))
  }
  return aggregate(results, vocabulary, TARGET_FLOWS_EXTRACTOR)
}

/** The source documented flows (MVP walk, PRD, ticket specs) for one settings name. */
export function createSourceFlowsExtractor(sourceName: string): Extractor {
  return {
    name: SOURCE_FLOWS_EXTRACTOR,
    repo: sourceName,
    kind: 'document',
    run: (input) => runSourceFlows(input, sourceName),
  }
}

/** The target documented flows (todos chains, e2e titles) for one settings name. */
export function createTargetFlowsExtractor(targetName: string): Extractor {
  return {
    name: TARGET_FLOWS_EXTRACTOR,
    repo: targetName,
    kind: 'document',
    run: (input) => runTargetFlows(input, targetName),
  }
}

export type { DocumentedFlow }
