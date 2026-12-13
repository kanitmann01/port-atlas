import { loadWorkspace } from '../../core/workspace/config.ts'
import {
  type IssueCreatePreview,
  type IssueLinkPreview,
  issueCreationDeferredError,
  previewIssueCreations,
  previewIssueLink,
} from '../../tracker/preview.ts'
import { type ParsedArgs, UsageError } from '../args.ts'
import type { CliIo } from '../render.ts'
import { EXIT_OK } from './shared.ts'

/**
 * The issues seam (ticket #27): `atlas issues preview|create|link` in
 * preview and stub modes only. Preview prints the dry run (title, marker,
 * source evidence, current-versus-expected criteria, job sheet) and
 * creates nothing; the create form without an apply flag is the same dry
 * run. Any apply or confirm flag, on any form, is refused with the coded
 * `ATLAS_ISSUE_CREATION_DEFERRED` error naming the deferred owner decision
 * and the live trial #76 condition. No path here runs `gh`.
 */

const APPLY_FLAGS = ['apply', 'confirm'] as const

function usageFor(action: string | undefined): UsageError {
  return new UsageError(
    action === 'link'
      ? 'Usage: atlas issues link <item id> <ticket number> [options]'
      : 'Usage: atlas issues preview|create [item ids...] [options]',
    {
      why: 'the issues command names one action (preview, create or link) and its item ids',
      fix: 'Run atlas issues preview for the queue batch, or atlas issues link F-001 254 for one ticket',
    },
  )
}

function assertIssuesFlags(parsed: ParsedArgs): boolean {
  for (const name of parsed.flags.keys()) {
    if (name === 'json' || name === 'help') continue
    if (!(APPLY_FLAGS as readonly string[]).includes(name)) {
      throw new UsageError(`Unknown flag for issues: --${name}`)
    }
  }
  return APPLY_FLAGS.some((name) => parsed.flags.get(name) === true)
}

function refuseIfApplying(applying: boolean, action: string): void {
  if (!applying) return
  throw issueCreationDeferredError(
    action === 'link'
      ? 'link an item into an existing ticket'
      : 'create target issues from the queue',
  )
}

function createPreviewLines(preview: ReturnType<typeof previewIssueCreations>): string[] {
  const lines = [
    `mode       preview (creates nothing)`,
    `repository ${preview.repository}`,
    `selection  ${preview.selection}`,
    `created    ${preview.created}`,
  ]
  for (const item of preview.items) {
    lines.push('', ...createItemLines(item), '', `body:`)
    lines.push(item.body)
  }
  if (preview.items.length === 0) {
    lines.push('no issues previewed: the selection named no queued or known items')
  }
  return lines
}

function createItemLines(item: IssueCreatePreview): string[] {
  const lines = [
    `item ${item.itemId}: ${item.title}`,
    `  marker            ${item.marker}`,
    `  repository        ${item.repository}`,
    `  ready             ${item.ready ? 'yes' : 'no (creation would refuse until the gate passes)'}`,
    `  criteria revision ${item.criteriaRevision ?? '(none recorded)'}${item.approvedCriteriaRevision === null ? '' : ` (approved revision ${item.approvedCriteriaRevision})`}`,
    `  job sheet         revision ${item.jobSheet.revision} (${item.jobSheetSource})`,
  ]
  if (item.gateBlockers.length > 0) {
    lines.push('  gate blockers:')
    for (const blocker of item.gateBlockers) lines.push(`    - ${blocker}`)
  }
  const dependencyBlockers = item.blockers.filter((blocker) => blocker.kind === 'dependency')
  if (dependencyBlockers.length > 0) {
    lines.push('  dependency blockers:')
    for (const blocker of dependencyBlockers) lines.push(`    - ${blocker.message}`)
  }
  lines.push('  source evidence:')
  if (item.sourceEvidence.length === 0) lines.push('    - (none recorded)')
  for (const pointer of item.sourceEvidence) lines.push(`    - ${pointer}`)
  lines.push('  criteria (current versus expected):')
  if (item.criteria.length === 0) lines.push('    - (none recorded)')
  for (const entry of item.criteria) {
    lines.push(
      `    - ${entry.id} (${entry.tier}): current: ${entry.currentBehaviour}; expected: ${entry.expectedBehaviour}; evidence: ${entry.evidence.join(', ') || '(none recorded)'}`,
    )
  }
  lines.push(
    '  job sheet:',
    `    source pointers: ${item.jobSheet.sourcePointers.join(', ') || '(none recorded)'}`,
    '    behaviour to preserve, with checks:',
  )
  if (item.jobSheet.behaviourToPreserve.length === 0) lines.push('      - (none recorded)')
  for (const behaviour of item.jobSheet.behaviourToPreserve) {
    lines.push(
      `      - ${behaviour.criterionId} (${behaviour.tier}): ${behaviour.currentBehaviour} -> ${behaviour.expectedBehaviour}`,
    )
  }
  lines.push('    target conventions:')
  for (const line of item.jobSheet.targetConventions) lines.push(`      - ${line}`)
  lines.push('    done means:')
  for (const line of item.jobSheet.doneMeaning) lines.push(`      - ${line}`)
  lines.push('    approved exceptions:')
  if (item.jobSheet.approvedExceptions.length === 0) lines.push('      - (none approved)')
  for (const exception of item.jobSheet.approvedExceptions) {
    lines.push(
      `      - ${exception.tier}: source: ${exception.sourceBehaviour}; target: ${exception.targetDifference}; reason: ${exception.reason}`,
    )
  }
  lines.push('    advisor dispositions:')
  if (item.jobSheet.advisorDispositions.length === 0) lines.push('      - (none recorded)')
  for (const note of item.jobSheet.advisorDispositions) {
    const disposition =
      note.disposition === undefined
        ? 'pending (no disposition recorded)'
        : note.disposition.kind === 'converted'
          ? `converted to check ${note.disposition.criterionId} by ${note.disposition.by} at ${note.disposition.at}`
          : `waived by ${note.disposition.by} at ${note.disposition.at}${note.disposition.reason === undefined ? '' : `: ${note.disposition.reason}`}`
    lines.push(`      - ${note.noteId}: ${note.text} (${disposition})`)
  }
  lines.push(
    '  would-run gh (not executed):',
    `    ${JSON.stringify(item.wouldRunGhArgv)}`,
    '  linking is navigation provenance only: it never makes the item planned or Done',
  )
  return lines
}

