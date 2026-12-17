import type { PortItem, QueueEntry } from '../../shared/contracts.ts'
import type { Status } from '../../shared/vocab.ts'
import { type AbsorptionState, absorptionStateFor } from '../absorption/rules.ts'
import { criteriaGate } from '../criteria/gate.ts'
import { isValidationWorkspace } from '../identity/store.ts'
import { loadPortItems } from '../registry/items.ts'
import {
  deriveStatus,
  isExceptedProof,
  type ProofTrustOptions,
  proofBlockers,
  type StatusCountInput,
} from '../status/engine.ts'
import { registryProofAssessment, registryProofContextForItems } from './registry-blockers.ts'

/**
 * Board columns (ticket #72), derived, never set by hand. The column is a pure
 * function of the queue assignment (#71), the proof record (#67) and the
 * criteria gate (#70); dragging or a status override can never manufacture
 * done. Rules, first match wins:
 *
 *  1. Done: the proof record has no blockers AND the status engine verifies
 *     the item. A stored legacy status override derives nothing here
 *     (ticket #16): it moves no item to Done or Blocked.
 *  2. Blocked (returned proof fails): a proof record is present with any
 *     blocker other than the missing owner confirmation: a failing check, no
 *     checks, a missing tier, an unapproved exception, an unapproved
 *     leanness breach, or unrecorded leanness. Criteria gate blockers ride
 *     along when the gate also fails. An agent return with failing or
 *     missing proof lands here, never back in progress.
 *  3. Blocked (gate): the criteria gate fails while an agent holds the job
 *     sheet, or while returned proof otherwise awaits owner confirmation.
 *  4. Being checked: returned proof passes apart from the owner's separate
 *     confirmation, which is the only remaining blocker.
 *  5. In progress: an agent holds the job sheet and no proof has returned.
 *  6. Waiting: everything else (queued, not yet queued, or held by a
 *     dependency). The ready blockers, or the gate blockers when the item is
 *     not queued, name why it waits.
 */

/**
 * Whether the board derivation puts this item in Done: complete proof plus a
 * verified derivation, so a bare verified status override never counts.
 */
export function isProofVerifiedDone(item: PortItem, registryDir?: string): boolean {
  if (registryDir === undefined) return false
  const validation = item.validationOnly === true && isValidationWorkspace(registryDir)
  const assessment = registryProofAssessment(registryDir, item, { validation })
  const absorptionContext =
    item.absorbedBy === undefined
      ? { validation }
      : (() => {
          const items = loadPortItems(registryDir)
          const context = registryProofContextForItems(registryDir, items, { validation })
          return {
            absorptionItems: items,
            registryProofBlockersById: context.registryProofBlockersById,
            trustedLegacyQualificationById: context.trustedLegacyQualificationById,
            ownerIdentityId: context.ownerIdentityId,
            validation,
          }
        })()
  return (
    deriveBoardState(item, undefined, [], assessment.blockers, {
      trustedLegacyQualification: assessment.trustedLegacyQualification,
      ...absorptionContext,
    }).column === 'done'
  )
}

/**
 * The count-bucket input for one item: proof-verified Done items count as
 * verified (excepted ones stay visible); a lifecycle `verified` that the
 * board does not call Done counts as in-progress work, never as done. A
 * stored legacy status override (ticket #16) changes neither count.
 */
export function proofDoneCountInput(
  item: PortItem,
  extraProofBlockers: readonly string[] = [],
  options?: ProofTrustOptions,
): StatusCountInput {
  const derived = deriveBoardState(item, undefined, [], extraProofBlockers, options)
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
  absorptionBlockers: string[]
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
  extraProofBlockers: readonly string[] = [],
  options?: ProofTrustOptions,
): BoardDerivation {
  const validation = options?.validation === true
  const derived = deriveStatus(item, [], extraProofBlockers, options)
  const gate = criteriaGate(item.criteria, { validation })
  const absorption: AbsorptionState | null = absorptionStateFor(item, options)
  const absorptionBlockers = absorption?.blockers ?? []
  const allProofBlockers = [
    ...new Set([
      ...(item.proof === undefined ? [] : proofBlockers(item.proof, item, options)),
      ...extraProofBlockers,
    ]),
  ]
  const substantive = allProofBlockers.filter((blocker) => blocker !== OWNER_CONFIRMATION_BLOCKER)
  const proofComplete =
    item.proof !== undefined && allProofBlockers.length === 0 && absorptionBlockers.length === 0
  const awaitingOwner =
    item.proof !== undefined &&
    substantive.length === 0 &&
    allProofBlockers.includes(OWNER_CONFIRMATION_BLOCKER) &&
    absorptionBlockers.length === 0
  const assigned = queueEntry?.state === 'assigned'
  const base = {
    proofBlockers: allProofBlockers,
    gateBlockers: gate.blockers,
    absorptionBlockers,
    status: derived.status,
    statusReason: derived.reason,
  }

  // 1. Done, through proof and owner confirmation only.
  if (proofComplete && derived.status === 'verified') {
    return { ...base, column: 'done', reason: derived.reason, blockers: [] }
  }

  // A stored legacy status override moves nothing (ticket #16): the
  // derivation below falls through to the proof and queue facts alone.

  // 2. Blocked: absorption coverage is incomplete, stale or awaiting owner disposal.
  if (absorptionBlockers.length > 0) {
    return {
      ...base,
      column: 'blocked',
      reason: 'Blocked: absorption provenance is incomplete or invalid.',
      blockers: [
        ...new Set([
          ...absorptionBlockers,
          ...(item.proof === undefined ? [] : allProofBlockers),
          ...(gate.passes ? [] : gate.blockers),
        ]),
      ],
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
