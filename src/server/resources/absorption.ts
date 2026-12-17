import type { Context, Hono } from 'hono'
import { z } from 'zod'
import {
  assessRegistryAbsorption,
  disposeAbsorbedItem,
  recordAbsorption,
} from '../../core/absorption/store.ts'
import { loadWorkView } from '../../core/board/view.ts'
import { AtlasError } from '../../core/errors.ts'
import { findPortItem } from '../../core/registry/items.ts'
import {
  absorptionCriterionMappingSchema,
  absorptionTargetRevisionSchema,
  sha256HexSchema,
} from '../../shared/contracts.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { authorizeRequest } from '../identity.ts'
import { failWithCode } from '../security.ts'

const recordBodySchema = z.strictObject({
  by: z.string().min(1),
  absorbingItemId: z.string().min(1),
  targetRevision: absorptionTargetRevisionSchema,
  proofDigest: sha256HexSchema,
  criteria: z.array(absorptionCriterionMappingSchema).min(1),
  decisionRef: z.string().min(1),
  replace: z.boolean().optional(),
})

const disposeBodySchema = z.strictObject({
  by: z.string().min(1),
  decisionRef: z.string().min(1),
})

async function parseJson(c: Context): Promise<unknown> {
  const text = await c.req.text()
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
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

function itemNotFound(c: Context, itemId: string): Response {
  return failWithCode(c, {
    code: SERVER_CODES.itemNotFound,
    message: `No port item ${itemId}`,
    why: 'The id is not in the registry items folder',
    fix: 'Read the item ids from the registry, then retry',
  })
}

function badBody(c: Context, error: z.ZodError): Response {
  return failWithCode(c, {
    code: SERVER_CODES.badRequest,
    message: 'The absorption request body is not valid',
    why: error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; '),
    fix: 'Send by, absorbingItemId, targetRevision, proofDigest, criterion mappings and decisionRef with the documented shapes',
  })
}

/**
 * Absorption provenance routes (ticket #201):
 * - GET  /api/items/:id/absorption  { itemId, absorption } revalidated state
 * - POST /api/items/:id/absorb      record/refresh explicit absorbedBy provenance
 * - POST /api/items/:id/dispose-absorbed  owner disposal after full valid coverage
 * Every write is an owner gate, refused coded before anything is written.
 */
export function absorptionResource(app: Hono, context: ResourceContext): void {
  const registryDir = context.workspace.registryDir

  app.get('/api/items/:id/absorption', (c) => {
    const itemId = c.req.param('id')
    const item = findPortItem(registryDir, itemId)
    if (item === null) return itemNotFound(c, itemId)
    try {
      const absorption = assessRegistryAbsorption(registryDir, itemId)
      return c.json({ itemId, absorption })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/items/:id/absorb', async (c) => {
    const itemId = c.req.param('id')
    if (findPortItem(registryDir, itemId) === null) return itemNotFound(c, itemId)
    const parsed = recordBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const { identity } = authorizeRequest(c, context, 'absorption.record', parsed.data.by)
      recordAbsorption({
        registryDir,
        itemId,
        absorbingItemId: parsed.data.absorbingItemId,
        targetRevision: parsed.data.targetRevision,
        proofDigest: parsed.data.proofDigest,
        criteria: parsed.data.criteria,
        decisionRef: parsed.data.decisionRef,
        ...(parsed.data.replace === undefined ? {} : { replace: parsed.data.replace }),
        by: parsed.data.by,
        identity: identity.id,
      })
      const view = loadWorkView(registryDir)
      return c.json({
        itemId,
        absorption: view.rows.find((row) => row.itemId === itemId)?.absorption ?? null,
        card: view.rows.find((row) => row.itemId === itemId) ?? null,
      })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/items/:id/dispose-absorbed', async (c) => {
    const itemId = c.req.param('id')
    if (findPortItem(registryDir, itemId) === null) return itemNotFound(c, itemId)
    const parsed = disposeBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const { identity } = authorizeRequest(c, context, 'absorption.dispose', parsed.data.by)
      disposeAbsorbedItem({
        registryDir,
        itemId,
        decisionRef: parsed.data.decisionRef,
        by: parsed.data.by,
        identity: identity.id,
      })
      const view = loadWorkView(registryDir)
      return c.json({
        itemId,
        absorption: view.rows.find((row) => row.itemId === itemId)?.absorption ?? null,
        card: view.rows.find((row) => row.itemId === itemId) ?? null,
      })
    } catch (error) {
      return failFromError(c, error)
    }
  })
}
