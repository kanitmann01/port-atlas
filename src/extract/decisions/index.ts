import type { Edge, Node } from '../../shared/contracts.ts'
import { SOURCE_REPOSITORY, TARGET_REPOSITORY } from '../../shared/repos.ts'
import type { Extractor, ExtractorInput, ExtractorIssue, ExtractorResult } from '../extractor.ts'
import { provenanceEdges } from './citations.ts'
import { commitEdges } from './commits.ts'
import {
  DECISIONS_DOC,
  DECISIONS_EXTRACTOR,
  docNode,
  documentedInEdges,
  EXCEPTIONS_DOC,
  readDocument,
} from './common.ts'
import { decisionLogNodes } from './decisions-log.ts'
import { exceptionCodeEdges, exceptionTableEntries } from './exceptions.ts'
import type { DecisionsSummary } from './summary.ts'
import { emptySummary } from './summary.ts'
import type { ExportTree } from './tree.ts'
import { listTree } from './tree.ts'

/**
 * The decisions parser as the build registers it. It reads the target
 * repository's export; its Decision and Doc nodes live under shared.
 */
/** The decisions extractor for one settings-named pair. */
export function createDecisionsExtractor(sourceName: string, targetName: string): Extractor {
  return {
    name: DECISIONS_EXTRACTOR,
    repo: targetName,
    kind: 'document',
    run: (input: ExtractorInput) => extractDecisions({ ...input, sourceName, targetName }),
  }
}

/** The decisions extractor for the built-in pair. */
export const decisionsExtractor: Extractor = createDecisionsExtractor(
  SOURCE_REPOSITORY,
  TARGET_REPOSITORY,
)

interface Run {
  input: ExtractorInput
  sourceName: string
  targetName: string
  targetTree: ExportTree
  sourceTree: ExportTree | null
  issues: ExtractorIssue[]
  nodes: Node[]
  edges: Edge[]
  summary: DecisionsSummary
}

/**
 * Parse the port's written decisions (the decisions log, the exception table)
 * and the provenance comments in target files into graph nodes and edges.
 *
 * File content is read only from the export directories. Commit ids are read
 * only through the read-only git capability of the input. One bad input
 * becomes an issue; it never throws.
 */
export async function extractDecisions(input: ExtractorInput): Promise<ExtractorResult> {
  const sourceName = input.sourceName ?? SOURCE_REPOSITORY
  const targetName = input.targetName ?? TARGET_REPOSITORY
  const sourceExportDir = input.exports?.[sourceName]
  const run: Run = {
    input,
    sourceName,
    targetName,
    targetTree: listTree(input.exportDir),
    sourceTree: sourceExportDir === undefined ? null : listTree(sourceExportDir),
    issues: [],
    nodes: [],
    edges: [],
    summary: emptySummary(),
  }
  const decisionsLog = readDocument(input.exportDir, DECISIONS_DOC, 'Decisions log', run.issues)
  if (decisionsLog !== null) await addDecisionsLog(decisionsLog, run)
  const exceptions = readDocument(input.exportDir, EXCEPTIONS_DOC, 'Exception table', run.issues)
  if (exceptions !== null) addExceptionTable(exceptions, run)
  addProvenance(run)
  return finish(run)
}

async function addDecisionsLog(text: string, run: Run): Promise<void> {
  const decisions = decisionLogNodes(text, run.input.commit, run.issues)
  run.nodes.push(
    docNode(DECISIONS_DOC, 'Decisions log', 'decisions_log', run.targetName),
    ...decisions,
  )
  run.edges.push(...documentedInEdges(decisions, DECISIONS_DOC, run.targetName))
  const commits = dedupeById(
    await commitEdges(
      decisions,
      run.input,
      run.targetTree,
      run.sourceTree,
      run.issues,
      run.summary,
    ),
  )
  run.edges.push(...commits)
  run.summary.commitEdges = commits.length
}

function addExceptionTable(text: string, run: Run): void {
  const entries = exceptionTableEntries(text, run.input.commit, run.issues)
  const exceptions = entries.map((entry) => entry.node)
  run.nodes.push(
    docNode(EXCEPTIONS_DOC, 'Face port exceptions', 'exception_table', run.targetName),
    ...exceptions,
  )
  run.edges.push(...documentedInEdges(exceptions, EXCEPTIONS_DOC, run.targetName))
  const exempted = dedupeById(
    exceptionCodeEdges(
      entries,
      run.sourceTree,
      run.targetTree,
      run.issues,
      run.summary,
      run.sourceName,
      run.targetName,
    ),
  )
  run.edges.push(...exempted)
  run.summary.exceptionEdges = exempted.length
}

function addProvenance(run: Run): void {
  run.edges.push(
    ...provenanceEdges(
      run.input.exportDir,
      run.targetTree,
      run.sourceTree,
      run.issues,
      run.summary,
      run.sourceName,
      run.targetName,
    ),
  )
}

function finish(run: Run): ExtractorResult {
  const nodes = dedupeById(run.nodes)
  const edges = dedupeById(run.edges)
  nodes.sort(byId)
  edges.sort(byId)
  countEmitted(run.summary, nodes, edges)
  run.summary.issues = run.issues.length
  return { nodes, edges, issues: run.issues, summary: run.summary }
}

/** Counts describe what is emitted: the deduplicated arrays, never the pushes. */
function countEmitted(
  summary: DecisionsSummary,
  nodes: readonly Node[],
  edges: readonly Edge[],
): void {
  summary.decisionsLogNodes = nodes.filter(
    (node) => node.kind === 'Decision' && node.props.source === 'decisions_log',
  ).length
  summary.exceptionTableNodes = nodes.filter(
    (node) => node.kind === 'Decision' && node.props.source === 'exception_table',
  ).length
  summary.docNodes = nodes.filter((node) => node.kind === 'Doc').length
  summary.documentedInEdges = edges.filter((edge) => edge.relation === 'documented_in').length
  summary.provenanceEdges = edges.filter((edge) => edge.relation === 'references').length
}

function byId(left: { id: string }, right: { id: string }): number {
  if (left.id < right.id) return -1
  return left.id > right.id ? 1 : 0
}

/** Edge ids are unique in a build, so a repeated fact keeps its first record. */
function dedupeById<T extends { id: string }>(items: readonly T[]): T[] {
  const seen = new Map<string, T>()
  for (const item of items) if (!seen.has(item.id)) seen.set(item.id, item)
  return [...seen.values()]
}
