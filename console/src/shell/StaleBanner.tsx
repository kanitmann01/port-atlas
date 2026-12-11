import type { Job, StatusReport } from '../api/types.ts'
import { Button } from './controls/Button.tsx'
import { Icon } from './controls/Icon.tsx'
import { JobProgress, shortCommit } from './JobProgress.tsx'

/**
 * The stale banner, in the shell so it shows on every screen: the built commit
 * against the current one per stale repository, and the rebuild in place,
 * with its pending dot, its real progress, its result or its inline error.
 */
export function StaleBanner({
  status,
  job,
  onRebuild,
}: {
  status: StatusReport
  job: Job | null
  onRebuild(): void
}) {
  if (status.build === null || !status.stale) return null
  const stale = status.repositories.filter((repository) => repository.stale)
  const detail = stale
    .map(
      (repository) =>
        `${repository.name} built ${shortCommit(repository.pinnedCommit)}, now ${shortCommit(repository.head)}`,
    )
    .join('. ')
  const rebuilding = job !== null && (job.state === 'queued' || job.state === 'running')
  return (
    <section
      aria-label="Stale graph"
      className="mb-4 flex flex-wrap items-start gap-3 rounded-card border border-rule-strong bg-surface-2 px-3.5 py-2"
    >
      <Icon name="alert" className="mt-1 text-text" />
      <div className="min-w-[16rem] grow">
        <p className="text-body text-text">The graph is stale.</p>
        <p className="text-body-sm break-words text-muted">{detail}</p>
        {job === null ? null : (
          <div className="mt-1.5">
            <JobProgress job={job} onRetry={onRebuild} />
          </div>
        )}
      </div>
      {rebuilding ? null : (
        <Button onClick={onRebuild} className="mt-1">
          Rebuild graph
        </Button>
      )}
    </section>
  )
}
