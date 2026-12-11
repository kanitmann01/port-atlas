import type { Job, StatusReport } from '../api/types.ts'
import { Button } from '../shell/controls/Button.tsx'
import { exactCount } from '../shell/counts.ts'
import type { DestinationId } from '../shell/destination-ids.ts'
import { JobProgress } from '../shell/JobProgress.tsx'
import { StatePanel } from '../shell/StatePanel.tsx'

export interface EmptyAction {
  label: string
  kind: 'build' | 'navigate'
  /** For navigate: where the one action goes. */
  to?: DestinationId
}

export interface EmptyConfig {
  title: string
  body: string
  action?: EmptyAction
}

/**
 * The views allowed to show an empty state with no action, recorded as D10 in
 * docs/decisions.md: their content can only come from a part of the product
 * this build does not have yet. The list may only shrink: a view leaves it as
 * soon as it has a real action, and app.test.tsx fails if a listed view gains
 * one or an unlisted view has none.
 */
export const NO_ACTION_EXCEPTION: readonly DestinationId[] = [
  'items',
  'board',
  'checklist',
  'tickets',
]

/**
 * First-run states, shown only when no graph build exists: what goes there,
 * and exactly one primary action where a real one exists. A screen with
 * nothing to start today says what will live there instead, in one sentence
 * and with no dead button.
 */
export const FIRST_RUN: Record<DestinationId, EmptyConfig> = {
  overview: {
    title: 'No port data yet',
    body: 'Build the graph from both repositories to see how far the port is and what needs you.',
    action: { label: 'Build the graph', kind: 'build' },
  },
  items: {
    title: 'No port items yet',
    body: 'Items are the features of the port, each with its status and owner. They come from the graph of both repositories.',
  },
  board: {
    title: 'No cards yet',
    body: "Cards group the port's items by status, so you can see what is moving and what is stuck.",
  },
  map: {
    title: 'No graph yet',
    body: 'Build the graph from both repositories, then browse every file and symbol here.',
    action: { label: 'Build the graph', kind: 'build' },
  },
  flows: {
    title: 'No flows recorded',
    body: 'Flows show how a feature is used, step by step across both repositories.',
    action: { label: 'Build the graph', kind: 'build' },
  },
  checklist: {
    title: 'No checklist yet',
    body: 'The checklist holds the requirements the port must meet, each ticked with evidence.',
  },
  tickets: {
    title: 'No tickets synced',
    body: "Tickets trace the port's work to the GitHub issues and pull requests that ask for it.",
  },
  review: {
    title: 'Nothing to review',
    body: 'Proposed mappings pair each source node with the target node it may correspond to, for you to review.',
    action: { label: 'Build the graph', kind: 'build' },
  },
  runs: {
    title: 'No runs yet',
    body: 'A run starts when you build the graph; each run records what started it and its result.',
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
    body: 'The overview shows how far the port has come and what needs you.',
    action: { label: 'Open the Port map', kind: 'navigate', to: 'map' },
  },
  items: {
    title: 'No port items yet',
    body: 'The item registry is empty. Items are the features of the port, each with its status and owner, from the graph of both repositories.',
  },
  board: {
    title: 'No cards yet',
    body: "Cards group the port's items by status, so you can see what is moving and what is stuck.",
  },
  map: {
    title: 'The graph is empty',
    body: 'No nodes were loaded in this build. Rebuild the graph to read the repositories again.',
    action: { label: 'Rebuild the graph', kind: 'build' },
  },
  flows: {
    title: 'No flows recorded',
    body: 'Flows show how a feature is used, step by step across both repositories.',
    action: { label: 'Open the Port map', kind: 'navigate', to: 'map' },
  },
  checklist: {
    title: 'No checklist entries yet',
    body: 'The checklist holds the requirements the port must meet, each ticked with evidence.',
  },
  tickets: {
    title: 'No tickets synced',
    body: "Tickets trace the port's work to the GitHub issues and pull requests that ask for it.",
  },
  review: {
    title: 'Nothing to review',
    body: 'Proposed mappings pair each source node with the target node it may correspond to, for you to review.',
    action: { label: 'Open the Port map', kind: 'navigate', to: 'map' },
  },
  runs: {
    title: 'No runs listed yet',
    body: 'Runs list each job the console starts, with what started it and its result.',
    action: { label: 'Rebuild the graph', kind: 'build' },
  },
}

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
  onNavigate,
}: {
  screen: DestinationId
  status: StatusReport | null
  job: Job | null
  startBuild(): void
  onNavigate(destination: DestinationId): void
}) {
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
  }
  return (
    <StatePanel title={config.title} actions={primary}>
      {sentence === '' ? null : <p className="max-w-[52ch] text-body-sm text-text-2">{sentence}</p>}
      <p className="max-w-[52ch] text-body-sm text-muted">{config.body}</p>
      {job === null || built ? null : (
        <div className="mt-2 grid justify-items-center">
          <JobProgress job={job} onRetry={startBuild} />
        </div>
      )}
    </StatePanel>
  )
}
