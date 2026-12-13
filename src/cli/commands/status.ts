import { proofDoneCountInput } from '../../core/board/derive.ts'
import { loadChecklistView } from '../../core/checklist/store.ts'
import { isCriteriaGatePassed } from '../../core/criteria/gate.ts'
import { queueView } from '../../core/queue/store.ts'
import { loadPortItems } from '../../core/registry/items.ts'
import { countStatuses, deriveStatus } from '../../core/status/engine.ts'
import { loadWorkspace } from '../../core/workspace/config.ts'
import { statusReport } from '../../extract/status.ts'
import { formatAge, type SyncStatus, syncStatus } from '../../tracker/sync.ts'
import { assertFlags, type ParsedArgs } from '../args.ts'
import * as importCli from '../import.ts'
import { type CliIo, cell, shortCommit } from '../render.ts'
import { EXIT_OK } from './shared.ts'

/** The sync section of the status output: never synced, or its last state. */
function syncText(sync: SyncStatus | null): string {
  if (sync === null) return 'sync       never (run atlas sync)'
  const { tickets } = sync
  return (
    `sync       ${formatAge(sync.ageMs)} ago (${sync.lastSyncAt}), ` +
    `watermark ${sync.watermark ?? 'none'}, ` +
    `${tickets.total} tickets (open ${tickets.open}, closed ${tickets.closed}, ` +
    `merged ${tickets.merged}), ${sync.linked} linked`
  )
}

export async function statusCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  assertFlags(parsed, [])
  const workspace = loadWorkspace(io.cwd)
  const report = await statusReport(workspace, { env: io.env })
  // The graph report comes from extract; the sync section from the tracker,
  // combined here because neither module may import the other.
  const sync = syncStatus(workspace)
  // Registry items derive through the status engine with no synced ticket
  // facts, so a referenced ticket counts as open until a sync supplies facts.
  // Proof records are decided before ticket rules, so their outcome (and the
  // not-done reason) does not depend on unsynced facts.
  const allItems = loadPortItems(workspace.registryDir)
  const itemStatuses = allItems.map((item) => {
    const derived = deriveStatus(item, [])
    const counted = proofDoneCountInput(item)
    const done = counted.status === 'verified'
    return {
      id: item.id,
      title: item.title,
      status: derived.status,
      reason: derived.reason,
      done,
      excepted: counted.excepted === true,
      criteriaGatePassed: isCriteriaGatePassed(item),
    }
  })
  // Headline counts follow proof-verified done (board derivation), so a
  // bare verified override is listed with its lifecycle status but is
  // never counted done.
  const itemCounts = countStatuses(allItems.map((item) => proofDoneCountInput(item)))
  const queue = queueView(workspace.registryDir)
  const checklist = loadChecklistView(workspace.registryDir).progress
  if (parsed.json) {
    io.stdout(
      JSON.stringify(
        { ...report, sync, items: itemStatuses, itemCounts, queue, checklist },
        null,
        2,
      ),
    )
  } else {
    const lines = [`workspace  ${report.workspace}`]
    if (report.build === null) {
      lines.push('build      none (run atlas build)')
    } else {
      lines.push(
        `build      ${report.build.id.slice(0, 8)}  ${report.build.substrate} ${report.build.substrateVersion ?? 'unknown'}  ${report.build.builtAt}`,
      )
    }
    for (const repository of report.repositories) {
      lines.push(
        `${cell(repository.role, 7)} ${cell(repository.name, 14)} ` +
          `pinned ${cell(shortCommit(repository.pinnedCommit), 7)}  ` +
          `head ${cell(shortCommit(repository.head), 7)}  ` +
          `nodes ${cell(String(repository.nodes), 6)} edges ${cell(String(repository.edges), 6)} ` +
          `${importCli.importCountNote(repository)}${repository.stale ? 'stale' : 'fresh'}`,
      )
      for (const [extractor, counts] of Object.entries(repository.byExtractor)) {
        lines.push(
          `  ${cell(extractor, 24)} nodes ${cell(String(counts.nodes), 6)} edges ${counts.edges}`,
        )
      }
    }
    lines.push(
      `${cell('shared', 7)} ${cell('shared', 14)} nodes ${cell(String(report.shared.nodes), 6)} edges ${report.shared.edges}`,
    )
    for (const [extractor, counts] of Object.entries(report.shared.byExtractor)) {
      lines.push(
        `  ${cell(extractor, 24)} nodes ${cell(String(counts.nodes), 6)} edges ${counts.edges}`,
      )
    }
    lines.push(
      `graph      ${report.totals.nodes} nodes, ${report.totals.edges} edges, ${report.stale ? 'stale' : 'fresh'}`,
    )
    lines.push(syncText(sync))
    for (const item of itemStatuses) {
      const exceptedNote = item.excepted ? ' excepted' : ''
      const gateNote = item.criteriaGatePassed ? ' criteria-gate passed' : ' criteria-gate blocked'
      lines.push(`item       ${item.id} ${item.status}${exceptedNote}${gateNote}  ${item.reason}`)
    }
    if (itemStatuses.length > 0) {
      lines.push(
        `items      ${itemCounts.total} total, ${itemCounts.done} done, ${itemCounts.excepted} excepted, ${itemCounts.notDone} not done`,
      )
    }
    for (const entry of queue.entries) {
      const holder =
        entry.assignment === undefined ? '' : ` assigned to ${entry.assignment.agentId}`
      const readiness = entry.ready
        ? 'ready'
        : `not ready (${entry.blockers.map((blocker) => blocker.message).join('; ')})`
      lines.push(
        `queue      ${entry.itemId} ${entry.state}${holder} job-sheet r${entry.jobSheet.revision} ${readiness}`,
      )
    }
    if (checklist.total > 0) {
      lines.push(`checklist  ${checklist.done} done of ${checklist.total}`)
    }
    if (queue.entries.length > 0) {
      lines.push(
        `queue      ${queue.entries.length} queued, ${queue.activeAssignments} assigned (limit ${queue.concurrencyLimit})`,
      )
    }
    io.stdout(lines.join('\n'))
  }
  return EXIT_OK
}
