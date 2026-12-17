import type {
  BehaviourCheck,
  IndependentAcceptance,
  Leanness,
  OwnerConfirmation,
  Parity,
  PortItem,
  ProofException,
  QueueRecord,
  TicketRef,
  TierConformance,
  TierPointer,
} from '../../shared/contracts.ts'
import type { Status } from '../../shared/vocab.ts'
import { type AbsorptionState, absorptionStateFor } from '../absorption/rules.ts'
import { orderQueuedItems, type QueueBlocker, queueBlockers } from '../queue/ordering.ts'
import { loadQueueRecordForView } from '../queue/store.ts'
import { isValidationSimulationItem, loadPortItems } from '../registry/items.ts'
import type { ProofTrustOptions } from '../status/engine.ts'
import { BOARD_COLUMN_LABELS, BOARD_COLUMNS, type BoardColumn, deriveBoardState } from './derive.ts'
import { registryProofAssessment, registryProofContextForItems } from './registry-blockers.ts'

/**
 * The one work view behind the board and the items list (ticket #72). Both
 * surfaces read this builder, so they share one ordering (the queue order of
 * ticket #71 over every registry item) and one derived status (the status
 * engine, with the board column derived beside it). Skipped items stay
 * visible as items rows with no board column: the board is the work
 * pipeline, and skipped work has left it without becoming done.
 */

export interface WorkRow {
  itemId: string
  title: string
  area: string
  parity: Parity
  status: Status
  statusReason: string
  /** The derived board column, or null for a skipped item (no card). */
  column: BoardColumn | null
  columnReason: string
  blockers: string[]
  proofBlockers: string[]
  gateBlockers: string[]
  absorptionBlockers: string[]
  /** Revalidated absorption provenance for this item, or null when none is recorded. */
  absorption: AbsorptionState | null
  queueBlockers: QueueBlocker[]
  queueState: 'waiting' | 'assigned' | 'not-queued'
  /** True when this row's queue state came from a validation simulation. */
  validationOnly?: boolean
  /** Zero-based position in the shared queue order. */
  position: number
  assignee: string | null
  assignedAt: string | null
  hasProof: boolean
  /** Source nodes this item traces to (ticket #14); empty on hand-written items. */
  sourceNodeIds: string[]
  /** Tier positions from mining; empty when the item carries none. */
  tierPointers: TierPointer[]
  /** Evidence pointers from mining; empty when the item carries none. */
  evidence: string[]
  /** Per-tier conformance from the proof record; empty without proof. */
  tiers: TierConformance[]
  /** Behaviour checks from the proof record; empty without proof. */
  behaviourChecks: BehaviourCheck[]
  /** Verifier-owned independent acceptance evidence, kept distinct from implementation checks. */
  independentAcceptance: IndependentAcceptance | null
  exceptions: ProofException[]
  exceptionCount: number
  unapprovedExceptionCount: number
  leanness: Leanness | null
  ownerConfirmation: OwnerConfirmation | null
  tickets: TicketRef[]
  /** Who works this item (ticket #16), or null until set. */
  who: 'owner' | 'agent' | null
  parentId: string | null
  decisionRefs: string[]
  /** A stored legacy status override, display only (ticket #16); null when none. */
  legacyOverride: { status: Status; reason: string; by: string; at: string } | null
  /** Link provenances on this item, for the provenance filter (ticket #16). */
  linkProvenances: string[]
  /** Criteria revision and advisor-note disposition counts (ticket #16). */
  criteriaRevision: number | null
  advisorPendingCount: number
  advisorConvertedCount: number
  advisorWaivedCount: number
  /** The derived migration unit key (ticket #147); null on legacy items. */
  unitKey: string | null
}

export interface BoardColumnView {
  id: BoardColumn
  label: string
  cards: WorkRow[]
}

export interface WorkView {
  /** Every registry item in shared queue order. */
  rows: WorkRow[]
  /** The board cards: rows with a column, in the same shared order. */
  cards: WorkRow[]
  columns: BoardColumnView[]
  /** Distinct Tier 0 areas among the cards, in first-seen order. */
  areas: string[]
}

