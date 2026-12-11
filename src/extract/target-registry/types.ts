import type { Edge, Node } from '../../shared/contracts.ts'

/** What the target registry adapter reads and where it reads it from. */
export interface TargetRegistryInput {
  /** Root of the pinned nexuus-bot export. Nothing outside it is opened. */
  exportDir: string
  /** The pinned commit, recorded by the build record rather than per node. */
  commit: string
}

/** One file the adapter could not read fully; parsing continues elsewhere. */
export interface TargetRegistryIssue {
  /** Path relative to the export root, with forward slashes. */
  path: string
  line?: number
  message: string
}

export interface TargetRegistryOutput {
  nodes: Node[]
  edges: Edge[]
  issues: TargetRegistryIssue[]
  summary: Record<string, number>
}
