import type { PreparedRun } from './run-plan.ts'

/** One ambiguous auto-link candidate with the slice that carries it (ticket #148 review). */
export interface AmbiguousCandidateNote {
  slice: string
  sourceNodeId: string
  targetId: string
  ambiguousReason?: string
}

/** The ambiguous auto-link candidates across the prepared slices, in slice order. */
export function ambiguousCandidatesOf(slices: PreparedRun['slices']): AmbiguousCandidateNote[] {
  const notes: AmbiguousCandidateNote[] = []
  for (const slice of slices) {
    for (const candidate of slice.autoLinkedCandidates ?? []) {
      if (!candidate.ambiguous) continue
      notes.push({
        slice: slice.key,
        sourceNodeId: candidate.sourceNodeId,
        targetId: candidate.targetId,
        ...(candidate.ambiguousReason === undefined
          ? {}
          : { ambiguousReason: candidate.ambiguousReason }),
      })
    }
  }
  return notes
}

/** The short form of a slice key: `Screen/main` instead of `ontology:<repository>:Screen/main`. */
function shortSliceKey(key: string): string {
  return key.split(':').slice(2).join(':')
}

/**
 * One line per slice: the files and characters included and cut, and whether
 * the slice bound truncated it. A bound-hit slice is never silent.
 */
function sliceLines(prepared: PreparedRun): string[] {
  return prepared.slices.map((slice, index) => {
    const files = slice.report.filesIncluded + slice.report.filesCut
    const chars = slice.report.charsIncluded + slice.report.charsCut
    const parts = [
      `  ${String(index + 1).padStart(2, ' ')} ${shortSliceKey(slice.key).padEnd(28, ' ')}`,
      `files ${slice.report.filesIncluded}/${files}`,
      `chars ${slice.report.charsIncluded.toLocaleString('en-US')}/${chars.toLocaleString('en-US')}`,
    ]
    if (slice.report.charsWindowCut > 0) {
      parts.push(`window-cut ${slice.report.charsWindowCut.toLocaleString('en-US')}`)
    }
    if (slice.report.truncated) parts.push('truncated')
    if (slice.report.missingPaths.length > 0)
      parts.push(`missing ${slice.report.missingPaths.length}`)
    if (slice.report.pastEndCitations.length > 0) {
      parts.push(`past-end ${slice.report.pastEndCitations.length}`)
    }
    if (slice.aliases.length > 0) {
      parts.push(`serves ${slice.aliases.map(shortSliceKey).join(', ')}`)
    }
    const ambiguousCount = (slice.autoLinkedCandidates ?? []).filter(
      (candidate) => candidate.ambiguous,
    ).length
    if (ambiguousCount > 0) parts.push(`ambiguous-links ${ambiguousCount} (unconfirmed)`)
    if (slice.targetEvidenceUnavailable !== undefined) parts.push('no-target-evidence')
    return parts.join('  ')
  })
}

export function preflightText(prepared: PreparedRun): string {
  const lines = [
    ...(prepared.retryOfJobId === undefined ? [] : [`retry       of job ${prepared.retryOfJobId}`]),
    `run         ${prepared.task}`,
    `build       ${prepared.buildId.slice(0, 8)}  ${prepared.sourceLine}`,
    `runner      ${prepared.runnerLabel}`,
    `slices      ${prepared.plan.slices}`,
    `cached      ${prepared.plan.cached} (skipped on this run)`,
    `estimate    ${prepared.plan.estimatedTokens.toLocaleString('en-US')} tokens (${prepared.plan.basis})`,
    `concurrency ${prepared.concurrency}`,
  ]
  if (prepared.task === 'mining') {
    lines.push(
      `rejected    ${prepared.excludedMinedEntries.size} mined entr${prepared.excludedMinedEntries.size === 1 ? 'y' : 'ies'} excluded (already rejected in Review)`,
      'next        proposals land in Review; accepting a mined entry records a discovered feature, creates no port item, and starts no porting (units are derived on selection, then criteria drafting and the advisor gate)',
    )
  }
  if (prepared.task === 'mapping') {
    if (prepared.itemId !== undefined) lines.push(`item        ${prepared.itemId}`)
    lines.push(
      `rejected    ${prepared.excludedMappingEntries.size} mapping entr${prepared.excludedMappingEntries.size === 1 ? 'y' : 'ies'} excluded (already rejected in Review)`,
      'next        proposals land in Review; accepting one records per-tier conformance on its item (no parity, no Done); excepted tiers still need owner approval on the item proof detail, and extraction-unavailable tiers block Done until resolved',
    )
    for (const note of ambiguousCandidatesOf(prepared.slices)) {
      lines.push(
        `ambiguous   ${shortSliceKey(note.slice)} ${note.sourceNodeId} -> ${note.targetId} (unconfirmed${note.ambiguousReason === undefined ? '' : `: ${note.ambiguousReason}`})`,
      )
    }
  }
  if (prepared.task === 'advisor') {
    lines.push(
      `item        ${prepared.advisorScope?.itemId ?? ''}`,
      `module      ${prepared.advisorScope?.module ?? ''}`,
      `criteria    revision ${prepared.criteriaRevision ?? 0}`,
      'next        the advisor proposal lands in Review; attach its notes to the item criteria for disposition (acceptance approves no criteria and starts no porting)',
    )
  }
  if (prepared.task === 'criteria-draft') {
    if (prepared.itemId !== undefined) lines.push(`item        ${prepared.itemId}`)
    const first = prepared.slices[0]
    const scope = first?.criteriaDraft
    if (prepared.itemId !== undefined && first !== undefined && scope !== undefined) {
      lines.push(
        `module      ${scope.modules !== undefined && scope.modules.length > 0 ? scope.modules.join(', ') : '(none)'}`,
        `job sheet   revision ${scope.jobSheet?.revision ?? 0} (criteria revision ${scope.jobSheet?.criteriaRevision ?? 0})`,
        `tier maps   source ${first.tierAvailability?.source.join(', ') || 'none'} / target ${first.tierAvailability?.target?.join(', ') || 'none'}`,
      )
    }
    lines.push(
      'next        criteria proposals land in Review; accepting one saves its entries as an unapproved draft revision (no criteria approval, no advisor note conversion, no porting); criteria approval stays the owner gate on the proof detail',
    )
  }
  return [...lines, ...sliceLines(prepared)].join('\n')
}

