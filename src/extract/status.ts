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
      })
    }
    const buildSummary = statusBuild(build)
    return {
      workspace: workspace.root,
      build: buildSummary,
      stale: build === null || repositories.some((repository) => repository.stale),
      nodes: store !== null && build !== null ? store.stats().nodes.total : 0,
      repositories,
    }
  } finally {
    store?.close()
  }
}
