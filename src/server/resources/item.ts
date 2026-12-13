import type { Context, Hono } from 'hono'
import { BOARD_COLUMN_LABELS } from '../../core/board/derive.ts'
import { loadWorkView } from '../../core/board/view.ts'
import { criteriaGate } from '../../core/criteria/gate.ts'
import { AtlasError } from '../../core/errors.ts'
import { proofDigest } from '../../core/proof/digest.ts'
import { queueView } from '../../core/queue/store.ts'
import { findPortItem } from '../../core/registry/items.ts'
import { deriveStatus } from '../../core/status/engine.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { failWithCode } from '../security.ts'

/**
 * The item read route (ticket #95):
 * - GET /api/items/:id
 *     { itemId, item, proof, proofPresent, proofDigest, criteria,
 *       criteriaRevision, gate, queue, board, lifecycle }
 *
 * One governed answer for one item: the full stored item, its proof record
 * (or an explicit absence, with a null digest), its criteria with revision
 * (or an explicit absence), the criteria gate result with blockers verbatim,
 * and the queue state with assignment and queue position (or an explicit
 * not-queued state). This route is the sole issuer of the proof digest
 * (D30): the digest is computed here, server side, from the stored proof,
 * and no client-supplied digest is ever read.
 *
 * Both status vocabularies ride along, each labelled (D29): `lifecycle` is
 * the engine-derived lifecycle status and reason, derived WITHOUT synced
 * ticket facts exactly as the existing callers derive it today with
 * `deriveStatus(item, [])`, and the response says so; `board` is the derived
 * board column projection. Neither implies fresh synced facts. Passing
 * synced ticket facts at every call site is a core question flagged for the
 * owner in ticket #95; it is not implemented here.
 *
 * An unknown item id answers with the coded 404 refusal anatomy and writes
 * nothing. An invalid stored item or queue record is refused by name through
 * the same AtlasError the registry loader throws.
 */

function failFromError(c: Context, error: unknown): Response {
  if (error instanceof AtlasError) {
    return failWithCode(c, {
      code: error.code,
      message: error.message,
      why: error.why,
      fix: error.fix,
      preserved: error.preserved,
    })
  }
  throw error
}

export function itemResource(app: Hono, context: ResourceContext): void {
  const registryDir = context.workspace.registryDir

  app.get('/api/items/:id', (c) => {
    const itemId = c.req.param('id')
    try {
      const item = findPortItem(registryDir, itemId)
      if (item === null) {
        return failWithCode(c, {
          code: SERVER_CODES.itemNotFound,
          message: `No port item ${itemId}`,
          why: 'The id is not in the registry items folder',
          fix: 'Read the item ids from the registry items folder, then retry',
          preserved: 'nothing was changed',
        })
      }
      const row = loadWorkView(registryDir).rows.find((candidate) => candidate.itemId === itemId)
      const entry = queueView(registryDir).entries.find((candidate) => candidate.itemId === itemId)
      const gate = criteriaGate(item.criteria)
      // No synced ticket facts are passed, matching every existing caller.
      const lifecycle = deriveStatus(item, [])
      const column = row?.column ?? null
      return c.json({
        itemId: item.id,
        item,
        proof: item.proof ?? null,
        proofPresent: item.proof !== undefined,
        proofDigest: item.proof === undefined ? null : proofDigest(item.proof),
        criteria: item.criteria ?? null,
        criteriaRevision: item.criteria?.revision ?? null,
        gate,
        queue: {
          state: entry?.state ?? 'not-queued',
          position: entry?.position ?? null,
          assignment: entry?.assignment ?? null,
          entry: entry ?? null,
          ready: entry?.ready ?? false,
          blockers: entry?.blockers ?? [],
        },
        board: {
          vocabulary: 'board-column',
          label: 'Board column',
          column,
          columnLabel: column === null ? null : BOARD_COLUMN_LABELS[column],
          reason: row?.columnReason ?? '',
          blockers: row?.blockers ?? [],
          proofBlockers: row?.proofBlockers ?? [],
          gateBlockers: row?.gateBlockers ?? gate.blockers,
          queueBlockers: row?.queueBlockers ?? [],
        },
        lifecycle: {
          vocabulary: 'lifecycle',
          label: 'Lifecycle status, derived without ticket facts',
          derivedWithoutTicketFacts: true,
          status: lifecycle.status,
          reason: lifecycle.reason,
        },
      })
    } catch (error) {
      return failFromError(c, error)
    }
  })
}
