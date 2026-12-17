import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { criteriaGate } from '../core/criteria/gate.ts'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import { buildJobSheet } from '../core/queue/job-sheet.ts'
import { type QueueBlocker, queueBlockers } from '../core/queue/ordering.ts'
import { queueView } from '../core/queue/store.ts'
import { loadPortItems, requirePortItem } from '../core/registry/items.ts'
import { DB_FILE, repositoryByRole, type Workspace } from '../core/workspace/config.ts'
import type { CriterionEntry, JobSheet, PortItem } from '../shared/contracts.ts'
import { openTrackerStore } from './sync.ts'
import { parseMarkers, portAtlasMarker } from './tickets.ts'

/**
 * Issue creation and linking previews (ticket #27, realigned 2026-12-13):
 * preview and stub modes only. Real creation in the configured target
 * repository is deferred until the owner records the deferred decision
 * after the live trial outcome on #76 is recorded successful, and this
 * module is the proof of that deferral: it builds the exact title, marker,
 * body and would-run `gh` argv for inspection, and no function here runs
 * `gh`, creates an issue, or edits a ticket body. Applying is refused by
 * {@link issueCreationDeferredError} before any write path could run, in
 * this module and at every caller. Created or linked issues, when creation
 * is one day authorised, are navigation provenance only: linking never
 * makes an item planned or Done, because board state derives from the
 * queue, the criteria gate, and the proof record.
 */

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** The deferred owner decision every apply path waits on, named in removals. */
export const ISSUE_CREATION_DEFERRED_REASON =
  'real issue creation and linking are deferred until the owner records the deferred ' +
  'target-ticket decision after the live trial (#76) outcome is recorded successful'

/**
 * The coded refusal for any apply path (ticket #27). The message names the
 * deferred owner decision and the #76 outcome condition, so a refusal can
 * be acted on without hunting through tickets.
 */
export function issueCreationDeferredError(action: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.issueCreationDeferred,
    message: `Cannot ${action}: issue creation is deferred`,
    why: ISSUE_CREATION_DEFERRED_REASON,
    fix:
      'Run the preview form instead (atlas issues preview, or atlas issues link without ' +
      'the apply flag), and wait for the owner decision after the #76 live trial outcome',
    preserved: 'nothing was created or changed: no issue was created and no ticket body was edited',
  })
}

function targetRepository(workspace: Workspace): string {
  const target = repositoryByRole(workspace.config, 'target')
  if (!SAFE_SEGMENT.test(target.github.owner) || !SAFE_SEGMENT.test(target.github.name)) {
    throw new AtlasError({
      code: ATLAS_CODES.configInvalid,
      message: 'The configured target repository is not a valid owner/name',
      why: `${JSON.stringify(target.github.owner)}/${JSON.stringify(target.github.name)} is not two plain path segments`,
      fix: 'Fix the target repository GitHub owner and name in atlas.config.json, then retry',
      preserved: 'nothing was changed: the workspace was only read',
    })
  }
  return `${target.github.owner}/${target.github.name}`
}

function dispositionText(
  disposition: JobSheet['advisorDispositions'][number]['disposition'],
): string {
  if (disposition === undefined) return 'pending (no disposition recorded)'
  if (disposition.kind === 'converted') {
    return `converted to check ${disposition.criterionId} by ${disposition.by} at ${disposition.at}`
  }
  return `waived by ${disposition.by} at ${disposition.at}${disposition.reason === undefined ? '' : `: ${disposition.reason}`}`
}

