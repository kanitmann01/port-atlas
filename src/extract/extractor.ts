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

/**
 * Read-only git plumbing for one repository. It only ever reads: every method
 * runs a fixed read-only command on a revision passed as a value, never an
 * option, so no argument can make it write.
 */
export interface GitCapability {
  /** The full id of the commit `rev` names, or null when it does not exist. */
  resolveCommit(rev: string): Promise<string | null>
  /** The files a commit changed, measured against its first parent. */
  touchedFiles(commit: string): Promise<string[]>
}

export interface ExtractorInput {
  /** The exported tree of the pinned commit, never the live repository. */
  exportDir: string
  /** The pinned commit the export came from. */
  commit: string
  /** Every export of the build, by repository name. */
  exports?: Readonly<Record<string, string>> | undefined
  /** Read-only git plumbing, by repository name. It never writes. */
  git?: Readonly<Record<string, GitCapability>> | undefined
  /** The settings name of the source repository; defaults to the built-in. */
  sourceName?: string | undefined
  /** The settings name of the target repository; defaults to the built-in. */
  targetName?: string | undefined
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
 * ordered list (REGISTERED_EXTRACTORS in src/extract/build.ts). The build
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
