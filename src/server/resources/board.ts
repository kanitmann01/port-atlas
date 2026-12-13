import type { Context, Hono } from 'hono'
import { z } from 'zod'
import {
  approveLeannessBreach,
  approveProofException,
  confirmItemDone,
  recordAgentReturn,
} from '../../core/board/store.ts'
import { loadWorkView } from '../../core/board/view.ts'
import { AtlasError } from '../../core/errors.ts'
import { findPortItem } from '../../core/registry/items.ts'
import { proofRecordSchema } from '../../shared/contracts.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { failWithCode } from '../security.ts'

/**
 * The board resources (ticket #72), the smallest operator surface for the
 * derived board and its checking gates:
 * - GET  /api/board                              { columns, cards, rows, areas }
 * - GET  /api/items                              { items } (same builder)
 * - POST /api/board/:itemId/return               { by, proof, expectedCriteriaRevision }
 * - POST /api/board/:itemId/approve-exception    { by, targetDifference }
 * - POST /api/board/:itemId/approve-leanness     { by }
 * - POST /api/board/:itemId/confirm-done         { by }
 * Board and items read one builder, so they share one ordering and one
 * derived status per item. Every write answers { card } for the stored
 * item, re-derived after the write. A return strips owner approvals from
 * the submitted proof (in the core store); only the owner actions can
 * approve an exception or a leanness breach or confirm done.
 */

const byBodySchema = z.object({ by: z.string().min(1) })

const approveExceptionBodySchema = z.object({
  by: z.string().min(1),
  targetDifference: z.string().min(1),
})

const returnBodySchema = z.object({
  by: z.string().min(1),
  proof: proofRecordSchema,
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

  app.get('/api/items', (c) => c.json({ items: loadWorkView(registryDir).rows }))

  app.post('/api/board/:itemId/return', async (c) => {
    const itemId = c.req.param('itemId')
    if (findPortItem(registryDir, itemId) === null) return itemNotFound(c, itemId)
    const parsed = returnBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      recordAgentReturn({
        registryDir,
        itemId,
        by: parsed.data.by,
        proof: parsed.data.proof,
        expectedCriteriaRevision: parsed.data.expectedCriteriaRevision,
      })
      const view = loadWorkView(registryDir)
      return c.json({ card: view.rows.find((row) => row.itemId === itemId) ?? null })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/board/:itemId/approve-exception', async (c) => {
    const itemId = c.req.param('itemId')
    if (findPortItem(registryDir, itemId) === null) return itemNotFound(c, itemId)
    const parsed = approveExceptionBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      approveProofException({
        registryDir,
        itemId,
        by: parsed.data.by,
        targetDifference: parsed.data.targetDifference,
      })
      const view = loadWorkView(registryDir)
      return c.json({ card: view.rows.find((row) => row.itemId === itemId) ?? null })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/board/:itemId/approve-leanness', async (c) => {
    const itemId = c.req.param('itemId')
    if (findPortItem(registryDir, itemId) === null) return itemNotFound(c, itemId)
    const parsed = byBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      approveLeannessBreach({ registryDir, itemId, by: parsed.data.by })
      const view = loadWorkView(registryDir)
      return c.json({ card: view.rows.find((row) => row.itemId === itemId) ?? null })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/board/:itemId/confirm-done', async (c) => {
    const itemId = c.req.param('itemId')
    if (findPortItem(registryDir, itemId) === null) return itemNotFound(c, itemId)
    const parsed = byBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      confirmItemDone({ registryDir, itemId, by: parsed.data.by })
      const view = loadWorkView(registryDir)
      return c.json({ card: view.rows.find((row) => row.itemId === itemId) ?? null })
    } catch (error) {
      return failFromError(c, error)
    }
  })
}
