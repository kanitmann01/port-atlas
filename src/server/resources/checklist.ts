import type { Context, Hono } from 'hono'
import { z } from 'zod'
import {
  addChecklistEntry,
  confirmChecklistPaste,
  findChecklistEntryView,
  linkChecklistEntry,
  loadChecklistView,
  moveChecklistEntry,
  previewChecklistPaste,
  removeChecklistEntry,
  renameChecklistEntry,
  tickChecklistEntry,
} from '../../core/checklist/store.ts'
import { AtlasError } from '../../core/errors.ts'
import { ticketRefSchema } from '../../shared/contracts.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { refuseValidationWriter } from '../identity.ts'
import { failWithCode } from '../security.ts'

/**
 * The checklist resource (ticket #74): the console surface over the same
 * tracked store the MCP tools write.
 * - GET  /api/checklist                        { entries, progress }
 * - POST /api/checklist                        { by?, title, parentId?, itemId?, ticket? }
 * - POST /api/checklist/:entryId/rename        { by?, title, expectedRevision }
 * - POST /api/checklist/:entryId/move          { by?, parentId, expectedRevision }
 * - POST /api/checklist/:entryId/link          { by?, itemId?, ticket?, expectedRevision }
 * - POST /api/checklist/:entryId/remove        { by?, expectedRevision }
 * - POST /api/checklist/:entryId/tick          { by, proofRef, expectedRevision, expectedCriteriaRevision }
 * - POST /api/checklist/paste-preview          { by?, text } answers the preview, writing nothing
 * - POST /api/checklist/paste-confirm          { by?, entries, expectedChecklistRevision }
 * Every write answers { entry } re-read through the view (remove answers
 * { removed }). Tick enforces the core proof, holder and revision rules;
 * a stale revision keeps the newer value and writes nothing.
 */

const byOptional = z.object({ by: z.string().min(1).optional() })

const addBodySchema = byOptional.extend({
  title: z.string().min(1),
  parentId: z.string().min(1).optional(),
  itemId: z.string().min(1).optional(),
  ticket: ticketRefSchema.optional(),
})

const renameBodySchema = byOptional.extend({
  title: z.string().min(1),
  expectedRevision: z.number().int().positive(),
})

const moveBodySchema = byOptional.extend({
  parentId: z.string().min(1).nullable(),
  expectedRevision: z.number().int().positive(),
})

const linkBodySchema = byOptional.extend({
  itemId: z.string().min(1).nullable().optional(),
  ticket: ticketRefSchema.nullable().optional(),
  expectedRevision: z.number().int().positive(),
})

const removeBodySchema = byOptional.extend({
  expectedRevision: z.number().int().positive(),
})

const pastePreviewBodySchema = byOptional.extend({
  text: z.string(),
})

const pasteConfirmBodySchema = byOptional.extend({
  entries: z.array(z.object({ id: z.string().min(1), title: z.string().min(1) })),
  expectedChecklistRevision: z.string().min(1),
})

const tickBodySchema = z.object({
  by: z.string().min(1),
  proofRef: z.string(),
  expectedRevision: z.number().int().positive(),
  expectedCriteriaRevision: z.number().int().nonnegative(),
})

function badBody(c: Context, error: z.ZodError): Response {
  return failWithCode(c, {
    code: SERVER_CODES.badRequest,
    message: 'The checklist request body is not valid',
    why: error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; '),
    fix: 'Send the fields the checklist surface documents, with the revisions read from the last load',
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

export function checklistResource(app: Hono, context: ResourceContext): void {
  const registryDir = context.workspace.registryDir

  app.get('/api/checklist', (c) => c.json(loadChecklistView(registryDir)))

  app.post('/api/checklist', async (c) => {
    const parsed = addBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    const refused = refuseValidationWriter(c, context, 'add checklist entries')
    if (refused !== null) return refused
    try {
      const entry = addChecklistEntry({
        registryDir,
        by: parsed.data.by,
        title: parsed.data.title,
        parentId: parsed.data.parentId,
        itemId: parsed.data.itemId,
        ticket: parsed.data.ticket,
      })
      return c.json({ entry: findChecklistEntryView(registryDir, entry.id) ?? entry })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/checklist/paste-preview', async (c) => {
    const parsed = pastePreviewBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      return c.json(previewChecklistPaste({ registryDir, text: parsed.data.text }))
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/checklist/paste-confirm', async (c) => {
    const parsed = pasteConfirmBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    const refused = refuseValidationWriter(c, context, 'confirm pasted checklist entries')
    if (refused !== null) return refused
    try {
      const created = confirmChecklistPaste({
        registryDir,
        by: parsed.data.by,
        entries: parsed.data.entries,
        expectedChecklistRevision: parsed.data.expectedChecklistRevision,
      })
      return c.json({
        entries: created.map((entry) => findChecklistEntryView(registryDir, entry.id) ?? entry),
      })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/checklist/:entryId/rename', async (c) => {
    const entryId = c.req.param('entryId')
    const parsed = renameBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    const refused = refuseValidationWriter(c, context, 'rename checklist entries')
    if (refused !== null) return refused
    try {
      renameChecklistEntry({
        registryDir,
        by: parsed.data.by,
        entryId,
        title: parsed.data.title,
        expectedRevision: parsed.data.expectedRevision,
      })
      return c.json({ entry: findChecklistEntryView(registryDir, entryId) })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/checklist/:entryId/move', async (c) => {
    const entryId = c.req.param('entryId')
    const parsed = moveBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    const refused = refuseValidationWriter(c, context, 'move checklist entries')
    if (refused !== null) return refused
    try {
      moveChecklistEntry({
        registryDir,
        by: parsed.data.by,
        entryId,
        parentId: parsed.data.parentId,
        expectedRevision: parsed.data.expectedRevision,
      })
      return c.json({ entry: findChecklistEntryView(registryDir, entryId) })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/checklist/:entryId/link', async (c) => {
    const entryId = c.req.param('entryId')
    const parsed = linkBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    const refused = refuseValidationWriter(c, context, 'link checklist entries')
    if (refused !== null) return refused
    try {
      linkChecklistEntry({
        registryDir,
        by: parsed.data.by,
        entryId,
        itemId: parsed.data.itemId,
        ticket: parsed.data.ticket,
        expectedRevision: parsed.data.expectedRevision,
      })
      return c.json({ entry: findChecklistEntryView(registryDir, entryId) })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/checklist/:entryId/remove', async (c) => {
    const entryId = c.req.param('entryId')
    const parsed = removeBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    const refused = refuseValidationWriter(c, context, 'remove checklist entries')
    if (refused !== null) return refused
    try {
      removeChecklistEntry({
        registryDir,
        by: parsed.data.by,
        entryId,
        expectedRevision: parsed.data.expectedRevision,
      })
      return c.json({ removed: entryId })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/checklist/:entryId/tick', async (c) => {
    const entryId = c.req.param('entryId')
    const parsed = tickBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    const refused = refuseValidationWriter(c, context, 'tick checklist entries')
    if (refused !== null) return refused
    try {
      tickChecklistEntry({
        registryDir,
        entryId,
        by: parsed.data.by,
        proofRef: parsed.data.proofRef,
        expectedRevision: parsed.data.expectedRevision,
        expectedCriteriaRevision: parsed.data.expectedCriteriaRevision,
      })
      return c.json({ entry: findChecklistEntryView(registryDir, entryId) })
    } catch (error) {
      return failFromError(c, error)
    }
  })
}