function linkPreviewLines(preview: IssueLinkPreview): string[] {
  const lines = [
    'mode       preview (edits nothing)',
    `item       ${preview.itemId}`,
    `ticket     #${preview.ticketNumber}: ${preview.ticketTitle}`,
    `repository ${preview.repository}`,
    `marker     ${preview.marker}`,
    `already    ${preview.alreadyMarked ? 'marked in the synced body (nothing to inject)' : 'not marked in the synced body'}`,
    `ready      ${preview.ready ? 'yes' : 'no (the criteria gate does not pass)'}`,
    `criteria revision ${preview.criteriaRevision ?? '(none recorded)'}`,
    `linked     ${preview.linked}`,
  ]
  if (preview.gateBlockers.length > 0) {
    lines.push('gate blockers:')
    for (const blocker of preview.gateBlockers) lines.push(`  - ${blocker}`)
  }
  lines.push(
    'would-run gh (not executed):',
    `  ${preview.wouldRunGhArgv.length === 0 ? '(none: already marked)' : JSON.stringify(preview.wouldRunGhArgv)}`,
    'body after injection (preview):',
    preview.bodyAfter,
    'linking is navigation provenance only: it never makes the item planned or Done',
  )
  return lines
}

export async function issuesCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const action = parsed.positionals[0]
  if (action !== 'preview' && action !== 'create' && action !== 'link') {
    throw usageFor(action)
  }
  const applying = assertIssuesFlags(parsed)
  if (action === 'link') {
    const itemId = parsed.positionals[1]
    const numberRaw = parsed.positionals[2]
    if (itemId === undefined || numberRaw === undefined || parsed.positionals.length !== 3) {
      throw usageFor(action)
    }
    if (!/^\d+$/.test(numberRaw) || Number(numberRaw) <= 0) {
      throw new UsageError(`Ticket number is not a positive integer: ${numberRaw}`, {
        why: 'the link preview names one existing ticket by number',
        fix: 'Pass the ticket number from a synced ticket, for example atlas issues link F-001 254',
      })
    }
    // The coded refusal comes before any workspace read or would-run work:
    // an apply path never reaches a write surface, preview included.
    refuseIfApplying(applying, action)
    const workspace = loadWorkspace(io.cwd)
    const preview = previewIssueLink({ workspace, itemId, ticketNumber: Number(numberRaw) })
    if (parsed.json) {
      io.stdout(JSON.stringify(preview, null, 2))
    } else {
      io.stdout(linkPreviewLines(preview).join('\n'))
    }
    return EXIT_OK
  }
  refuseIfApplying(applying, action)
  const workspace = loadWorkspace(io.cwd)
  const preview = previewIssueCreations({
    workspace,
    itemIds: parsed.positionals.slice(1),
  })
  if (parsed.json) {
    io.stdout(JSON.stringify(preview, null, 2))
  } else {
    io.stdout(createPreviewLines(preview).join('\n'))
  }
  return EXIT_OK
}