/** Build the shared view from already-loaded items and queue record. */
export function buildWorkView(
  items: readonly PortItem[],
  queue: QueueRecord,
  registryDir?: string,
  trustOptions?: ProofTrustOptions,
): WorkView {
  const order = orderQueuedItems(items)
  const positions = new Map(order.map((itemId, index) => [itemId, index]))
  const byId = new Map(items.map((item) => [item.id, item]))
  const entriesById = new Map(queue.entries.map((entry) => [entry.itemId, entry]))
  const absorptionContext =
    registryDir === undefined
      ? undefined
      : registryProofContextForItems(registryDir, items, {
          validationForItem: (item) => isValidationSimulationItem(registryDir, item),
        })

  const rows: WorkRow[] = [...items]
    .sort((a, b) => (positions.get(a.id) ?? 0) - (positions.get(b.id) ?? 0))
    .map((item) => {
      const entry = entriesById.get(item.id)
      const validation = registryDir !== undefined && isValidationSimulationItem(registryDir, item)
      const ready = entry === undefined ? [] : queueBlockers(item, byId, registryDir)
      const assessment =
        registryDir === undefined
          ? {
              blockers:
                item.proof === undefined
                  ? []
                  : trustOptions?.trustedLegacyQualification === true
                    ? []
                    : ['proof qualification requires the workspace qualification record'],
              trustedLegacyQualification: trustOptions?.trustedLegacyQualification === true,
            }
          : registryProofAssessment(registryDir, item, { validation })
      const derivedOptions: ProofTrustOptions = {
        trustedLegacyQualification: assessment.trustedLegacyQualification,
        absorptionItems: items,
        ...(validation ? { validation: true } : {}),
        ...(absorptionContext === undefined
          ? {}
          : {
              registryProofBlockersById: absorptionContext.registryProofBlockersById,
              trustedLegacyQualificationById: absorptionContext.trustedLegacyQualificationById,
              ownerIdentityId: absorptionContext.ownerIdentityId,
            }),
        ...(registryDir === undefined && trustOptions?.trustedLegacyQualificationById !== undefined
          ? { trustedLegacyQualificationById: trustOptions.trustedLegacyQualificationById }
          : {}),
        ...(registryDir === undefined && trustOptions?.registryProofBlockersById !== undefined
          ? { registryProofBlockersById: trustOptions.registryProofBlockersById }
          : {}),
      }
      const derived = deriveBoardState(
        item,
        entry,
        ready.map((blocker) => blocker.message),
        assessment.blockers,
        derivedOptions,
      )
      const absorption = absorptionStateFor(item, derivedOptions)
      const exceptions = item.proof?.exceptions ?? []
      const skipped = derived.status === 'skipped'
      return {
        itemId: item.id,
        title: item.title,
        area: item.area,
        parity: item.parity,
        status: derived.status,
        statusReason: derived.statusReason,
        column: skipped ? null : derived.column,
        columnReason: skipped ? 'Skipped items do not appear on the board.' : derived.reason,
        blockers: derived.blockers,
        proofBlockers: derived.proofBlockers,
        gateBlockers: derived.gateBlockers,
        absorptionBlockers: derived.absorptionBlockers,
        absorption: absorbedView(absorption),
        queueBlockers: ready,
        queueState: entry?.state ?? 'not-queued',
        ...(validation || item.proof?.validationOnly === true || entry?.validationOnly === true
          ? { validationOnly: true }
          : {}),
        position: positions.get(item.id) ?? Number.MAX_SAFE_INTEGER,
        assignee: entry?.assignment?.agentId ?? null,
        assignedAt: entry?.assignment?.assignedAt ?? null,
        hasProof: item.proof !== undefined,
        sourceNodeIds: [...item.sourceNodeIds],
        tierPointers: (item.tierPointers ?? []).map((pointer) => ({ ...pointer })),
        evidence: [...(item.evidence ?? [])],
        tiers: (item.proof?.tiers ?? []).map((tier) => ({ ...tier })),
        behaviourChecks: (item.proof?.behaviourChecks ?? []).map((check) => ({ ...check })),
        independentAcceptance:
          item.proof?.independentAcceptance === undefined ? null : item.proof.independentAcceptance,
        exceptions: exceptions.map((exception) => ({ ...exception })),
        exceptionCount: exceptions.length,
        unapprovedExceptionCount: exceptions.filter((exception) => exception.approver === undefined)
          .length,
        leanness: item.proof?.leanness === undefined ? null : { ...item.proof.leanness },
        ownerConfirmation:
          item.proof?.ownerConfirmation === undefined ? null : { ...item.proof.ownerConfirmation },
        tickets: item.tickets.map((ticket) => ({ ...ticket })),
        who: item.who ?? null,
        parentId: item.parentId ?? null,
        decisionRefs: [...(item.decisionRefs ?? [])],
        legacyOverride: item.statusOverride === undefined ? null : { ...item.statusOverride },
        linkProvenances: item.links.map((link) => link.provenance),
        criteriaRevision: item.criteria?.revision ?? null,
        advisorPendingCount: (item.criteria?.advisorNotes ?? []).filter(
          (note) => note.disposition === undefined,
        ).length,
        advisorConvertedCount: (item.criteria?.advisorNotes ?? []).filter(
          (note) => note.disposition?.kind === 'converted',
        ).length,
        advisorWaivedCount: (item.criteria?.advisorNotes ?? []).filter(
          (note) => note.disposition?.kind === 'waived',
        ).length,
        unitKey: item.unitKey ?? null,
      }
    })

  const cards = rows.filter((row) => row.column !== null)
  const columns: BoardColumnView[] = BOARD_COLUMNS.map((id) => ({
    id,
    label: BOARD_COLUMN_LABELS[id],
    cards: cards.filter((card) => card.column === id),
  }))
  const areas: string[] = []
  for (const card of cards) {
    if (!areas.includes(card.area)) areas.push(card.area)
  }
  return { rows, cards, columns, areas }
}

/** Load the shared view from a registry folder (items plus queue record). */
export function loadWorkView(registryDir: string): WorkView {
  return buildWorkView(loadPortItems(registryDir), loadQueueRecordForView(registryDir), registryDir)
}

function absorbedView(state: AbsorptionState | null): AbsorptionState | null {
  return state?.present === true ? state : null
}
