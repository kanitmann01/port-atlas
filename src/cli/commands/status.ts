import { proofDoneCountInput } from '../../core/board/derive.ts'
import {
  registryProofAssessment,
  registryProofContextForItems,
} from '../../core/board/registry-blockers.ts'
import { loadWorkView } from '../../core/board/view.ts'
import { loadChecklistView } from '../../core/checklist/store.ts'
import { isCriteriaGatePassed } from '../../core/criteria/gate.ts'
import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { proofDigest } from '../../core/proof/digest.ts'
import { queueView } from '../../core/queue/store.ts'
import { isValidationSimulationItem, loadPortItems } from '../../core/registry/items.ts'
import { countStatuses, deriveStatus } from '../../core/status/engine.ts'
import { loadWorkspace } from '../../core/workspace/config.ts'
import { statusReport } from '../../extract/status.ts'
import { isLegacyExtractionGapOutcome } from '../../shared/vocab.ts'
import { formatAge, type SyncStatus, syncStatus } from '../../tracker/sync.ts'
import { assertFlags, type ParsedArgs, stringFlag } from '../args.ts'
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

/** Count rows by a named fact (ticket #16): the keys a summary prints. */
function countBy<T extends string>(values: readonly T[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1
  return counts
}

export async function statusCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  assertFlags(parsed, ['item'])
  const singleItemId = stringFlag(parsed, 'item')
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
  const proofContext = registryProofContextForItems(workspace.registryDir, allItems, {
    validationForItem: (item) => isValidationSimulationItem(workspace.registryDir, item),
  })
  const trustOptionsFor = (item: (typeof allItems)[number]) => {
    const validation = isValidationSimulationItem(workspace.registryDir, item)
    const assessment = registryProofAssessment(workspace.registryDir, item, { validation })
    return {
      trustedLegacyQualification: assessment.trustedLegacyQualification,
      absorptionItems: allItems,
      validation,
      registryProofBlockersById: proofContext.registryProofBlockersById,
      trustedLegacyQualificationById: proofContext.trustedLegacyQualificationById,
      ownerIdentityId: proofContext.ownerIdentityId,
    }
  }
  const itemStatuses = allItems.map((item) => {
    const validation = isValidationSimulationItem(workspace.registryDir, item)
    const assessment = registryProofAssessment(workspace.registryDir, item, { validation })
    const options = trustOptionsFor(item)
    const derived = deriveStatus(item, [], assessment.blockers, options)
    const counted = proofDoneCountInput(item, assessment.blockers, options)
    const done = counted.status === 'verified'
    return {
      id: item.id,
      title: item.title,
      status: derived.status,
      reason: derived.reason,
      done,
      excepted: counted.excepted === true,
      criteriaGatePassed: isCriteriaGatePassed(item, { validation }),
    }
  })
  // Headline counts follow proof-verified done (board derivation), so a
  // bare verified override is listed with its lifecycle status but is
  // never counted done.
  const itemCounts = countStatuses(
    allItems.map((item) => {
      const validation = isValidationSimulationItem(workspace.registryDir, item)
      const assessment = registryProofAssessment(workspace.registryDir, item, { validation })
      return proofDoneCountInput(item, assessment.blockers, trustOptionsFor(item))
    }),
  )
  const queue = queueView(workspace.registryDir)
  const checklist = loadChecklistView(workspace.registryDir).progress
  // Ticket #16 counts: by lifecycle status, board column, queue state and
  // area, plus per-tier conformance. No parity counts are printed.
  const workRows = loadWorkView(workspace.registryDir).rows
  const counts = {
    lifecycle: countBy(itemStatuses.map((item) => item.status)),
    boardColumn: countBy(
      workRows.map((row) => (row.column === null ? 'No board column' : row.column)),
    ),
    queueState: countBy(workRows.map((row) => row.queueState)),
    area: countBy(workRows.map((row) => row.area)),
    perTier: Object.fromEntries(
      (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => [
        tier,
        countBy(
          workRows.map((row) => row.tiers.find((entry) => entry.tier === tier)?.outcome ?? 'none'),
        ),
      ]),
    ),
  }
  if (singleItemId !== undefined) {
    const item = allItems.find((candidate) => candidate.id === singleItemId)
    if (item === undefined) {
      throw new AtlasError({
        code: ATLAS_CODES.itemUnknown,
        message: `No port item ${singleItemId}`,
        why: 'The id is not in the registry items folder',
        fix: 'Read the item ids from atlas status, then retry with a listed id',
        preserved: 'nothing was changed',
      })
    }
    const validation = isValidationSimulationItem(workspace.registryDir, item)
    const assessment = registryProofAssessment(workspace.registryDir, item, { validation })
    const derived = deriveStatus(item, [], assessment.blockers, trustOptionsFor(item))
    const row = workRows.find((candidate) => candidate.itemId === item.id)
    const facts = {
      itemId: item.id,
      title: item.title,
      area: item.area,
      parentId: item.parentId ?? null,
      who: item.who ?? null,
      status: derived.status,
      statusReason: derived.reason,
      boardColumn: row?.column ?? null,
      queueState: row?.queueState ?? 'not-queued',
      queueHolder: row?.assignee ?? null,
      decisionRefs: item.decisionRefs ?? [],
      legacyOverride: item.statusOverride ?? null,
      criteriaRevision: item.criteria?.revision ?? null,
      criteriaGatePassed: isCriteriaGatePassed(item, {
        validation: isValidationSimulationItem(workspace.registryDir, item),
      }),
      advisorNotes: (item.criteria?.advisorNotes ?? []).map((note) => ({
        id: note.id,
        disposition: note.disposition?.kind ?? 'pending',
      })),
      proofDigest: item.proof === undefined ? null : proofDigest(item.proof),
      absorption: row?.absorption ?? null,
      proof: item.proof ?? null,
      independentAcceptance: item.proof?.independentAcceptance ?? null,
      tickets: item.tickets,
      links: item.links,
    }
    if (parsed.json) {
      io.stdout(JSON.stringify({ item: facts, counts }, null, 2))
    } else {
      const lines = [
        `item       ${facts.itemId} ${facts.title}`,
        `area       ${facts.area}`,
        `who        ${facts.who ?? 'not set'}`,
        `parent     ${facts.parentId ?? 'none'}`,
        `lifecycle  ${facts.status} (${derived.reason})`,
        `board      ${facts.boardColumn ?? 'No board column'}`,
        `queue      ${facts.queueState}${facts.queueHolder === null ? '' : ` held by ${facts.queueHolder}`}`,
        `decisions  ${facts.decisionRefs.join(', ') || 'none'}`,
        `legacy     ${facts.legacyOverride === null ? 'no stored override' : `stored legacy override ${facts.legacyOverride.status} by ${facts.legacyOverride.by} (display only, derives nothing)`}`,
        `criteria   revision ${facts.criteriaRevision ?? 'none'}, gate ${facts.criteriaGatePassed ? 'passed' : 'blocked'}`,
        `proof      digest ${facts.proofDigest ?? 'none (no proof recorded)'}`,
      ]
      if (facts.absorption !== null) {
        const absorption = facts.absorption
        lines.push(
          `absorbed   by ${absorption.absorbingItemId} (${absorption.coveredCount} covered, ${absorption.unresolvedCount} unresolved; ${absorption.complete ? 'coverage complete' : 'coverage incomplete'}${absorption.disposed ? `, disposed by decision ${absorption.disposition?.decisionRef ?? ''}` : ', not disposed'})`,
          `absorbed   target ${absorption.targetRevision?.branch ?? ''}@${absorption.targetRevision?.headCommit ?? ''} tree ${absorption.targetRevision?.treeHash ?? ''}, proof digest ${absorption.proofDigest ?? ''}, recorded by ${absorption.recordedBy ?? ''} at ${absorption.recordedAt ?? ''} for decision ${absorption.decisionRef ?? ''}`,
        )
        for (const criterion of absorption.criteria) {
          lines.push(
            `  criterion  ${criterion.criterionId}: ${criterion.status}${criterion.coveredBy.length === 0 ? '' : ` via ${criterion.coveredBy.map((cover) => `${cover.criterionId} [checks ${cover.checkNames.join(', ')}; evidence ${cover.evidence.join(', ')}]`).join(', ')}`}`,
          )
          for (const blocker of criterion.blockers) lines.push(`    blocker  ${blocker}`)
        }
        for (const blocker of absorption.blockers) lines.push(`  blocker    ${blocker}`)
      }
      for (const check of item.proof?.behaviourChecks ?? []) {
        lines.push(
          `check      ${check.name} (${check.kind}): ${check.result}, evidence ${check.evidence}`,
        )
      }
      for (const tier of item.proof?.tiers ?? []) {
        const legacy =
          item.proof !== undefined &&
          isLegacyExtractionGapOutcome(tier.outcome, tier.tier, item.proof.exceptions)
        lines.push(
          `tier       ${tier.tier}: ${tier.outcome} ${tier.sourcePointer}${tier.targetPointer === undefined ? '' : ` -> ${tier.targetPointer}`}${legacy ? ' (legacy extraction gap, not reclassified)' : ''}${tier.rationale === undefined ? '' : ` (rationale: ${tier.rationale})`}`,
        )
      }
      lines.push(`exceptions ${item.proof?.exceptions.length ?? 0} recorded`)
      if (item.proof !== undefined && item.proof.leanness === undefined) {
        lines.push('leanness   not recorded on this proof (historical or incomplete proof)')
      }
      if (item.proof?.leanness !== undefined) {
        const leanness = item.proof.leanness
        lines.push(
          `leanness   production ${leanness.productionLoc} lines, test ${leanness.testLoc} lines, ${leanness.singleUseHelpers.length} single-use helper(s)${leanness.breachApprover === undefined ? '' : `, breach approved by ${leanness.breachApprover}`}`,
        )
        if (leanness.normalized === undefined) {
          lines.push('leanness   normalized measures not recorded (historical proof)')
        } else {
          const normalized = leanness.normalized
          const tree = normalized.finalTree
          const churn = normalized.diffChurn
          const surface = normalized.compatibilitySurface
          lines.push(
            `normalized authored ${tree.authoredImplementation.files} file(s)/${tree.authoredImplementation.lines} line(s); generated ${tree.generatedArtifacts.files}/${tree.generatedArtifacts.lines} (excluded); tests ${tree.tests.files}/${tree.tests.lines}; docs ${tree.documentation.files}/${tree.documentation.lines}; config ${tree.configuration.files}/${tree.configuration.lines}; duplicates ${tree.duplicateImplementations.files}/${tree.duplicateImplementations.lines} overhead`,
          )
          lines.push(
            `churn      total +${churn.total.added}/-${churn.total.deleted}; authored +${churn.authoredImplementation.added}/-${churn.authoredImplementation.deleted}; generated +${churn.generatedArtifacts.added}/-${churn.generatedArtifacts.deleted}; tests +${churn.tests.added}/-${churn.tests.deleted}; docs +${churn.documentation.added}/-${churn.documentation.deleted}; config +${churn.configuration.added}/-${churn.configuration.deleted}; duplicates +${churn.duplicateImplementations.added}/-${churn.duplicateImplementations.deleted}`,
          )
          lines.push(
            `overhead   ${normalized.productionOverhead.duplicateImplementations.length} duplicate implementation(s), ${normalized.productionOverhead.duplicateImplementationLines} line(s) counted as production overhead`,
          )
          lines.push(
            `compat     required public API ${surface.requiredPublicApi.length}, unnecessary ${surface.unnecessary.length}; aliases ${surface.aliases.length}, wrappers ${surface.wrappers.length}, duplicated constructors ${surface.duplicatedConstructors.length}, unused placeholders ${surface.unusedPlaceholders.length}`,
          )
        }
      }
      if (item.proof?.independentAcceptance === undefined) {
        lines.push(
          'acceptance independent acceptance: none recorded (distinct from implementation behaviour checks)',
        )
      } else {
        const acceptance = item.proof.independentAcceptance
        lines.push(
          `acceptance independent acceptance: ${acceptance.results.outcome}, suite ${acceptance.suite.suiteId} v${acceptance.suite.version}, verifier ${acceptance.verifier.identityId}, criteria revision ${acceptance.criteriaRevision}, source equivalence ${acceptance.sourceEquivalence}, ${acceptance.results.cases.length} case(s), manifest sha256:${acceptance.suite.manifestDigest} (distinct from implementation tests)`,
        )
        for (const result of acceptance.results.cases) {
          lines.push(
            `  case     ${result.caseId} (${result.kind}): ${result.outcome}, exit ${result.exitCode}, criteria ${result.criterionRefs.map((ref) => `${ref.itemId}:${ref.criterionId}`).join(',')}`,
          )
        }
        for (const coverage of acceptance.criterionCoverage) {
          lines.push(
            `  covers   ${coverage.itemId}:${coverage.criterionId} revision ${coverage.criteriaRevision} ${coverage.covered ? 'covered' : 'uncovered'} by ${coverage.caseIds.join(',') || '(none)'}`,
          )
        }
      }
      lines.push(
        `owner      confirmation ${item.proof?.ownerConfirmation === undefined ? 'missing' : `by ${item.proof.ownerConfirmation.by} at ${item.proof.ownerConfirmation.at}`}`,
      )
      io.stdout(lines.join('\n'))
    }
    return EXIT_OK
  }
  if (parsed.json) {
    io.stdout(
      JSON.stringify(
        { ...report, sync, items: itemStatuses, itemCounts, counts, queue, checklist },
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
    lines.push(`counts     lifecycle ${JSON.stringify(counts.lifecycle)}`)
    lines.push(`counts     board column ${JSON.stringify(counts.boardColumn)}`)
    lines.push(`counts     queue state ${JSON.stringify(counts.queueState)}`)
    lines.push(`counts     area ${JSON.stringify(counts.area)}`)
    lines.push(`counts     per-tier ${JSON.stringify(counts.perTier)}`)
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
