import { useId } from 'react'
import type { Job, StatusReport } from '../api/types.ts'
import { Button } from '../shell/controls/Button.tsx'
import { exactCount } from '../shell/counts.ts'
import type { DestinationId } from '../shell/destination-ids.ts'
import { JobProgress } from '../shell/JobProgress.tsx'
import { StatePanel } from '../shell/StatePanel.tsx'

export interface EmptyAction {
  label: string
  kind: 'build' | 'unavailable' | 'navigate'
  /** For navigate: where the one action goes. */
  to?: DestinationId
  /** Why an unavailable action cannot run yet, said plainly. */
  reason?: string
}

export interface EmptyConfig {
  title: string
  body: string
  action?: EmptyAction
}

/**
 * First-run states, shown only when no graph build exists: what goes there,
 * and exactly one primary action. The three capabilities that do not exist
 * yet render disabled with a reason, never as a dead button.
 */
export const FIRST_RUN: Record<DestinationId, EmptyConfig> = {
  overview: {
    title: 'No port data yet',
    body: 'Build the graph from both repositories to see how far the port is and what needs you.',
    action: { label: 'Build the graph', kind: 'build' },
  },
  items: {
    title: 'No port items yet',
    body: 'Items appear after feature mining, or when you add one by hand.',
    action: {
      label: 'Mine features',
      kind: 'unavailable',
      reason: 'Feature mining needs the swarm runner, which is not built yet.',
    },
  },
  board: {
    title: 'No cards yet',
    body: 'Cards appear when port items exist, grouped by their status.',
    action: {
      label: 'Mine features',
      kind: 'unavailable',
      reason: 'Feature mining needs the swarm runner, which is not built yet.',
    },
  },
  map: {
    title: 'No graph yet',
    body: 'Build the graph from both repositories, then browse every file and symbol here.',
    action: { label: 'Build the graph', kind: 'build' },
  },
  flows: {
    title: 'No flows recorded',
    body: 'Flows appear when steps link to port items.',
    action: { label: 'Build the graph', kind: 'build' },
  },
  checklist: {
    title: 'No checklist yet',
    body: 'The checklist holds the requirements agents tick with evidence.',
    action: {
      label: 'Add an entry',
      kind: 'unavailable',
      reason: 'The checklist store is not built yet.',
    },
  },
  tickets: {
    title: 'No tickets synced',
    body: 'Sync GitHub to bring in the issues and pull requests of the target repository.',
    action: {
      label: 'Sync GitHub',
      kind: 'unavailable',
      reason: 'GitHub sync is not built yet.',
    },
  },
  review: {
    title: 'Nothing to review',
    body: 'Proposed mappings appear here after a swarm run.',
    action: { label: 'Build the graph', kind: 'build' },
  },
  runs: {
    title: 'No runs yet',
    body: 'A run starts when you build the graph, sync tickets or map the port.',
    action: { label: 'Build the graph', kind: 'build' },
  },
}

/**
 * The states once a build exists. These screens are not first-run any more:
 * each says what it really has and what is still missing, with one action
 * only where an action is meaningful.
 */
export const BUILT_EMPTY: Record<DestinationId, EmptyConfig> = {
  overview: {
    title: 'The graph is built',
    body: 'The overview numbers arrive with the tracker.',
    action: { label: 'Open the Port map', kind: 'navigate', to: 'map' },
  },
  items: {
    title: 'No port items yet',
    body: 'The item registry is empty.',
    action: {
      label: 'Mine features',
      kind: 'unavailable',
      reason: 'Feature mining needs the swarm runner, which is not built yet.',
    },
  },
  board: {
    title: 'No cards yet',
    body: 'Cards appear when port items exist.',
    action: {
      label: 'Mine features',
      kind: 'unavailable',
      reason: 'Feature mining needs the swarm runner, which is not built yet.',
    },
  },
  map: {
    title: 'The graph is empty',
    body: 'No nodes were loaded in this build. Rebuild the graph to read the repositories again.',
    action: { label: 'Rebuild the graph', kind: 'build' },
  },
  flows: {
    title: 'No flows recorded',
    body: 'Flows arrive with cross-mapping, which is not built yet.',
    action: { label: 'Open the Port map', kind: 'navigate', to: 'map' },
  },
  checklist: {
    title: 'No checklist entries yet',
    body: 'The checklist holds the requirements agents tick with evidence.',
    action: {
      label: 'Add an entry',
      kind: 'unavailable',
      reason: 'The checklist store is not built yet.',
    },
  },
  tickets: {
    title: 'No tickets synced',
    body: 'Sync brings in the issues and pull requests of the target repository.',
    action: {
      label: 'Sync GitHub',
      kind: 'unavailable',
      reason: 'GitHub sync is not built yet.',
    },
  },
  review: {
    title: 'Nothing to review',
    body: 'Proposed mappings arrive with the swarm, which is not built yet.',
    action: { label: 'Open the Port map', kind: 'navigate', to: 'map' },
  },
  runs: {
    title: 'No runs listed yet',
    body: 'The Runs screen arrives with the swarm area. The build job is recorded in the database.',
  },
}

/** One sentence on the current build, from the status facts. */
export function buildSentence(status: StatusReport): string {
  if (status.build === null) return ''
  const pins = status.repositories
    .filter((repository) => repository.pinnedCommit !== null)
    .map((repository) => `${repository.name} at ${repository.pinnedCommit?.slice(0, 7)}`)
  const nodes = status.repositories.reduce((sum, repository) => sum + repository.nodes, 0)
  if (pins.length === 0) return `The graph was built at ${status.build.builtAt}.`
  return `The graph is built from ${pins.join(' and ')} (${exactCount(nodes)} nodes).`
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
  onNavigate,
}: {
  screen: DestinationId
  status: StatusReport | null
  job: Job | null
  startBuild(): void
  onNavigate(destination: DestinationId): void
}) {
  const reasonId = useId()
  const built = status !== null && status.build !== null
  const config = built ? BUILT_EMPTY[screen] : FIRST_RUN[screen]
  const action = config.action
  const sentence = built && status !== null ? buildSentence(status) : ''
  let primary = null
  if (action !== undefined && action.kind === 'build') {
    primary = (
      <Button variant="primary" onClick={startBuild}>
        {action.label}
      </Button>
    )
  } else if (action !== undefined && action.kind === 'navigate') {
    primary = (
      <Button
        variant="primary"
        onClick={() => {
          if (action.to !== undefined) onNavigate(action.to)
        }}
      >
        {action.label}
      </Button>
    )
  } else if (action !== undefined) {
    primary = (
      <Button variant="primary" disabled aria-describedby={reasonId}>
        {action.label}
      </Button>
    )
  }
  return (
    <StatePanel title={config.title} actions={primary}>
      {sentence === '' ? null : <p className="max-w-[52ch] text-body-sm text-text-2">{sentence}</p>}
      <p className="max-w-[52ch] text-body-sm text-muted">{config.body}</p>
      {action?.kind === 'unavailable' ? (
        <p id={reasonId} className="max-w-[52ch] text-body-sm text-muted">
          {action.reason}
        </p>
      ) : null}
      {job === null || built ? null : (
        <div className="mt-2 grid justify-items-center">
          <JobProgress job={job} onRetry={startBuild} />
        </div>
      )}
    </StatePanel>
  )
}
