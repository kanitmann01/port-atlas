import type { Job, StatusReport } from '../api/types.ts'
import { FirstRunEmptyState } from '../kit/FirstRunEmptyState.tsx'
import { exactCount } from '../shell/counts.ts'
import type { DestinationId } from '../shell/destination-ids.ts'
import { JobProgress } from '../shell/JobProgress.tsx'
import { BUILT_EMPTY, FIRST_RUN } from './first-run-states.ts'

/**
 * One sentence on the current build, from the status facts. The node total is
 * the server's (it counts every repository group, shared evidence included),
 * so this sentence and `atlas status` never disagree.
 */
export function buildSentence(status: StatusReport): string {
  if (status.build === null) return ''
  const pins = status.repositories
    .filter((repository) => repository.pinnedCommit !== null)
    .map((repository) => `${repository.name} at ${repository.pinnedCommit?.slice(0, 7)}`)
  const nodes = status.nodes
  if (pins.length === 0) return `The graph was built at ${status.build.builtAt}.`
  const shared = status.shared.nodes
  const sharedWords = shared === 0 ? '' : `, ${exactCount(shared)} of them shared evidence`
  return `The graph is built from ${pins.join(' and ')} (${exactCount(nodes)} nodes${sharedWords}).`
}

/**
 * The state of a destination that has no content of its own: first-run when
 * no build exists, the built-but-empty state otherwise. Build actions share
 * the shell's build job, so their progress shows right here.
 */
export function FirstRunScreen({
  screen,
  status,
  job,
  startBuild,
  startSync,
  onNavigate,
}: {
  screen: DestinationId
  status: StatusReport | null
  job: Job | null
  startBuild(): void
  /** The sync start for the tickets action (ticket #15); only tickets wires it. */
  startSync?: (() => void) | undefined
  onNavigate(destination: DestinationId): void
}) {
  const built = status !== null && status.build !== null
  const config = built ? BUILT_EMPTY[screen] : FIRST_RUN[screen]
  const action = config.action
  const sentence = built && status !== null ? buildSentence(status) : ''
  const onClick =
    action?.kind === 'build'
      ? startBuild
      : action?.kind === 'navigate'
        ? () => {
            if (action.to !== undefined) onNavigate(action.to)
          }
        : action?.kind === 'sync'
          ? startSync
          : undefined
  return (
    <FirstRunEmptyState
      title={config.title}
      description={config.body}
      sentence={sentence === '' ? undefined : sentence}
      action={action === undefined ? undefined : { label: action.label, onClick }}
      job={
        job === null || built ? undefined : (
          <JobProgress
            job={job}
            onRetry={(action?.kind === 'sync' ? startSync : startBuild) ?? startBuild}
          />
        )
      }
    />
  )
}
