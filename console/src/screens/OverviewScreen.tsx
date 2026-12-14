import { useId } from 'react'
import { Button } from '../kit/Button.tsx'
import { ErrorPanel } from '../kit/ErrorPanel.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { JobProgress } from '../shell/JobProgress.tsx'
import type { ScreenProps } from '../shell/screen-props.ts'
import { OverviewBrowser } from './OverviewBrowser.tsx'

/**
 * What fills each dashboard slot, said in the first-run state before any
 * build exists (ticket 103): each slot names its real source, and the
 * one action is the shared build. Slots are plain text here, so the
 * build stays the only button on screen.
 */
const SLOT_SOURCES: Array<{ slot: string; source: string }> = [
  {
    slot: 'Lifecycle status counts',
    source:
      'fill from the registry items after the graph is built, engine-derived without synced ticket facts.',
  },
  {
    slot: 'Board column counts',
    source: 'fill from the derived board columns once items, queue, proof and criteria exist.',
  },
  {
    slot: 'Queue state counts',
    source: 'fill when items are queued on Items, by queue state and readiness.',
  },
  {
    slot: 'Checklist entry status',
    source: 'fills as checklist entries are added and ticked with recorded proof.',
  },
  {
    slot: 'Job state counts',
    source: 'fill when jobs run; the first build is the first job in the history.',
  },
  {
    slot: 'Synced tickets',
    source:
      'fill only after atlas sync fills the ticket store; the Tickets screen names that step, and until then no ticket number is shown.',
  },
  {
    slot: 'Proposal decision counts',
    source: 'fill when swarm proposals land in the review queue.',
  },
  {
    slot: 'Graph nodes',
    source: 'fill with the first graph build, counted over the current build.',
  },
  {
    slot: 'Scope chart',
    source:
      'fills from recorded queue, criteria and board events over leaf items once the event log has history.',
  },
  {
    slot: 'Burn chart',
    source:
      'fills from recorded swarm and porting run events once a run reports token usage; cost only, never proof of completion.',
  },
  {
    slot: 'Flows',
    source:
      'still has no count source in /api/counts, so its tile stays honestly absent even after a build.',
  },
]

function OverviewFirstRun(props: ScreenProps) {
  const { job, startBuild } = props
  const headingId = useId()
  return (
    <div className="px-6 py-5 max-[1000px]:px-4">
      <section
        aria-labelledby={headingId}
        className="grid justify-items-center gap-3 rounded-card border border-dashed border-rule-strong p-8 text-center"
      >
        <h2 id={headingId} className="text-title font-semibold text-text">
          No port data yet
        </h2>
        <p className="max-w-[62ch] text-body-sm text-muted">
          Build the graph from both repositories. Each count below fills from its own source after
          that; until a source has data its tile says so instead of showing an invented number.
        </p>
        <ul className="grid max-w-[62ch] gap-1.5 text-left">
          {SLOT_SOURCES.map(({ slot, source }) => (
            <li key={slot} className="text-body-sm text-muted">
              <span className="font-semibold text-text-2">{slot}:</span> {source}
            </li>
          ))}
        </ul>
        {job === null ? null : (
          <div className="mt-1 grid justify-items-center">
            <JobProgress job={job} onRetry={startBuild} />
          </div>
        )}
        <Button variant="primary" onClick={startBuild}>
          Build the graph
        </Button>
      </section>
    </div>
  )
}

/**
 * The overview destination (ticket 103): the workspace status gate, the
 * first-run state naming what fills each slot when no build exists, or
 * the real dashboard over the extended counts route once there is one.
 * The no-results condition does not apply (a dashboard has no search or
 * filter to come up empty) and refused does not apply (it writes
 * nothing), so neither state is designed here.
 */
export function OverviewScreen(props: ScreenProps) {
  const { status, statusError, onRetryStatus } = props
  if (status === null) {
    return (
      <div className="px-6 py-5 max-[1000px]:px-4">
        {statusError === null ? (
          <Skeleton rows={10} label="Loading the workspace status" />
        ) : (
          <ErrorPanel
            error={statusError}
            onRetry={onRetryStatus}
            title="The workspace status did not load"
          />
        )}
      </div>
    )
  }
  if (status.build === null) return <OverviewFirstRun {...props} />
  return <OverviewBrowser {...props} />
}
