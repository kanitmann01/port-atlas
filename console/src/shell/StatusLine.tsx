import type { Job } from '../api/types.ts'
import { Kbd } from './controls/Kbd.tsx'
import { PendingDot } from './controls/PendingDot.tsx'
import { Select } from './controls/Select.tsx'
import { DENSITIES, type Density } from './density.ts'

/** A job shows in the tray only after this long, so quick builds stay quiet. */
export const TRAY_THRESHOLD_MS = 30_000

export const DENSITY_LABELS: Record<Density, string> = {
  compact: 'Compact',
  default: 'Default',
  comfortable: 'Comfortable',
}

/** The job if it is running long enough to need the tray, else null. */
export function trayJob(job: Job | null, now: number): Job | null {
  if (job === null) return null
  if (job.state !== 'queued' && job.state !== 'running') return null
  const started = Date.parse(job.startedAt ?? job.createdAt)
  if (Number.isNaN(started)) return null
  return now - started > TRAY_THRESHOLD_MS ? job : null
}

/**
 * The status line: what the view reports, the long-job tray, the density
 * control and the help trigger.
 */
export function StatusLine({
  summary,
  job,
  now,
  density,
  onDensity,
  onHelp,
  onOpenRuns,
}: {
  summary: string
  job: Job | null
  now: number
  density: Density
  onDensity(density: Density): void
  onHelp(): void
  onOpenRuns(): void
}) {
  const tray = trayJob(job, now)
  return (
    <footer className="flex min-h-8 min-w-0 items-center gap-4 overflow-hidden border-t border-rule px-6 text-body-sm text-muted max-[1000px]:px-4">
      <span className="truncate">{summary}</span>
      <span className="grow" />
      {tray === null ? null : (
        <button
          type="button"
          onClick={onOpenRuns}
          className="inline-flex min-h-6 min-w-6 items-center gap-2 text-text-2 hover:text-text"
        >
          <PendingDot />
          <span className="max-w-[36ch] truncate">
            {tray.name}: {tray.phase ?? 'Waiting to start'}
          </span>
        </button>
      )}
      <Select
        label="Density"
        value={density}
        options={DENSITIES.map((tier) => ({ value: tier, label: DENSITY_LABELS[tier] }))}
        onChange={(value) => onDensity(value as Density)}
      />
      <button
        type="button"
        onClick={onHelp}
        aria-haspopup="dialog"
        className="inline-flex min-h-6 min-w-6 flex-none items-center gap-1.5 text-muted hover:text-text"
      >
        Keys <Kbd>?</Kbd>
      </button>
    </footer>
  )
}
