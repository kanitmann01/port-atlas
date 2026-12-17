import type { Context, Hono } from 'hono'
import { z } from 'zod'
import {
  approveLeannessBreach,
  approveProofException,
  approveProofInapplicability,
  confirmItemDone,
  recordAgentReturn,
} from '../../core/board/store.ts'
import { loadWorkView } from '../../core/board/view.ts'
import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { isValidationWorkspace } from '../../core/identity/store.ts'
import { proofDigest } from '../../core/proof/digest.ts'
import { featureCoverage, loadFeatures } from '../../core/registry/features.ts'
import { findPortItem, loadPortItems } from '../../core/registry/items.ts'
import { type PortItem, proofRecordWriteSchema } from '../../shared/contracts.ts'
import { proofTierSchema } from '../../shared/vocab.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { authorizeRequest } from '../identity.ts'
import { failWithCode } from '../security.ts'

/**
 * The board resources (ticket #72), the smallest operator surface for the
 * derived board and its checking gates:
 * - GET  /api/board                              { columns, cards, rows, areas }
 * - GET  /api/items                              { items, features } (same builder;
 *     `features` is the discovered-feature coverage summary of ticket #147:
 *     counts only, from featureCoverage over the one features read)
 * - POST /api/board/:itemId/return               { by, proof, expectedCriteriaRevision }
 * - POST /api/board/:itemId/approve-exception    { by, targetDifference, expectedProofDigest }
 * - POST /api/board/:itemId/approve-inapplicability { by, tier, expectedProofDigest }
 * - POST /api/board/:itemId/approve-leanness     { by, expectedProofDigest }
 * - POST /api/board/:itemId/confirm-done         { by, expectedProofDigest }
 * Board and items read one builder, so they share one ordering and one
 * derived status per item. Every write answers { card } for the stored
 * item, re-derived after the write. A return strips owner approvals from
 * the submitted proof (in the core store); only the owner actions can
 * approve an exception, approve a genuine-inapplicability tier, approve a
 * leanness breach or confirm done.
 *
 * The expected-proof guard (ticket #96, Ticket B in spec #90, decision
 * D30): each owner gate route requires the proof digest the
 * caller read from the item read route, the sole issuer. A stale digest
 * (for example after a second return from the same holder replaced the
 * proof and stripped approvals) is refused with 409 before anything is
 * written, naming the digest acted on, the current digest and the current
 * criteria revision. The digest excludes the owner approval fields, so
 * approvals themselves never rotate it; a criteria redraft also leaves it
 * unchanged, and any refusal then comes from the criteria gate instead.
 */

const gateBodySchema = z.object({
  by: z.string().min(1),
  expectedProofDigest: z.string().min(1),
})

const approveExceptionBodySchema = z.object({
  by: z.string().min(1),
  targetDifference: z.string().min(1),
  expectedProofDigest: z.string().min(1),
})

const approveInapplicabilityBodySchema = z.object({
  by: z.string().min(1),
  tier: proofTierSchema,
  expectedProofDigest: z.string().min(1),
})

const returnBodySchema = z.object({
  by: z.string().min(1),
  proof: proofRecordWriteSchema,
  expectedCriteriaRevision: z.number().int().nonnegative(),
})

