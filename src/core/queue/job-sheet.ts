import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { JobSheet, PortItem } from '../../shared/contracts.ts'
import { jobSheetSchema } from '../../shared/contracts.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'

/**
 * Job sheet generation (ticket #71): a pure snapshot of one item, its
 * approved criteria and its advisor dispositions, plus the generic target
 * conventions and the done meaning (the proof record requirements). The
 * store assigns the revision; the builder never reads or writes files, so
 * the same item and criteria always build the same sheet.
 */

export interface BuildJobSheetOptions {
  /** The snapshot revision the store assigns (1 for a first enqueue). */
  revision: number
  generatedAt?: string | undefined
  /** Settings name of the target project, when the caller knows it. */
  targetName?: string | undefined
  /** Settings name of the source project, when the caller knows it. */
  sourceName?: string | undefined
}

function targetConventions(targetName: string | undefined): string[] {
  const where =
    targetName === undefined
      ? 'Work only in the target (new) project'
      : `Work only in the ${targetName} (new) project`
  return [
    `${where}; never edit the source project, which stays a pinned read-only reference`,
    'Follow the target project conventions for internal code shape; internal arrangement follows the new home, not the old code',
    'Keep user-visible and contractual behaviour faithful to the source: wording people see, results, error behaviour and interfaces',
    'Keep module boundaries, connections and data mappings as the mapped tiers describe; a deviation from the map is an approved exception, not a silent change',
  ]
}

const DONE_MEANING = [
  'Behaviour checks run against the new code pass per criterion (unit, integration, or recorded manual scenario), with evidence recorded per criterion',
  'Graph conformance is matched at every tier (capability, component, code connections, data points), genuinely-not-applicable with a recorded structural rationale plus structured basis and evidence support grounded in the mapped slice and approved by the owner, or excepted only with an owner-approved exception; mismatched, missing expected functionality and extraction-unavailable block Done, and unresolved extraction gaps block complete capability conformance',
  'Every deliberate difference is an approved exception kept visible on the item',
  'Leanness is recorded for the item, and any breach is approved by the owner',
  'The owner confirms done as the final gate; no agent and no passing check can declare done alone',
]

export function buildJobSheet(item: PortItem, options: BuildJobSheetOptions): JobSheet {
  const criteria = item.criteria
  const sheet: JobSheet = {
    itemId: item.id,
    title: item.title,
    area: item.area,
    revision: options.revision,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    criteriaRevision: criteria?.revision ?? 0,
    sourcePointers: [...item.sourceNodeIds],
    behaviourToPreserve: (criteria?.entries ?? []).map((entry) => ({
      criterionId: entry.id,
      tier: entry.tier,
      currentBehaviour: entry.currentBehaviour,
      expectedBehaviour: entry.expectedBehaviour,
      evidence: [...entry.evidence],
    })),
    targetConventions: targetConventions(options.targetName),
    doneMeaning: [...DONE_MEANING],
    // Only owner-approved exceptions are handed over; an unapproved proof
    // exception blocks done elsewhere and must not read as permission here.
    approvedExceptions: (item.proof?.exceptions ?? [])
      .filter((exception) => exception.approver !== undefined)
      .map((exception) => ({ ...exception })),
    advisorDispositions: (criteria?.advisorNotes ?? []).map((note) => ({
      noteId: note.id,
      text: note.text,
      ...(note.disposition === undefined ? {} : { disposition: note.disposition }),
    })),
  }
  return jobSheetSchema.parse(sheet)
}

/**
 * Resolve a path the way the file system would: the real path of the nearest
 * existing ancestor, with the missing tail appended lexically. A junction
 * into the source therefore still resolves inside the source even when the
 * final target folder does not exist yet.
 */
function realPath(value: string): string {
  const absolute = resolve(value)
  const missing: string[] = []
  let cursor = absolute
  for (;;) {
    try {
      const real = realpathSync.native(cursor)
      return missing.length === 0 ? real : join(real, ...missing.reverse())
    } catch {
      const parent = dirname(cursor)
      if (parent === cursor) return absolute
      missing.push(basename(cursor))
      cursor = parent
    }
  }
}

function sameSpelling(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** True when `candidate` is `root` itself or lives underneath it. */
export function isPathInsideOrEqual(candidate: string, root: string): boolean {
  const target = realPath(candidate)
  const base = realPath(root)
  if (sameSpelling(target, base)) return true
  const rel = relative(base, target)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * Refuse an execution target inside the source checkout (ticket #71): the
 * source is pinned and read-only, so no assignment may point its working
 * folder at the source itself or anywhere under it, however the path is
 * spelled (relative hops, junctions, case on Windows).
 */
export function assertExecutionTargetAllowed(targetPath: string, sourcePath: string): void {
  if (!isPathInsideOrEqual(targetPath, sourcePath)) return
  const resolved = realPath(targetPath)
  throw new AtlasError({
    code: ATLAS_CODES.queueTargetInSource,
    message: `Refusing to assign work inside the source checkout: ${resolved}`,
    why: `the execution target resolves inside the pinned source at ${realPath(sourcePath)}, and the source is read-only`,
    fix: 'Point the assignment at the target (new) project folder instead',
    preserved: 'nothing was assigned and the queue is unchanged',
  })
}