/** The issue body creation would send: marker, criteria, then the job sheet. */
export function buildIssueBody(item: PortItem, jobSheet: JobSheet): string {
  const lines: string[] = [
    portAtlasMarker(item.id),
    '',
    `Port item ${item.id}: ${item.title} (${item.area})`,
    '',
    '## Source evidence',
    ...(jobSheet.sourcePointers.length === 0
      ? ['- (no source pointers recorded on the job sheet)']
      : jobSheet.sourcePointers.map((pointer) => `- ${pointer}`)),
    ...(item.evidence ?? []).map((pointer) => `- ${pointer}`),
    '',
    `## Acceptance criteria (revision ${jobSheet.criteriaRevision})`,
  ]
  for (const behaviour of jobSheet.behaviourToPreserve) {
    lines.push(
      `- ${behaviour.criterionId} (${behaviour.tier}): current: ${behaviour.currentBehaviour}; expected: ${behaviour.expectedBehaviour}; evidence: ${behaviour.evidence.join(', ') || '(none recorded)'}`,
    )
  }
  if (jobSheet.behaviourToPreserve.length === 0) {
    lines.push('- (no criteria entries recorded)')
  }
  lines.push(
    '',
    '## Job sheet',
    '',
    '### Behaviour to preserve, with checks',
    ...(jobSheet.behaviourToPreserve.length === 0
      ? ['- (none recorded)']
      : jobSheet.behaviourToPreserve.map(
          (behaviour) =>
            `- ${behaviour.criterionId}: ${behaviour.currentBehaviour} -> ${behaviour.expectedBehaviour}`,
        )),
    '',
    '### Target conventions',
    ...jobSheet.targetConventions.map((line) => `- ${line}`),
    '',
    '### What done means',
    ...jobSheet.doneMeaning.map((line) => `- ${line}`),
    '',
    '### Approved exceptions',
    ...(jobSheet.approvedExceptions.length === 0
      ? ['- (none approved)']
      : jobSheet.approvedExceptions.map(
          (exception) =>
            `- ${exception.tier}: source: ${exception.sourceBehaviour}; target: ${exception.targetDifference}; reason: ${exception.reason}`,
        )),
    '',
    '### Advisor dispositions',
    ...(jobSheet.advisorDispositions.length === 0
      ? ['- (no advisor notes recorded)']
      : jobSheet.advisorDispositions.map(
          (note) => `- ${note.noteId}: ${note.text} (${dispositionText(note.disposition)})`,
        )),
    '',
    'Linking this issue is navigation provenance only: it never makes the item planned or Done. Board state derives from the queue, the criteria gate, and the proof record.',
  )
  return lines.join('\n')
}

export interface IssueCreatePreview {
  itemId: string
  title: string
  repository: string
  marker: string
  /** True when the criteria gate passes and no queue blocker stands. */
  ready: boolean
  /** Criteria-gate blockers, named; empty exactly when the gate passes. */
  gateBlockers: string[]
  /** Every readiness blocker (gate and dependency), named distinctly. */
  blockers: QueueBlocker[]
  criteriaRevision: number | null
  approvedCriteriaRevision: number | null
  criteria: CriterionEntry[]
  sourcePointers: string[]
  sourceEvidence: string[]
  jobSheet: JobSheet
  jobSheetSource: 'queued' | 'generated-for-preview'
  body: string
  /** The exact `gh` argv creation would run, labelled would-run; never executed here. */
  wouldRunGhArgv: string[]
}

export interface IssuesPreview {
  mode: 'preview'
  action: 'create'
  repository: string
  /** How the batch was selected when no item ids were named. */
  selection: string
  items: IssueCreatePreview[]
  /** Always zero in this build: a preview creates nothing. */
  created: number
}

function previewForItem(
  workspace: Workspace,
  item: PortItem,
  itemsById: ReadonlyMap<string, PortItem>,
  queuedSheet: JobSheet | undefined,
  repository: string,
): IssueCreatePreview {
  const gate = criteriaGate(item.criteria)
  const blockers = queueBlockers(item, itemsById, workspace.registryDir)
  const targetName = repositoryByRole(workspace.config, 'target').name
  const sourceName = repositoryByRole(workspace.config, 'source').name
  const jobSheet = queuedSheet ?? buildJobSheet(item, { revision: 1, targetName, sourceName })
  const body = buildIssueBody(item, jobSheet)
  return {
    itemId: item.id,
    title: item.title,
    repository,
    marker: portAtlasMarker(item.id),
    ready: blockers.length === 0,
    gateBlockers: [...gate.blockers],
    blockers,
    criteriaRevision: gate.revision,
    approvedCriteriaRevision: gate.approved ? gate.revision : null,
    criteria: (item.criteria?.entries ?? []).map((entry) => ({
      ...entry,
      evidence: [...entry.evidence],
    })),
    sourcePointers: [...jobSheet.sourcePointers],
    sourceEvidence: [...new Set([...(item.evidence ?? []), ...jobSheet.sourcePointers])],
    jobSheet,
    jobSheetSource: queuedSheet === undefined ? 'generated-for-preview' : 'queued',
    body,
    wouldRunGhArgv: [
      'issue',
      'create',
      '--repo',
      repository,
      '--title',
      item.title,
      '--body',
      body,
    ],
  }
}

export interface PreviewIssueCreationsInput {
  workspace: Workspace
  /** Named items, in the given order. Empty (or omitted) selects the queue. */
  itemIds?: readonly string[] | undefined
}

/**
 * Dry-run preview of issue creation for the named items, or for the whole
 * queue in queue order when none are named. Reads the registry and the
 * queue only: writes nothing, runs no `gh`, and creates no issue. An item
 * whose criteria gate does not pass still previews, marked not ready with
 * every blocker named, because creation (when authorised) would refuse it.
 */
