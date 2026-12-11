import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { BuildRecord, RepoCounts } from '../core/graph/store.ts'
import {
  DB_FILE,
  type RepositoryRole,
  repositoryPath,
  type Workspace,
} from '../core/workspace/config.ts'
import type { SubstrateName } from '../shared/contracts.ts'
import { openWorkspaceStore, pinnedCommit } from './build.ts'
import { gitHead } from './git.ts'

export interface StatusOptions {
  env?: NodeJS.ProcessEnv | undefined
}

export interface RepositoryStatus {
  name: string
  role: RepositoryRole
  path: string
  pinnedCommit: string | null
  /** The repository's live HEAD, null when it cannot be read. */
  head: string | null
  stale: boolean
  nodes: number
  edges: number
  /** Node and edge counts by extractor name for this repository. */
  byExtractor: Record<string, RepoCounts>
  /** Of the counts above, the rows that came only from an import. */
  importedNodes: number
  importedEdges: number
}

/** The shared repository value: evidence about both sides of the port. */
export interface SharedStatus {
  nodes: number
  edges: number
  byExtractor: Record<string, RepoCounts>
}

export interface StatusReport {
  workspace: string
  build: {
    id: string
    builtAt: string
    substrate: SubstrateName
    substrateVersion?: string
  } | null
  stale: boolean
  /** Every node in the current build, whatever repository value it carries. */
  nodes: number
  repositories: RepositoryStatus[]
  shared: SharedStatus
  /** The whole graph, counted once so every reader counts the same. */
  totals: { nodes: number; edges: number }
}

/**
 * Sum every repository group, shared included, so no node vanishes from a
 * total. The single place a graph total is counted, for the CLI and the
 * console's build sentence alike.
 */
export function graphTotals(counts: Record<string, RepoCounts>): { nodes: number; edges: number } {
  let nodes = 0
  let edges = 0
  for (const group of Object.values(counts)) {
    nodes += group.nodes
    edges += group.edges
  }
  return { nodes, edges }
}

/** The build facts the console and the CLI show, or null when nothing was built. */
function statusBuild(build: BuildRecord | null): StatusReport['build'] {
  if (build === null) return null
  return {
    id: build.id,
    builtAt: build.metadata.builtAt,
    substrate: build.metadata.substrate,
    ...(build.metadata.substrateVersion === undefined
      ? {}
      : { substrateVersion: build.metadata.substrateVersion }),
  }
}

/**
 * Compare the current build's pins with each repository's live HEAD and count
 * the graph per repository. Stale means no build, a repository that cannot be
 * read, or a pin that no longer matches HEAD.
 */
export async function statusReport(
  workspace: Workspace,
  options: StatusOptions = {},
): Promise<StatusReport> {
  const dbPath = join(workspace.cacheDir, DB_FILE)
  const store = existsSync(dbPath) ? openWorkspaceStore(workspace) : null
  try {
    const build = store?.currentBuild() ?? null
    const counts = store !== null && build !== null ? store.countsByRepo() : {}
    const extractorCounts = store !== null && build !== null ? store.countsByExtractor() : {}
    const imported = store !== null && build !== null ? store.importedCountsByRepo() : {}
    const repositories: RepositoryStatus[] = []
    for (const repository of workspace.config.repositories) {
      const path = repositoryPath(workspace, repository)
      const pinned = build === null ? null : pinnedCommit(build.metadata, repository.name)
      let head: string | null = null
      try {
        head = await gitHead(path, { env: options.env })
      } catch {
        head = null
      }
      const repoCounts = counts[repository.name] ?? { nodes: 0, edges: 0 }
      const importCounts = imported[repository.name] ?? { importedNodes: 0, importedEdges: 0 }
      repositories.push({
        name: repository.name,
        role: repository.role,
        path,
        pinnedCommit: pinned,
        head,
        stale: pinned === null || head === null || pinned !== head,
        nodes: repoCounts.nodes,
        edges: repoCounts.edges,
        byExtractor: extractorCounts[repository.name] ?? {},
        importedNodes: importCounts.importedNodes,
        importedEdges: importCounts.importedEdges,
      })
    }
    const buildSummary = statusBuild(build)
    const sharedCounts = counts.shared ?? { nodes: 0, edges: 0 }
    const totals = graphTotals(counts)
    return {
      workspace: workspace.root,
      build: buildSummary,
      stale: build === null || repositories.some((repository) => repository.stale),
      // The graph's node total has one source: the shared counting function.
      nodes: totals.nodes,
      repositories,
      shared: {
        nodes: sharedCounts.nodes,
        edges: sharedCounts.edges,
        byExtractor: extractorCounts.shared ?? {},
      },
      totals,
    }
  } finally {
    store?.close()
  }
}