export function preflightJson(prepared: PreparedRun, dryRun: boolean): string {
  return JSON.stringify({
    ...(prepared.retryOfJobId === undefined ? {} : { retryOf: prepared.retryOfJobId }),
    task: prepared.task,
    build: prepared.buildId,
    source: prepared.sourceLine,
    runner: prepared.runner.name,
    runnerSource: prepared.runner.source,
    slices: prepared.plan.slices,
    cached: prepared.plan.cached,
    toRun: prepared.plan.toRun,
    estimatedTokens: prepared.plan.estimatedTokens,
    basis: prepared.plan.basis,
    concurrency: prepared.concurrency,
    ...(prepared.task === 'mining'
      ? {
          excludedRejected: prepared.excludedMinedEntries.size,
          note: 'Accepting a mined entry in Review records a discovered feature, creates no port item and starts no porting: a migration unit is derived when the owner selects it, then criteria drafting and the advisor gate follow',
        }
      : {}),
    ...(prepared.task === 'mapping'
      ? {
          ...(prepared.itemId === undefined ? {} : { item: prepared.itemId }),
          excludedRejected: prepared.excludedMappingEntries.size,
          ambiguousCandidates: ambiguousCandidatesOf(prepared.slices),
          note: 'Accepting a mapping proposal in Review records per-tier conformance on its item: no parity value is set, no exception is approved, and nothing is marked Done',
        }
      : {}),
    ...(prepared.task === 'advisor'
      ? {
          item: prepared.advisorScope?.itemId ?? null,
          module: prepared.advisorScope?.module ?? null,
          criteriaRevision: prepared.criteriaRevision ?? 0,
          note: 'The advisor proposal lands in Review: attach its notes to the item criteria for disposition. Acceptance approves no criteria and starts no porting',
        }
      : {}),
    ...(prepared.task === 'criteria-draft'
      ? {
          ...(prepared.itemId === undefined ? {} : { item: prepared.itemId }),
          items: prepared.slices.flatMap((slice) =>
            slice.criteriaDraft === undefined ? [] : [slice.criteriaDraft.itemId],
          ),
          ...(prepared.itemId !== undefined &&
          prepared.slices[0]?.criteriaDraft !== undefined &&
          prepared.slices[0].criteriaDraft !== null
            ? {
                module: prepared.slices[0].criteriaDraft.modules?.join(', ') ?? '',
                jobSheetRevision: prepared.slices[0].criteriaDraft.jobSheet?.revision ?? null,
                criteriaRevision:
                  prepared.slices[0].criteriaDraft.jobSheet?.criteriaRevision ?? null,
                tierAvailability: prepared.slices[0].tierAvailability ?? null,
              }
            : {}),
          note: 'Criteria proposals land in Review: accepting one saves its entries as an unapproved criteria draft revision, approves no criteria, converts no advisor notes, and starts no porting; criteria approval remains the owner gate on the proof detail',
        }
      : {}),
    sliceReports: prepared.slices.map((slice) => ({
      key: slice.key,
      aliases: slice.aliases,
      filesIncluded: slice.report.filesIncluded,
      filesCut: slice.report.filesCut,
      charsIncluded: slice.report.charsIncluded,
      charsCut: slice.report.charsCut,
      charsWindowCut: slice.report.charsWindowCut,
      truncated: slice.report.truncated,
      missingPaths: slice.report.missingPaths,
      pastEndCitations: slice.report.pastEndCitations,
      ...(slice.targetEvidenceUnavailable === undefined
        ? {}
        : { targetEvidenceUnavailable: slice.targetEvidenceUnavailable }),
    })),
    dryRun,
  })
}
