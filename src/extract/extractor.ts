import type { Edge, Node } from '../shared/contracts.ts'
import type { Repo } from '../shared/ids.ts'

/** A registry adapter reads structured registries; a document parser reads prose. */
export type ExtractorKind = 'registry' | 'document'

/** Something an extractor could not read. Listed as a warning, never fatal. */
export interface ExtractorIssue {
  path: string
  line?: number
  message: string
}

export interface ExtractorInput {
  /** The exported tree of the pinned commit, never the live repository. */
  exportDir: string
  /** The pinned commit the export came from. */
  commit: string
}

export interface ExtractorResult {
  nodes: Node[]
  edges: Edge[]
  issues: ExtractorIssue[]
  /** Free-form counts for the build report, for example { screens: 12 }. */
  summary: Record<string, number>
}

/**
 * One registry or document extractor, registered in the build pipeline's
 * ordered list (REGISTERED_EXTRACTORS in src/core/build/build.ts). The build
 * runs each one on its repository's export after the substrate step and loads
 * the result through the graph store's integrity checks. A thrown error fails
 * the build; issues are only warnings.
 */
export interface Extractor {
  /** Recorded in each node's extractor field. */
  name: string
  /** The repository whose export this extractor reads. */
  repo: Repo
  kind: ExtractorKind
  run(input: ExtractorInput): Promise<ExtractorResult> | ExtractorResult
}
