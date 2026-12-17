import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { BOARD_COLUMN_LABELS } from '../../core/board/derive.ts'
import {
  registryProofAssessment,
  registryProofContextForItems,
} from '../../core/board/registry-blockers.ts'
import { loadWorkView } from '../../core/board/view.ts'
import { criteriaGate } from '../../core/criteria/gate.ts'
import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { gateRecordFor, isKnownProxyActor } from '../../core/identity/store.ts'
import { proofDigest } from '../../core/proof/digest.ts'
import { queueView } from '../../core/queue/store.ts'
import { deriveMigrationUnit, loadSelectionGraph } from '../../core/registry/derive-units.ts'
import {
  editItemFields,
  recordItemSkip,
  setItemWho,
  whoRepositoryLabel,
} from '../../core/registry/item-writes.ts'
import {
  findPortItem,
  isValidationSimulationItem,
  loadPortItems,
} from '../../core/registry/items.ts'
import { seedTier0Items } from '../../core/registry/seed.ts'
import { deriveStatus } from '../../core/status/engine.ts'
import { repositoryByRole } from '../../core/workspace/config.ts'
import type { Edge, Node, NodeRepo } from '../../shared/contracts.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { openGraphStore } from '../graph-facts.ts'
import { authorizeRequest, refuseValidationIdentity, requestIdentity } from '../identity.ts'
import { failWithCode } from '../security.ts'

