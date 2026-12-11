import type { Job } from '../api/types.ts'
import { Button } from './controls/Button.tsx'
import { PendingDot } from './controls/PendingDot.tsx'

function shortCommit(commit: string | null): string {
  return commit === null ? 'unknown' : commit.slice(0, 7)
}

export { shortCommit }

/**
 * The one job line, shared by the stale banner and the first-run states:
 * a pending dot with the phase and its real total while the job runs, the
 * error anatomy with Retry loading when it failed, the result when it ended.
 */
export function JobProgress({ job, onRetry }: { job: Job; onRetry(): void }) {
  if (job.state === 'queued' || job.state === 'running') {
    return (
      <p role="status" className="flex flex-wrap items-center gap-2 text-body-sm text-text-2">
        <PendingDot />
        <span>
          Building the graph: {job.phase ?? 'Waiting to start'}
          {job.total === null ? null : ` (${job.done} of ${job.total})`}
        </span>
      </p>
    )
  }
  if (job.state === 'failed') {
    const error = job.error
    return (
      <div className="grid justify-items-start gap-1 text-left">
        <p className="flex flex-wrap items-center gap-2 text-body-sm font-medium text-text">
          The build failed
          <span className="font-mono text-caption text-text-2">
            {error?.code ?? 'ATLAS_INTERNAL'}
          </span>
        </p>
        <p className="max-w-[60ch] text-body-sm text-text-2">
          {error?.message ?? 'Unknown failure'}
        </p>
        {error?.why === undefined ? null : (
          <p className="max-w-[60ch] text-body-sm text-muted">Why: {error.why}</p>
        )}
        {error?.fix === undefined ? null : (
          <p className="max-w-[60ch] text-body-sm text-muted">What to do: {error.fix}</p>
        )}
        <p className="max-w-[60ch] text-body-sm text-muted">
          Preserved: {job.preserved ?? error?.preserved ?? 'nothing was reported as preserved'}
        </p>
        <Button className="mt-1" onClick={onRetry}>
          Retry loading
        </Button>
      </div>
    )
  }
  if (job.state === 'succeeded') {
    return <p className="text-body-sm text-text-2">Build finished: {job.phase ?? 'done'}</p>
  }
  return (
    <p className="text-body-sm text-text-2">
      Build {job.state}: {job.phase ?? 'no phase recorded'}
    </p>
  )
}