export function previewIssueCreations(input: PreviewIssueCreationsInput): IssuesPreview {
  const { workspace } = input
  const repository = targetRepository(workspace)
  const registryDir = workspace.registryDir
  const allItems = loadPortItems(registryDir)
  const itemsById = new Map(allItems.map((item) => [item.id, item]))
  const view = queueView(registryDir)
  const queuedSheets = new Map(view.entries.map((entry) => [entry.itemId, entry.jobSheet]))
  const named = input.itemIds ?? []
  let selection: string
  let selected: PortItem[]
  if (named.length > 0) {
    selection = `named items: ${named.join(', ')}`
    selected = named.map((itemId) => requirePortItem(registryDir, itemId))
  } else {
    selection = 'all queued items in queue order (no item ids named)'
    selected = view.entries
      .map((entry) => itemsById.get(entry.itemId))
      .filter((item): item is PortItem => item !== undefined)
  }
  return {
    mode: 'preview',
    action: 'create',
    repository,
    selection,
    items: selected.map((item) =>
      previewForItem(workspace, item, itemsById, queuedSheets.get(item.id), repository),
    ),
    created: 0,
  }
}

export interface IssueLinkPreview {
  mode: 'preview'
  action: 'link'
  itemId: string
  ticketNumber: number
  ticketTitle: string
  repository: string
  marker: string
  /** True when the synced body already marks this item (nothing to inject). */
  alreadyMarked: boolean
  ready: boolean
  gateBlockers: string[]
  criteriaRevision: number | null
  /** The ticket body after injection, or the current body when already marked. */
  bodyAfter: string
  /** The exact `gh` argv linking would run, or empty when already marked; never executed here. */
  wouldRunGhArgv: string[]
  /** Always zero in this build: a preview edits nothing. */
  linked: number
}

export interface PreviewIssueLinkInput {
  workspace: Workspace
  itemId: string
  ticketNumber: number
}

/**
 * Dry-run preview of writing the marker into one existing (synced) ticket.
 * Reads the sync store and the registry only: writes nothing and runs no
 * `gh`. An unknown item or an unsynced ticket is refused by name, and a
 * ticket whose synced body already marks the item previews as already
 * marked with no would-run argv.
 */
export function previewIssueLink(input: PreviewIssueLinkInput): IssueLinkPreview {
  const { workspace, itemId, ticketNumber } = input
  const repository = targetRepository(workspace)
  const item = requirePortItem(workspace.registryDir, itemId)
  const dbPath = join(workspace.cacheDir, DB_FILE)
  if (!existsSync(dbPath)) {
    throw new AtlasError({
      code: ATLAS_CODES.ticketUnknown,
      message: `No synced ticket #${ticketNumber}`,
      why: 'No sync has been recorded yet, so no ticket has been synced',
      fix: 'Run atlas sync to fill the sync store, then preview the link again',
      preserved: 'nothing was changed: the workspace was only read',
    })
  }
  const store = openTrackerStore(workspace)
  let ticketTitle: string
  let currentBody: string
  try {
    const record = store.getTicket(repository, ticketNumber)
    if (record === null) {
      throw new AtlasError({
        code: ATLAS_CODES.ticketUnknown,
        message: `No synced ticket #${ticketNumber}`,
        why: `Ticket ${ticketNumber} is not in the sync store for ${repository}`,
        fix: 'Run atlas sync to fill the sync store, then preview the link again',
        preserved: 'nothing was changed: the workspace was only read',
      })
    }
    ticketTitle = record.title
    currentBody = record.body
  } finally {
    store.close()
  }
  const marker = portAtlasMarker(itemId)
  const alreadyMarked = parseMarkers(currentBody).includes(itemId)
  const bodyAfter = alreadyMarked
    ? currentBody
    : `${currentBody.endsWith('\n') || currentBody === '' ? currentBody : `${currentBody}\n`}${marker}\n`
  const gate = criteriaGate(item.criteria)
  return {
    mode: 'preview',
    action: 'link',
    itemId,
    ticketNumber,
    ticketTitle,
    repository,
    marker,
    alreadyMarked,
    ready: gate.passes,
    gateBlockers: [...gate.blockers],
    criteriaRevision: gate.revision,
    bodyAfter,
    wouldRunGhArgv: alreadyMarked
      ? []
      : [
          'api',
          `repos/${repository}/issues/${ticketNumber}`,
          '--method',
          'PATCH',
          '--field',
          `body=${bodyAfter}`,
        ],
    linked: 0,
  }
}
