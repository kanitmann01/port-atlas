import type { Job } from '../api/types.ts'
import { Button } from '../kit/Button.tsx'
import { Select } from '../kit/Select.tsx'
import { Kbd } from './controls/Kbd.tsx'
import { DENSITIES, type Density } from './density.ts'
import { JobTray } from './JobTray.tsx'

export const DENSITY_LABELS: Record<Density, string> = {
  compact: 'Compact',
  default: 'Default',
  comfortable: 'Comfortable',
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
  return (
    <footer className="flex min-h-8 min-w-0 items-center gap-4 overflow-hidden border-t border-rule px-6 text-body-sm text-muted max-[1000px]:px-4">
      <span className="truncate" aria-live="polite">
        {summary}
      </span>
      <span className="grow" />
      <JobTray job={job} now={now} onOpenRuns={onOpenRuns} />
      <Select
        label="Density"
        value={density}
        options={DENSITIES.map((tier) => ({ value: tier, label: DENSITY_LABELS[tier] }))}
        onChange={(value) => onDensity(value as Density)}
      />
      <Button variant="bareMuted" onClick={onHelp} aria-haspopup="dialog" className="flex-none">
        Keys <Kbd>?</Kbd>
      </Button>
    </footer>
  )
}
