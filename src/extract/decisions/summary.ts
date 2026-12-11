/** Counts of what the decisions parser emitted, reported in the build summary. */
export interface DecisionsSummary extends Record<string, number> {
  decisionsLogNodes: number
  exceptionTableNodes: number
  docNodes: number
  documentedInEdges: number
  provenanceEdges: number
  commitEdges: number
  exceptionEdges: number
  unresolvedCitations: number
  ambiguousCitations: number
  uncheckedCitations: number
  proseOnlyComments: number
  resolvedCommits: number
  /** Every mention of an unresolved commit id. */
  unresolvedCommits: number
  /** The distinct unresolved commit ids among those mentions. */
  unresolvedCommitIds: number
  missingCommitFiles: number
  failedCommitListings: number
  unresolvedExceptionItems: number
  invalidFileIds: number
  issues: number
}

export function emptySummary(): DecisionsSummary {
  return {
    decisionsLogNodes: 0,
    exceptionTableNodes: 0,
    docNodes: 0,
    documentedInEdges: 0,
    provenanceEdges: 0,
    commitEdges: 0,
    exceptionEdges: 0,
    unresolvedCitations: 0,
    ambiguousCitations: 0,
    uncheckedCitations: 0,
    proseOnlyComments: 0,
    resolvedCommits: 0,
    unresolvedCommits: 0,
    unresolvedCommitIds: 0,
    missingCommitFiles: 0,
    failedCommitListings: 0,
    unresolvedExceptionItems: 0,
    invalidFileIds: 0,
    issues: 0,
  }
}
