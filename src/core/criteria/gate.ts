import type { AcceptanceCriteria, PortItem } from '../../shared/contracts.ts'

/**
 * The criteria gate state for one item: the queryable record later queue
 * assignment (#71) reads. `passes` is the predicate; `blockers` names every
 * reason it does not, in the order a reader meets them.
 */
export interface CriteriaGateState {
  present: boolean
  revision: number | null
  /** True when an approval speaks for the current revision. */
  approved: boolean
  passes: boolean
  blockers: string[]
  /** Ids of advisor notes with no disposition yet. */
  pendingNotes: string[]
}

/**
 * The gate rules, first blocker first:
 *
 *  1. Criteria recorded at all, with at least one entry.
 *  2. Every advisor note converted to a named check (its disposition names
 *     a criterion in the entries) or waived by the owner.
 *  3. The owner approved the current revision: an approval for an older
 *     revision never passes a newer text.
 *
 * An empty blocker list is a pass. The reason for a pending note names the
 * note by id, so the refusal can be acted on without hunting.
 */
export function criteriaGate(criteria: AcceptanceCriteria | undefined): CriteriaGateState {
  if (criteria === undefined) {
    return {
      present: false,
      revision: null,
      approved: false,
      passes: false,
      blockers: ['acceptance criteria are not recorded for this item'],
      pendingNotes: [],
    }
  }
  const blockers: string[] = []
  const pendingNotes: string[] = []
  if (criteria.entries.length === 0) {
    blockers.push('no criteria entries are recorded')
  }
  const entryIds = new Set(criteria.entries.map((entry) => entry.id))
  for (const note of criteria.advisorNotes) {
    if (note.disposition === undefined) {
      pendingNotes.push(note.id)
      blockers.push(
        `advisor note "${note.id}" is neither converted to a named check nor waived by the owner`,
      )
    } else if (
      note.disposition.kind === 'converted' &&
      !entryIds.has(note.disposition.criterionId)
    ) {
      blockers.push(
        `advisor note "${note.id}" is converted to criterion "${note.disposition.criterionId}", which is not in the criteria`,
      )
    }
  }
  const approved = criteria.approval?.revision === criteria.revision
  if (criteria.approval === undefined) {
    blockers.push(`criteria revision ${criteria.revision} is not approved by the owner`)
  } else if (!approved) {
    blockers.push(
      `approval is for revision ${criteria.approval.revision}, not the current revision ${criteria.revision}`,
    )
  }
  return {
    present: true,
    revision: criteria.revision,
    approved,
    passes: blockers.length === 0,
    blockers,
    pendingNotes,
  }
}

/**
 * Whether porting may be queued for this item: the criteria gate passes.
 * This is the predicate ticket #71 consumes; it reads the stored record
 * only and never writes.
 */
export function isCriteriaGatePassed(item: PortItem): boolean {
  return criteriaGate(item.criteria).passes
}
