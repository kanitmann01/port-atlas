import type { Context, Hono } from 'hono'
import { BOARD_COLUMN_LABELS } from '../../core/board/derive.ts'
import { loadWorkView } from '../../core/board/view.ts'
import { criteriaGate } from '../../core/criteria/gate.ts'
import { AtlasError } from '../../core/errors.ts'
import { proofDigest } from '../../core/proof/digest.ts'
import { queueView } from '../../core/queue/store.ts'
import { findPortItem } from '../../core/registry/items.ts'
import { seedTier0Items } from '../../core/registry/seed.ts'
import { deriveStatus } from '../../core/status/engine.ts'
import { repositoryByRole } from '../../core/workspace/config.ts'
import type { NodeRepo } from '../../shared/contracts.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { openGraphStore } from '../graph-facts.ts'
import { failWithCode } from '../security.ts'

/**
 * The item routes (tickets #95 and #120):
 * - POST /api/items/seed-tier0
 *     { createdIds, skipped: [{ nodeId, reason }], sourceRepo }
 *   Seeds one port item per source Tier 0 capability of the current build
 *   through the registry loader and saver; see core registry seed.ts.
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

  // Seed port items from Tier 0 capabilities (ticket #120): one item per
  // Capability node of the configured source repository in the current
  // build, through the same registry loader and saver every other writer
  // uses. Registered before the item read so the literal segment wins.
  // No current build, or a build with no source Tier 0 capability, refuses
  // coded and writes nothing; already-covered capabilities are skipped.
  app.post('/api/items/seed-tier0', (c) => {
    try {
      const sourceRepo = repositoryByRole(context.workspace.config, 'source').name
      const store = openGraphStore(context.workspace)
      let result: ReturnType<typeof seedTier0Items>
      try {
        const build = store?.currentBuild() ?? null
        result = seedTier0Items({
          registryDir,
          sourceRepo,
          capabilities:
            store === null || build === null
              ? null
              : store.listNodes({ repo: sourceRepo as NodeRepo, kind: 'Capability' }).nodes,
        })
      } finally {
        store?.close()
      }
      return c.json({
        createdIds: result.createdIds,
        skipped: result.skipped,
        sourceRepo: result.sourceRepo,
      })
    } catch (error) {
      return failFromError(c, error)
    }
  })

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