function badBody(c: Context, error: z.ZodError): Response {
  return failWithCode(c, {
    code: SERVER_CODES.badRequest,
    message: 'The board request body is not valid',
    why: error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; '),
    fix: 'Send by with the shapes the board surface documents',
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

async function parseJson(c: Context): Promise<unknown> {
  const text = await c.req.text()
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

/**
 * Refuse a gate action whose expected digest no longer matches the stored
 * proof, before anything is written. Returns null when the digest matches
 * (approvals excluded, so a just-read digest survives the owner actions).
 */
function staleDigestRefusal(c: Context, item: PortItem, expected: string): Response | null {
  const current = item.proof === undefined ? null : proofDigest(item.proof)
  if (current !== null && current === expected) return null
  const revision = item.criteria?.revision ?? 0
  return failWithCode(c, {
    code: ATLAS_CODES.boardStaleProofDigest,
    message:
      `The proof for ${item.id} changed since it was read: acted on digest ${expected}, ` +
      `current digest ${current ?? '(no proof recorded)'}, criteria revision ${revision}`,
    why:
      `the stored proof digest is ${current ?? '(no proof recorded)'} at criteria revision ${revision}, ` +
      `so the proof this action was based on is stale (a return replaces the proof and strips owner approvals)`,
    fix: `Re-read item ${item.id} for its current proof and digest at criteria revision ${revision}, then retry the gate action`,
    preserved: 'the newer proof record is unchanged, with no approval written',
  })
}

function itemNotFound(c: Context, itemId: string): Response {
  return failWithCode(c, {
    code: SERVER_CODES.itemNotFound,
    message: `No port item ${itemId}`,
    why: 'The id is not in the registry items folder',
    fix: 'Pick an item from the board, then retry',
  })
}

export function boardResource(app: Hono, context: ResourceContext): void {
  const registryDir = context.workspace.registryDir

  app.get('/api/board', (c) => c.json(loadWorkView(registryDir)))

  app.get('/api/items', (c) => {
    try {
      const features = loadFeatures(registryDir, {
        includeValidationOnly: isValidationWorkspace(registryDir),
      })
      const coverage = featureCoverage(features, loadPortItems(registryDir), registryDir)
      return c.json({
        items: loadWorkView(registryDir).rows,
        features: {
          total: coverage.length,
          covered: coverage.filter((entry) => entry.status === 'covered').length,
          partiallyCovered: coverage.filter((entry) => entry.status === 'partially-covered').length,
          uncovered: coverage.filter((entry) => entry.status === 'uncovered').length,
        },
      })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/board/:itemId/return', async (c) => {
    const itemId = c.req.param('itemId')
    if (findPortItem(registryDir, itemId) === null) return itemNotFound(c, itemId)
    const parsed = returnBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const { identity } = authorizeRequest(c, context, 'board.return', parsed.data.by)
      recordAgentReturn({
        registryDir,
        itemId,
        by: parsed.data.by,
        proof: parsed.data.proof,
        expectedCriteriaRevision: parsed.data.expectedCriteriaRevision,
        identity: identity.id,
      })
      const view = loadWorkView(registryDir)
      return c.json({ card: view.rows.find((row) => row.itemId === itemId) ?? null })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/board/:itemId/approve-exception', async (c) => {
    const itemId = c.req.param('itemId')
    const item = findPortItem(registryDir, itemId)
    if (item === null) return itemNotFound(c, itemId)
    const parsed = approveExceptionBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const { identity } = authorizeRequest(c, context, 'exception.approve', parsed.data.by)
      const stale = staleDigestRefusal(c, item, parsed.data.expectedProofDigest)
      if (stale !== null) return stale
      approveProofException({
        registryDir,
        itemId,
        by: parsed.data.by,
        targetDifference: parsed.data.targetDifference,
        identity: identity.id,
      })
      const view = loadWorkView(registryDir)
      return c.json({ card: view.rows.find((row) => row.itemId === itemId) ?? null })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/board/:itemId/approve-inapplicability', async (c) => {
    const itemId = c.req.param('itemId')
    const item = findPortItem(registryDir, itemId)
    if (item === null) return itemNotFound(c, itemId)
    const parsed = approveInapplicabilityBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const { identity } = authorizeRequest(c, context, 'inapplicability.approve', parsed.data.by)
      const stale = staleDigestRefusal(c, item, parsed.data.expectedProofDigest)
      if (stale !== null) return stale
      approveProofInapplicability({
        registryDir,
        itemId,
        by: parsed.data.by,
        tier: parsed.data.tier,
        identity: identity.id,
        workspace: context.workspace,
      })
      const view = loadWorkView(registryDir)
      return c.json({ card: view.rows.find((row) => row.itemId === itemId) ?? null })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/board/:itemId/approve-leanness', async (c) => {
    const itemId = c.req.param('itemId')
    const item = findPortItem(registryDir, itemId)
    if (item === null) return itemNotFound(c, itemId)
    const parsed = gateBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const { identity } = authorizeRequest(c, context, 'leanness.approve', parsed.data.by)
      const stale = staleDigestRefusal(c, item, parsed.data.expectedProofDigest)
      if (stale !== null) return stale
      approveLeannessBreach({
        registryDir,
        itemId,
        by: parsed.data.by,
        identity: identity.id,
      })
      const view = loadWorkView(registryDir)
      return c.json({ card: view.rows.find((row) => row.itemId === itemId) ?? null })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/board/:itemId/confirm-done', async (c) => {
    const itemId = c.req.param('itemId')
    const item = findPortItem(registryDir, itemId)
    if (item === null) return itemNotFound(c, itemId)
    const parsed = gateBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const { identity } = authorizeRequest(c, context, 'done.confirm', parsed.data.by)
      const stale = staleDigestRefusal(c, item, parsed.data.expectedProofDigest)
      if (stale !== null) return stale
      confirmItemDone({ registryDir, itemId, by: parsed.data.by, identity: identity.id })
      const view = loadWorkView(registryDir)
      return c.json({ card: view.rows.find((row) => row.itemId === itemId) ?? null })
    } catch (error) {
      return failFromError(c, error)
    }
  })
}
