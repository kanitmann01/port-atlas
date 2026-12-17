import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { criteriaGate } from '../../core/criteria/gate.ts'
import {
  approveCriteria,
  attachAdvisorNotes,
  convertAdvisorNote,
  saveCriteriaDraft,
  waiveAdvisorNote,
} from '../../core/criteria/store.ts'
import { AtlasError } from '../../core/errors.ts'
import { findPortItem, isValidationSimulationItem } from '../../core/registry/items.ts'
import { advisorNoteSchema, criterionEntrySchema, type PortItem } from '../../shared/contracts.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { requestIdentity } from '../identity.ts'
import { failWithCode } from '../security.ts'

/**
 * The criteria gate resources, the smallest surface that operates the gate
 * (full screens are later tickets):
 * - GET  /api/items/:id/criteria
 *     { itemId, criteria: AcceptanceCriteria | null, gate: CriteriaGateState }
 *     The gate record is the queryable predicate later queue assignment reads.
 * - PUT  /api/items/:id/criteria
 *     { expectedRevision, entries, advisorNotes? } draft under a new revision
 * - POST /api/items/:id/criteria/notes/attach
 *     { expectedRevision, notes: [{ id, text, evidence? }] }
 *     (ticket #96: the core attach operation beside the other criteria
 *     routes; this resource stays the only criteria writer, and the
 *     proof detail criteria section is its only writing surface)
 * - POST /api/items/:id/criteria/notes/:noteId/waive
 *     { expectedRevision, by, reason? }
 * - POST /api/items/:id/criteria/notes/:noteId/convert
 *     { expectedRevision, by, criterionId? | newCriterion? }
 * - POST /api/items/:id/criteria/approve
 *     { expectedRevision, by }
 * Every write answers { itemId, criteria, gate } for the stored item.
 * Stale revisions and a blocked gate answer 409 with the reason named, and
 * the newer criteria text is kept.
 */

const draftBodySchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  entries: z.array(criterionEntrySchema),
  advisorNotes: z.array(advisorNoteSchema).optional(),
})

const waiveBodySchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  by: z.string().min(1),
  reason: z.string().min(1).optional(),
})

const convertBodySchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  by: z.string().min(1),
  criterionId: z.string().min(1).optional(),
  newCriterion: criterionEntrySchema.optional(),
})

const approveBodySchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  by: z.string().min(1),
})

const attachBodySchema = z.object({
  expectedRevision: z.number().int().nonnegative(),
  notes: z
    .array(
      z.object({
        id: z.string().min(1),
        text: z.string().min(1),
        evidence: z.array(z.string().min(1)).optional(),
      }),
    )
    .min(1),
})

function gateBody(item: PortItem, registryDir: string) {
  return {
    itemId: item.id,
    criteria: item.criteria ?? null,
    gate: criteriaGate(item.criteria, {
      validation: isValidationSimulationItem(registryDir, item),
    }),
  }
}

function itemNotFound(c: Context, itemId: string): Response {
  return failWithCode(c, {
    code: SERVER_CODES.itemNotFound,
    message: `No port item ${itemId}`,
    why: 'The id is not in the registry items folder',
    fix: 'Pick an item from the registry, then retry',
  })
}

function badBody(c: Context, error: z.ZodError): Response {
  return failWithCode(c, {
    code: SERVER_CODES.badRequest,
    message: 'The criteria request body is not valid',
    why: error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; '),
    fix: 'Send expectedRevision, entries and by with the shapes the criteria surface documents',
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

function knownItem(context: ResourceContext, c: Context, itemId: string): PortItem | Response {
  const item = findPortItem(context.workspace.registryDir, itemId)
  if (item === null) return itemNotFound(c, itemId)
  return item
}

export function criteriaResource(app: Hono, context: ResourceContext): void {
  const registryDir = context.workspace.registryDir

  app.get('/api/items/:id/criteria', (c) => {
    const item = knownItem(context, c, c.req.param('id'))
    if (item instanceof Response) return item
    return c.json(gateBody(item, registryDir))
  })

  app.put('/api/items/:id/criteria', async (c) => {
    const itemId = c.req.param('id')
    const item = knownItem(context, c, itemId)
    if (item instanceof Response) return item
    const parsed = draftBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const identity = requestIdentity(c, context)
      const saved = saveCriteriaDraft({
        registryDir,
        itemId,
        expectedRevision: parsed.data.expectedRevision,
        entries: parsed.data.entries,
        identity: identity.id,
        ...(parsed.data.advisorNotes === undefined
          ? {}
          : { advisorNotes: parsed.data.advisorNotes }),
      })
      return c.json(gateBody(saved, registryDir))
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/items/:id/criteria/notes/:noteId/waive', async (c) => {
    const itemId = c.req.param('id')
    const item = knownItem(context, c, itemId)
    if (item instanceof Response) return item
    const parsed = waiveBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const identity = requestIdentity(c, context)
      const saved = waiveAdvisorNote({
        registryDir,
        itemId,
        expectedRevision: parsed.data.expectedRevision,
        noteId: c.req.param('noteId'),
        by: parsed.data.by,
        identity: identity.id,
        ...(parsed.data.reason === undefined ? {} : { reason: parsed.data.reason }),
      })
      return c.json(gateBody(saved, registryDir))
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/items/:id/criteria/notes/attach', async (c) => {
    const itemId = c.req.param('id')
    const item = knownItem(context, c, itemId)
    if (item instanceof Response) return item
    const parsed = attachBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const identity = requestIdentity(c, context)
      const saved = attachAdvisorNotes({
        registryDir,
        itemId,
        expectedRevision: parsed.data.expectedRevision,
        notes: parsed.data.notes,
        identity: identity.id,
      })
      return c.json(gateBody(saved, registryDir))
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/items/:id/criteria/notes/:noteId/convert', async (c) => {
    const itemId = c.req.param('id')
    const item = knownItem(context, c, itemId)
    if (item instanceof Response) return item
    const parsed = convertBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const identity = requestIdentity(c, context)
      const saved = convertAdvisorNote({
        registryDir,
        itemId,
        expectedRevision: parsed.data.expectedRevision,
        noteId: c.req.param('noteId'),
        by: parsed.data.by,
        identity: identity.id,
        ...(parsed.data.criterionId === undefined ? {} : { criterionId: parsed.data.criterionId }),
        ...(parsed.data.newCriterion === undefined
          ? {}
          : { newCriterion: parsed.data.newCriterion }),
      })
      return c.json(gateBody(saved, registryDir))
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/items/:id/criteria/approve', async (c) => {
    const itemId = c.req.param('id')
    const item = knownItem(context, c, itemId)
    if (item instanceof Response) return item
    const parsed = approveBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const identity = requestIdentity(c, context)
      const saved = approveCriteria({
        registryDir,
        itemId,
        expectedRevision: parsed.data.expectedRevision,
        by: parsed.data.by,
        identity: identity.id,
      })
      return c.json(gateBody(saved, registryDir))
    } catch (error) {
      return failFromError(c, error)
    }
  })
}
