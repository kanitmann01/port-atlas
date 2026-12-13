import type { PreparedRun } from './run-plan.ts'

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
    return parts.join('  ')
  })
}

export function preflightText(prepared: PreparedRun): string {
  const lines = [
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
      'next        proposals land in Review; accepting a mined entry creates its port item and starts no porting (criteria drafting and the advisor gate follow mining)',
    )
  }
  return [...lines, ...sliceLines(prepared)].join('\n')
}

export function preflightJson(prepared: PreparedRun, dryRun: boolean): string {
  return JSON.stringify({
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
          note: 'Accepting a mined entry in Review creates its port item and starts no porting: criteria drafting and the advisor gate follow mining',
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
    })),
    dryRun,
  })
}
