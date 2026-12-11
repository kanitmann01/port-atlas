import type { JobRunner } from '../core/jobs/runner.ts'
import type { Workspace } from '../core/workspace/config.ts'
import type { SessionStore } from './session.ts'

/**
 * The status facts the console shows, as the server needs them. The CLI wires
 * it by wrapping statusReport (the server never imports the extract module).
 */
export interface RepositoryStatusView {
  name: string
  role: string
  path: string
  pinnedCommit: string | null
  head: string | null
  stale: boolean
  nodes: number
  edges: number
}

export interface BuildStatusView {
  id: string
  builtAt: string
  substrate: string
  substrateVersion?: string | undefined
}

export interface StatusView {
  workspace: string
  build: BuildStatusView | null
  stale: boolean
  /** Every node in the current build, whatever repository value it carries. */
  nodes: number
  repositories: RepositoryStatusView[]
}

/** What every resource registrar receives; later tickets extend it in one place. */
export interface ResourceContext {
  workspace: Workspace
  session: SessionStore
  jobs: JobRunner
  status: () => Promise<StatusView>
  version: string
  /** The folder the built console is served from. */
  consoleDir: string
  /** The environment builds and git reads run with. */
  env: NodeJS.ProcessEnv | undefined
  /** The port bound right now; 0 before the server listens. */
  port: () => number
}
