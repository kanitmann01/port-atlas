import type { PortItem, QueueEntry } from '../../shared/contracts.ts'
import type { Status } from '../../shared/vocab.ts'
import { criteriaGate } from '../criteria/gate.ts'
import {
  deriveStatus,
  isExceptedProof,
  proofBlockers,
  type StatusCountInput,
} from '../status/engine.ts'

/**
 * Board columns (ticket #72), derived, never set by hand. The column is a pure
 * function of the queue assignment (#71), the proof record (#67) and the
 * criteria gate (#70); dragging or a status override can never manufacture
 * done. Rules, first match wins:
 *
 *  1. Done: the proof record has no blockers AND the status engine verifies
 *     the item. The conjunction matters: a `verified` status override with
 *     incomplete proof derives verified in the engine (rule 1 there), so
 *     proof completeness is checked here too, not trusted from the status.
 *  2. Blocked (gate bypass): a `verified` status override while the proof is
 *     incomplete or absent. The attempt stays visible, with the proof gaps.
 *  3. Blocked (returned proof fails): a proof record is present with any
 *     blocker other than the missing owner confirmation: a failing check, no
 *     checks, a missing tier, an unapproved exception, an unapproved
 *     leanness breach, or unrecorded leanness. Criteria gate blockers ride
 *     along when the gate also fails. An agent return with failing or
 *     missing proof lands here, never back in progress.
 *  4. Blocked (gate): the criteria gate fails while an agent holds the job
 *     sheet, or while returned proof otherwise awaits owner confirmation.
 *  5. Being checked: returned proof passes apart from the owner's separate
 *     confirmation, which is the only remaining blocker.
 *  6. In progress: an agent holds the job sheet and no proof has returned.
 *  7. Waiting: everything else (queued, not yet queued, or held by a
 *     dependency). The ready blockers, or the gate blockers when the item is
 *     not queued, name why it waits.
 */

/**
 * Whether the board derivation puts this item in Done: complete proof plus a
 * verified derivation, so a bare verified status override never counts.
 */
export function isProofVerifiedDone(item: PortItem): boolean {
  return deriveBoardState(item, undefined).column === 'done'
}

/**
 * The count-bucket input for one item: proof-verified Done items count as
 * verified (excepted ones stay visible); a lifecycle `verified` that the
 * board does not call Done (for example a bare override) counts as
 * in-progress work, never as done.
 */
export function proofDoneCountInput(item: PortItem): StatusCountInput {
  const derived = deriveBoardState(item, undefined)
  const done = derived.column === 'done'
  return {
    status: done ? 'verified' : derived.status === 'verified' ? 'inreview' : derived.status,
    excepted: done && isExceptedProof(item.proof),
  }
}

export const BOARD_COLUMNS = ['waiting', 'in-progress', 'being-checked', 'blocked', 'done'] as const
export type BoardColumn = (typeof BOARD_COLUMNS)[number]

export const BOARD_COLUMN_LABELS = {
  waiting: 'Waiting',
  'in-progress': 'In progress',
  'being-checked': 'Being checked',
  blocked: 'Blocked',
  done: 'Done',
} as const satisfies Record<BoardColumn, string>

export interface BoardDerivation {
  column: BoardColumn
  reason: string
  /** Every reason the item sits in this column, in reader order. */
  blockers: string[]
  proofBlockers: string[]
  gateBlockers: string[]
  status: Status
  statusReason: string
}

const OWNER_CONFIRMATION_BLOCKER = 'owner confirmation is missing'

/**
 * Derive one item's board column. `readyBlockers` are the queue readiness
 * messages for a queued item (dependency or gate, from the queue rules);
 * callers pass them only for queued entries.
 */
export function deriveBoardState(
  item: PortItem,
  queueEntry: QueueEntry | undefined,
  readyBlockers: readonly string[] = [],
): BoardDerivation {
  const derived = deriveStatus(item, [])
  const gate = criteriaGate(item.criteria)
  const allProofBlockers = item.proof === undefined ? [] : proofBlockers(item.proof)
  const substantive = allProofBlockers.filter((blocker) => blocker !== OWNER_CONFIRMATION_BLOCKER)
  const proofComplete = item.proof !== undefined && allProofBlockers.length === 0
  const awaitingOwner =
    item.proof !== undefined &&
    substantive.length === 0 &&
    allProofBlockers.includes(OWNER_CONFIRMATION_BLOCKER)
  const assigned = queueEntry?.state === 'assigned'
  const base = {
    proofBlockers: allProofBlockers,
    gateBlockers: gate.blockers,
    status: derived.status,
    statusReason: derived.reason,
  }

  // 1. Done, through proof and owner confirmation only.
  if (proofComplete && derived.status === 'verified') {
    return { ...base, column: 'done', reason: derived.reason, blockers: [] }
  }

  // 2. Blocked: a hand-set verified override cannot bypass the proof gates.
  if (item.statusOverride?.status === 'verified') {
    const blockers = [
      'status override sets verified without a complete proof record, so the item cannot be done',
      ...allProofBlockers,
    ]
    return {
      ...base,
      column: 'blocked',
      reason: 'Blocked: a status override cannot mark work done without complete proof.',
      blockers,
    }
  }

  // 3. Blocked: returned proof with failing or missing parts.
  if (item.proof !== undefined && substantive.length > 0) {
    return {
      ...base,
      column: 'blocked',
      reason: 'Blocked: returned proof has failing or missing parts.',
      blockers: [...allProofBlockers, ...(gate.passes ? [] : gate.blockers)],
    }
  }

  // 4. Blocked: the criteria gate fails under a holder or a returned proof.
  if (!gate.passes && (assigned || awaitingOwner)) {
    return {
      ...base,
      column: 'blocked',
      reason: 'Blocked: the criteria gate does not pass.',
      blockers: [...gate.blockers, ...(awaitingOwner ? [OWNER_CONFIRMATION_BLOCKER] : [])],
    }
  }

  // 5. Being checked: only the owner's confirmation is outstanding.
  if (awaitingOwner) {
    return {
      ...base,
      column: 'being-checked',
      reason: 'Being checked: proof passes apart from owner confirmation.',
      blockers: [...allProofBlockers],
    }
  }

  // 6. In progress: assigned, no proof returned yet.
  if (assigned) {
    return {
      ...base,
      column: 'in-progress',
      reason: `In progress: assigned to ${queueEntry?.assignment?.agentId ?? 'an agent'}.`,
      blockers: [],
    }
  }

  // 7. Waiting.
  return {
    ...base,
    column: 'waiting',
    reason: queueEntry === undefined ? 'Waiting: not assigned yet.' : 'Waiting in the queue.',
    blockers: readyBlockers.length > 0 ? [...readyBlockers] : [...gate.blockers],
  }
}
