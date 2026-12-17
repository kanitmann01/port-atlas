import type { Job } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { PendingDot } from './controls/PendingDot.tsx'

/** A job shows in the tray only after this long, so quick builds stay quiet. */
export const TRAY_THRESHOLD_MS = 30_000

/** The job if it is running long enough to need the tray, else null. */
export function trayJob(job: Job | null, now: number): Job | null {
  if (job === null) return null
  if (job.state !== 'queued' && job.state !== 'running') return null
  const started = Date.parse(job.startedAt ?? job.createdAt)
  if (Number.isNaN(started)) return null
  return now - started > TRAY_THRESHOLD_MS ? job : null
}

/** The long-job tray: the running job, its phase and a link to Runs. */
export function JobTray({
  job,
  now,
  onOpenRuns,
}: {
  job: Job | null
  now: number
  onOpenRuns(): void
}) {
  const tray = trayJob(job, now)
  if (tray === null) return null
  return (
    <Button variant="bare" onClick={onOpenRuns}>
      <PendingDot />
      <span className="max-w-[36ch] truncate">
        {tray.name}: {tray.phase ?? 'Waiting to start'}
        {tray.total === null ? '' : ` (${tray.done} of ${tray.total})`}
      </span>
    </Button>
  )
}
