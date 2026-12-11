import type { StatusReport } from '../api/types.ts'
import { shortCommit } from './JobProgress.tsx'

/** The banner belongs on screen only once a build exists and the graph is stale. */
export function shouldShowStaleBanner(status: StatusReport): boolean {
  return status.build !== null && status.stale
}

/** One sentence per stale repository: what it was built from, and what it is now. */
export function staleDetail(status: StatusReport): string {
  return status.repositories
    .filter((repository) => repository.stale)
    .map(
      (repository) =>
        `${repository.name} built ${shortCommit(repository.pinnedCommit)}, now ${shortCommit(repository.head)}`,
    )
    .join('. ')
}