/**
 * The item routes (tickets #95 and #120):
 * - POST /api/items/seed-tier0
 *     { createdIds, skipped: [{ nodeId, reason }], sourceRepo }
 *   Seeds one port item per source Tier 0 capability of the current build
 *   through the registry loader and saver; see core registry seed.ts.
 * - POST /api/items/select { nodeIds?, featureIds? }
 *     { kind: 'unit', itemId, unitKey, sourceNodeIds } or
 *     { kind: 'candidates', units: [{ unitKey, file, nodeCount }] }
 *   Derives the executable migration unit for an owner selection (ticket
 *   #146) through core registry derive-units.ts: one source file per unit,
 *   nothing written when the selection spans several files or overlaps an
 *   existing item. At least one of nodeIds or featureIds is required.
 * - GET /api/items/:id
 *     { itemId, item, proof, proofPresent, proofDigest,
 *       authoritativeValidation, independentAcceptance, criteria, criteriaRevision, gate, queue,
 *       board, lifecycle }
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

const skipBodySchema = z.object({ by: z.string().min(1), decisionRef: z.string() })
const selectBodySchema = z.object({
  nodeIds: z.array(z.string().min(1)).optional(),
  featureIds: z.array(z.string().min(1)).optional(),
})
const whoBodySchema = z.object({ by: z.string().min(1), who: z.enum(['owner', 'agent']) })
const editItemBodySchema = z
  .object({
    by: z.string().min(1),
    title: z.string().min(1).optional(),
    area: z.string().min(1).optional(),
    who: z.enum(['owner', 'agent']).optional(),
  })
  .strict()

async function parseJsonBody(c: Context): Promise<unknown> {
  const text = await c.req.text()
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

function badItemBody(c: Context, error: z.ZodError): Response {
  return failWithCode(c, {
    code: SERVER_CODES.badRequest,
    message: 'The item request body is not valid',
    why: error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; '),
    fix: 'Send by with the documented fields; gate fields (proof, criteria, approvals) are never editable here',
  })
}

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

  const cardFor = (itemId: string) =>
    loadWorkView(registryDir).rows.find((row) => row.itemId === itemId) ?? null

  // Work-queue writes (ticket #16): skip with a decision reference (a skip
  // without one is refused by the core writer), who, and non-gate edits.
  // No route here sets a status override, and none touches gate fields.
  app.post('/api/items/:id/skip', async (c) => {
    const itemId = c.req.param('id')
    const parsed = skipBodySchema.safeParse(await parseJsonBody(c))
    if (!parsed.success) return badItemBody(c, parsed.error)
    try {
      const identity = requestIdentity(c, context)
      recordItemSkip({
        registryDir,
        itemId,
        decisionRef: parsed.data.decisionRef,
        by: parsed.data.by,
        identity: identity.id,
      })
      return c.json({ card: cardFor(itemId) })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/items/:id/who', async (c) => {
    const itemId = c.req.param('id')
    const parsed = whoBodySchema.safeParse(await parseJsonBody(c))
    if (!parsed.success) return badItemBody(c, parsed.error)
    try {
      const identity = requestIdentity(c, context)
      setItemWho({
        registryDir,
        itemId,
        who: parsed.data.who,
        by: parsed.data.by,
        identity: identity.id,
      })
      return c.json({
        card: cardFor(itemId),
        // Label apply has no server capability yet (ticket #16 follow-up):
        // the offer is named honestly and nothing is applied here.
        labelOffer: {
          label: whoRepositoryLabel(parsed.data.who),
          applied: false,
          note: 'Repository label apply is not available in this build; apply the label on the linked ticket in GitHub.',
        },
      })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.patch('/api/items/:id', async (c) => {
    const itemId = c.req.param('id')
    const parsed = editItemBodySchema.safeParse(await parseJsonBody(c))
    if (!parsed.success) return badItemBody(c, parsed.error)
    try {
      const identity = requestIdentity(c, context)
      editItemFields({ registryDir, itemId, ...parsed.data, identity: identity.id })
      return c.json({ card: cardFor(itemId) })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  // Derive one migration unit from an owner selection (ticket #146):
  // node ids and/or discovered feature ids in, the per-file unit (or the
  // per-file candidates, writing nothing) out. Registered beside the seed
  // route, before the item read, so the literal segment wins.
  app.post('/api/items/select', async (c) => {
    const parsed = selectBodySchema.safeParse(await parseJsonBody(c))
    if (!parsed.success) return badItemBody(c, parsed.error)
    const nodeIds = parsed.data.nodeIds ?? []
    const featureIds = parsed.data.featureIds ?? []
    if (nodeIds.length === 0 && featureIds.length === 0) {
      return failWithCode(c, {
        code: SERVER_CODES.badRequest,
        message: 'A selection needs at least one node id or feature id',
        why: 'neither nodeIds nor featureIds named anything to derive a unit from',
        fix: 'Send nodeIds, featureIds, or both, then retry',
      })
    }
    try {
      const { identity, authorization } = authorizeRequest(c, context, 'item.edit')
      const refused = refuseValidationIdentity(c, context, identity, 'select migration units')
      if (refused !== null) return refused
      const validationGateRecord = authorization.validationOnly
        ? gateRecordFor(authorization, {
            at: new Date().toISOString(),
            decision: 'migration unit derived',
          })
        : undefined
      const sourceRepo = repositoryByRole(context.workspace.config, 'source').name
      const store = openGraphStore(context.workspace)
      let nodes: Node[]
      let edges: Edge[]
      try {
        if (store === null || store.currentBuild() === null) {
          throw new AtlasError({
            code: ATLAS_CODES.noBuild,
            message: 'No graph build to derive a migration unit from',
            why: 'There is no current graph build, so there are no source nodes to select from',
            fix: 'Build the graph first, then select what moves',
            preserved: 'nothing was changed: no item was written',
          })
        }
        const graph = loadSelectionGraph(store, {
          registryDir,
          sourceRepo,
          selectedNodeIds: nodeIds,
          featureIds,
        })
        nodes = graph.nodes
        edges = graph.edges
      } finally {
        store?.close()
      }
      const result = deriveMigrationUnit({
        registryDir,
        sourceRepo,
        nodes,
        edges,
        selectedNodeIds: nodeIds,
        featureIds,
        ...(authorization.validationOnly ? { validationOnly: true } : {}),
        ...(validationGateRecord === undefined ? {} : { gateRecord: validationGateRecord }),
      })
      return c.json(result)
    } catch (error) {
      return failFromError(c, error)
    }
  })

  // Seed port items from Tier 0 capabilities (ticket #120): one item per
  // Capability node of the configured source repository in the current
  // build, through the same registry loader and saver every other writer
  // uses. Registered before the item read so the literal segment wins.
  // No current build, or a build with no source Tier 0 capability, refuses
  // coded and writes nothing; already-covered capabilities are skipped.
  app.post('/api/items/seed-tier0', (c) => {
    try {
      const { identity, authorization } = authorizeRequest(c, context, 'item.edit')
      const refused = refuseValidationIdentity(c, context, identity, 'seed port items')
      if (refused !== null) return refused
      const validationGateRecord = authorization.validationOnly
        ? gateRecordFor(authorization, {
            at: new Date().toISOString(),
            decision: 'tier0 items seeded',
          })
        : undefined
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
          ...(authorization.validationOnly ? { validationOnly: true } : {}),
          ...(validationGateRecord === undefined ? {} : { gateRecord: validationGateRecord }),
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
      const validation = isValidationSimulationItem(registryDir, item)
      const gate = criteriaGate(item.criteria, { validation })
      // No synced ticket facts are passed, matching every existing caller.
      const allItems = loadPortItems(registryDir)
      const proofContext = registryProofContextForItems(registryDir, allItems, {
        validationForItem: (entryItem) => isValidationSimulationItem(registryDir, entryItem),
      })
      const assessment = registryProofAssessment(registryDir, item, { validation })
      const lifecycle = deriveStatus(item, [], assessment.blockers, {
        trustedLegacyQualification: assessment.trustedLegacyQualification,
        absorptionItems: allItems,
        validation,
        ...proofContext,
      })
      const column = row?.column ?? null
      const approvalActors = [
        ...(item.criteria?.approval === undefined ? [] : [item.criteria.approval.by]),
        ...(item.criteria?.advisorNotes ?? []).flatMap((note) =>
          note.disposition === undefined ? [] : [note.disposition.by],
        ),
        ...(item.proof?.exceptions ?? []).flatMap((exception) =>
          exception.approver === undefined ? [] : [exception.approver],
        ),
        ...(item.proof?.leanness?.breachApprover === undefined
          ? []
          : [item.proof.leanness.breachApprover]),
        ...(item.proof?.ownerConfirmation === undefined ? [] : [item.proof.ownerConfirmation.by]),
      ]
      const historicalProxyActors = [...new Set(approvalActors.filter(isKnownProxyActor))]
      const approvalAnnotations = historicalProxyActors.map((actor) => ({
        kind: 'proxy-action',
        derived: true,
        proxyActors: [actor],
        message: `Historical proxy action by ${actor}; it is not human owner ratification.`,
      }))
      return c.json({
        itemId: item.id,
        item,
        proof: item.proof ?? null,
        proofPresent: item.proof !== undefined,
        proofDigest: item.proof === undefined ? null : proofDigest(item.proof),
        absorption: row?.absorption ?? null,
        leanness: item.proof?.leanness ?? null,
        authoritativeValidation: item.proof?.authoritativeValidation ?? null,
        independentAcceptance: item.proof?.independentAcceptance ?? null,
        criteria: item.criteria ?? null,
        criteriaRevision: item.criteria?.revision ?? null,
        gate,
        approvalAnnotations,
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
          absorptionBlockers: row?.absorptionBlockers ?? [],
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
