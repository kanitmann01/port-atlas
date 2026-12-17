import type { AcceptanceCriteria, PortItem } from '../../shared/contracts.ts'
import {
  gateRecordIsValidationOnly,
  gateRecordRefusalReason,
  isValidationOnlyAttribution,
} from '../../shared/gate-authority.ts'

/**
 * The criteria gate state for one item: the queryable record later queue
 * assignment (#71) reads. `passes` is the predicate; `blockers` names every
 * reason it does not, in the order a reader meets them.
 */
export interface CriteriaGateOptions {
  /**
   * Evaluate an isolated validation-only item in a validation-classified
   * workspace. Validation-only criteria and approvals from the validation
   * workspace are accepted for simulation, while production views never set
   * this flag and keep blocking them.
   */
  validation?: boolean | undefined
}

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
function prerequisiteBlockers(
  criteria: AcceptanceCriteria,
  options: CriteriaGateOptions = {},
): {
  blockers: string[]
  pendingNotes: string[]
} {
  const blockers: string[] = []
  const pendingNotes: string[] = []
  if (criteria.entries.length === 0) {
    blockers.push('no criteria entries are recorded')
  }
  const entryIds = new Set(criteria.entries.map((entry) => entry.id))
  const notes =
    options.validation === true
      ? [...criteria.advisorNotes, ...(criteria.validationAdvisorNotes ?? [])]
      : criteria.advisorNotes
  for (const note of notes) {
    if (options.validation !== true && isValidationOnlyAttribution(note)) continue
    const disposition = note.disposition
    const dispositionRefusal =
      options.validation !== true &&
      disposition !== undefined &&
      gateRecordIsValidationOnly(disposition.gateRecord)
        ? `advisor note "${note.id}" disposition is validation-only`
        : undefined
    if (disposition === undefined || dispositionRefusal !== undefined) {
      pendingNotes.push(note.id)
      blockers.push(
        `advisor note "${note.id}" is neither converted to a named check nor waived by the owner`,
      )
    } else if (disposition.kind === 'converted' && !entryIds.has(disposition.criterionId)) {
      blockers.push(
        `advisor note "${note.id}" is converted to criterion "${disposition.criterionId}", which is not in the criteria`,
      )
    }
  }
  return { blockers, pendingNotes }
}

/** Content and advisor-note prerequisites, excluding approval state blockers. */
export function criteriaPrerequisiteBlockers(
  criteria: AcceptanceCriteria,
  options: CriteriaGateOptions = {},
): string[] {
  return prerequisiteBlockers(criteria, options).blockers
}

export function criteriaGate(
  criteria: AcceptanceCriteria | undefined,
  options: CriteriaGateOptions = {},
): CriteriaGateState {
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
  const { blockers, pendingNotes } = prerequisiteBlockers(criteria, options)
  let approved = criteria.approval?.revision === criteria.revision
  if (criteria.validationOnly === true && options.validation !== true) {
    approved = false
    blockers.push(
      `criteria revision ${criteria.revision} is validation-only and is not production criteria`,
    )
  }
  if (criteria.approval === undefined) {
    blockers.push(`criteria revision ${criteria.revision} is not approved by the owner`)
  } else {
    const refusal = gateRecordRefusalReason(
      criteria.approval.gateRecord,
      `criteria revision ${criteria.approval.revision} approval`,
      { validation: options.validation },
    )
    if (refusal !== undefined) {
      approved = false
      blockers.push(refusal)
    } else if (!approved) {
      blockers.push(
        `approval is for revision ${criteria.approval.revision}, not the current revision ${criteria.revision}`,
      )
    }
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
export function isCriteriaGatePassed(item: PortItem, options: CriteriaGateOptions = {}): boolean {
  return criteriaGate(item.criteria, options).passes
}
