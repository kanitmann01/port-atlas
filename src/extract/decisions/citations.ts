import type { Edge } from '../../shared/contracts.ts'
import { SOURCE_REPOSITORY, TARGET_REPOSITORY } from '../../shared/repos.ts'
import type { ExtractorIssue } from '../extractor.ts'
import type { Citation } from './provenance.ts'
import { provenanceCitations } from './provenance.ts'
import type { DecisionsSummary } from './summary.ts'
import type { ExportTree, Resolution } from './tree.ts'
import { fileNodeId, resolveCitation } from './tree.ts'

/** Edges for provenance comments; a citation that cannot be checked is an issue. */
export function provenanceEdges(
  exportDir: string,
  targetTree: ExportTree,
  sourceTree: ExportTree | null,
  issues: ExtractorIssue[],
  summary: DecisionsSummary,
  sourceName: string = SOURCE_REPOSITORY,
  targetName: string = TARGET_REPOSITORY,
): Edge[] {
  const { citations, pathless } = provenanceCitations(exportDir, targetTree.files)
  for (const comment of pathless) {
    issues.push({
      path: comment.file,
      line: comment.line,
      message: 'Provenance comment cites no path',
    })
    summary.proseOnlyComments += 1
  }
  if (sourceTree === null) {
    for (const citation of citations) {
      issues.push({
        path: citation.file,
        line: citation.line,
        message: `Cannot check citation target without a source export: ${citation.token}`,
      })
      summary.uncheckedCitations += 1
    }
    return []
  }
  return citations.flatMap((citation) =>
    citationEdges(citation, sourceTree, issues, summary, sourceName, targetName),
  )
}

/** Resolve one citation into edges; a problem becomes an issue, never an edge. */
function citationEdges(
  citation: Citation,
  sourceTree: ExportTree,
  issues: ExtractorIssue[],
  summary: DecisionsSummary,
  sourceName: string,
  targetName: string,
): Edge[] {
  const resolution = resolveCitation(citation.token, sourceTree)
  if (resolution.kind !== 'resolved') {
    recordCitationProblem(citation, resolution, issues, summary)
    return []
  }
  const sourceId = fileNodeId(targetName, citation.file)
  if (sourceId === null) {
    recordInvalidFileId(citation.file, citation.file, citation.line, issues, summary)
    return []
  }
  return resolution.files.flatMap((target) =>
    referenceEdge(citation, sourceId, target, issues, summary, sourceName),
  )
}

function recordCitationProblem(
  citation: Citation,
  resolution: Resolution,
  issues: ExtractorIssue[],
  summary: DecisionsSummary,
): void {
  if (resolution.kind === 'ambiguous') {
    issues.push({
      path: citation.file,
      line: citation.line,
      message: `Citation target is ambiguous in the source export: ${citation.token} (${resolution.count} matches)`,
    })
    summary.ambiguousCitations += 1
    return
  }
  issues.push({
    path: citation.file,
    line: citation.line,
    message: `Citation target not found in the source export: ${citation.token}`,
  })
  summary.unresolvedCitations += 1
}

function recordInvalidFileId(
  path: string,
  file: string,
  line: number,
  issues: ExtractorIssue[],
  summary: DecisionsSummary,
): void {
  issues.push({ path, line, message: `File path cannot form a node id: ${file}` })
  summary.invalidFileIds += 1
}

function referenceEdge(
  citation: Citation,
  sourceId: string,
  target: string,
  issues: ExtractorIssue[],
  summary: DecisionsSummary,
  sourceName: string,
): Edge[] {
  const targetId = fileNodeId(sourceName, target)
  if (targetId === null) {
    recordInvalidFileId(citation.file, target, citation.line, issues, summary)
    return []
  }
  return [
    {
      id: `references|${sourceId}|${targetId}`,
      source: sourceId,
      target: targetId,
      relation: 'references',
      props: { citation: `${citation.file}:${citation.line}`, token: citation.token },
      provenance: 'parsed',
    },
  ]
}
