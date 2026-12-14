import type { DestinationId } from '../shell/destination-ids.ts'

export interface EmptyAction {
  label: string
  kind: 'build' | 'navigate' | 'sync'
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
export const NO_ACTION_EXCEPTION: readonly DestinationId[] = []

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
    action: { label: 'Build the graph', kind: 'build' },
  },
  board: {
    title: 'No cards yet',
    body: 'Cards appear when port items exist. Build the graph to mine them, then see what is moving and what is stuck.',
    action: { label: 'Build the graph', kind: 'build' },
  },
  map: {
    title: 'No graph yet',
    body: 'Build the graph from both repositories, then browse every file and symbol here.',
    action: { label: 'Build the graph', kind: 'build' },
  },
  features: {
    title: 'No discovered features yet',
    body: 'Features are what mining finds in the source. Build the graph, run mining, then accept what is right in Review and browse it here. Building needs the substrate tool named in the README Requirements (graphify by default) on PATH.',
    action: { label: 'Build the graph', kind: 'build' },
  },
  flows: {
    title: 'No flows recorded',
    body: 'Flows show how a feature is used, step by step across both repositories.',
    action: { label: 'Build the graph', kind: 'build' },
  },
  checklist: {
    title: 'No checklist entries yet',
    body: 'Entries are added here and ticked by agents with recorded proof.',
    action: { label: 'Add an entry', kind: 'navigate', to: 'checklist' },
  },
  tickets: {
    title: 'No tickets synced',
    body: "Tickets trace the port's work to the GitHub issues and pull requests that ask for it.",
    action: { label: 'Sync GitHub', kind: 'sync' },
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
    body: 'No port items exist yet, and building or rebuilding the graph does not create them. Create one item per Tier 0 capability of the source repository.',
    action: { label: 'Create items from Tier 0 capabilities', kind: 'navigate', to: 'items' },
  },
  board: {
    title: 'No cards yet',
    body: 'Cards appear when port items exist. No port items exist yet, and building or rebuilding the graph does not create them. Seed items from Tier 0 capabilities on the Items screen.',
    action: { label: 'Open Items', kind: 'navigate', to: 'items' },
  },
  map: {
    title: 'The graph is empty',
    body: 'No nodes were loaded in this build. Rebuild the graph to read the repositories again.',
    action: { label: 'Rebuild the graph', kind: 'build' },
  },
  features: {
    title: 'No discovered features yet',
    body: 'No mined entry has been accepted yet. Accept one in Review and it is recorded here, ready to select as what moves.',
    action: { label: 'Open Review', kind: 'navigate', to: 'review' },
  },
  flows: {
    title: 'Flows, step by step',
    body: 'Flows show how a feature is used, step by step across both repositories. When the graph has them, open the Port map to read them.',
    action: { label: 'Open the Port map', kind: 'navigate', to: 'map' },
  },
  checklist: {
    title: 'No checklist entries yet',
    body: 'Entries are added here and ticked by agents with recorded proof.',
    action: { label: 'Add an entry', kind: 'navigate', to: 'checklist' },
  },
  tickets: {
    title: 'No tickets synced',
    body: "Tickets trace the port's work to the GitHub issues and pull requests that ask for it.",
    action: { label: 'Sync GitHub', kind: 'sync' },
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
