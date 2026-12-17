import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { AtlasError } from '../../core/errors.ts'
import {
  assignQueuedItem,
  enqueueItem,
  previewHandOff,
  queueView,
  releaseQueuedItem,
  removeQueuedItem,
} from '../../core/queue/store.ts'
import { findPortItem } from '../../core/registry/items.ts'
import { repositoryByRole, repositoryPath } from '../../core/workspace/config.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { requestIdentity } from '../identity.ts'
import { failWithCode } from '../security.ts'

/**
 * The queue resources, the smallest operator surface for ticket #71 (the
 * board screen is a later ticket):
 * - GET    /api/queue                          { entries, concurrencyLimit, activeAssignments }
 * - POST   /api/queue/:itemId/enqueue          { } -> one entry view
 * - DELETE /api/queue/:itemId                  -> { removed: true }
 * - GET    /api/queue/:itemId/job-sheet        { itemId, jobSheet }
 * - POST   /api/queue/:itemId/preview          { agentId, targetPath?, concurrencyLimit? } -> { handOff }
 * - POST   /api/queue/:itemId/assign           same body -> { entry, handOff }
 * - POST   /api/queue/:itemId/release          { by? } -> { entry }
 * The target defaults to the configured target repository and the source
 * is the configured source repository, pinned read-only: assignment
 * refuses any target inside it. Preview creates nothing (no queue write,
 * no event). Assignment records the claim only; it launches no agent.
 */

const assignBodySchema = z.object({
  agentId: z.string().min(1),
  targetPath: z.string().min(1).optional(),
  concurrencyLimit: z.number().int().positive().optional(),
})

const releaseBodySchema = z.object({
  by: z.string().min(1).optional(),
})

function paths(
  context: ResourceContext,
  targetPath: string | undefined,
): {
  sourcePath: string
  targetPath: string
} {
  const source = repositoryByRole(context.workspace.config, 'source')
  const target = repositoryByRole(context.workspace.config, 'target')
  return {
    sourcePath: repositoryPath(context.workspace, source),
    targetPath: targetPath ?? repositoryPath(context.workspace, target),
  }
}

function names(context: ResourceContext): { sourceName: string; targetName: string } {
  return {
    sourceName: repositoryByRole(context.workspace.config, 'source').name,
    targetName: repositoryByRole(context.workspace.config, 'target').name,
  }
}

function badBody(c: Context, error: z.ZodError): Response {
  return failWithCode(c, {
    code: SERVER_CODES.badRequest,
    message: 'The queue request body is not valid',
    why: error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; '),
    fix: 'Send agentId (and optionally targetPath or concurrencyLimit) as the queue surface documents',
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

function entryView(context: ResourceContext, itemId: string) {
  return queueView(context.workspace.registryDir).entries.find((entry) => entry.itemId === itemId)
}

export function queueResource(app: Hono, context: ResourceContext): void {
  const registryDir = context.workspace.registryDir

  app.get('/api/queue', (c) => c.json(queueView(registryDir)))

  app.post('/api/queue/:itemId/enqueue', async (c) => {
    const itemId = c.req.param('itemId')
    try {
      const identity = requestIdentity(c, context)
      enqueueItem({ registryDir, itemId, identity: identity.id, ...names(context) })
      return c.json(entryView(context, itemId))
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.delete('/api/queue/:itemId', (c) => {
    const itemId = c.req.param('itemId')
    try {
      const identity = requestIdentity(c, context)
      removeQueuedItem({ registryDir, itemId, identity: identity.id })
      return c.json({ removed: true, itemId })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.get('/api/queue/:itemId/job-sheet', (c) => {
    const itemId = c.req.param('itemId')
    const entry = entryView(context, itemId)
    if (entry === undefined) {
      const known = findPortItem(registryDir, itemId)
      return failWithCode(c, {
        code: known === null ? SERVER_CODES.itemNotFound : SERVER_CODES.notFound,
        message: known === null ? `No port item ${itemId}` : `Item ${itemId} is not queued`,
        why:
          known === null
            ? 'The id is not in the registry items folder'
            : 'Its job sheet exists only once it is enqueued',
        fix:
          known === null
            ? 'Pick an item from the registry, then retry'
            : 'Enqueue the item first, then read its job sheet',
      })
    }
    return c.json({ itemId, jobSheet: entry.jobSheet })
  })

  app.post('/api/queue/:itemId/preview', async (c) => {
    const itemId = c.req.param('itemId')
    const parsed = assignBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const identity = requestIdentity(c, context)
      const handOff = previewHandOff({
        registryDir,
        itemId,
        identity: identity.id,
        agentId: parsed.data.agentId,
        ...paths(context, parsed.data.targetPath),
        ...(parsed.data.concurrencyLimit === undefined
          ? {}
          : { concurrencyLimit: parsed.data.concurrencyLimit }),
      })
      return c.json({ handOff })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/queue/:itemId/assign', async (c) => {
    const itemId = c.req.param('itemId')
    const parsed = assignBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const identity = requestIdentity(c, context)
      const result = assignQueuedItem({
        registryDir,
        itemId,
        identity: identity.id,
        agentId: parsed.data.agentId,
        ...paths(context, parsed.data.targetPath),
        ...(parsed.data.concurrencyLimit === undefined
          ? {}
          : { concurrencyLimit: parsed.data.concurrencyLimit }),
      })
      const entry = entryView(context, itemId)
      return c.json({ entry: entry ?? result.entry, handOff: result.handOff })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/queue/:itemId/release', async (c) => {
    const itemId = c.req.param('itemId')
    const parsed = releaseBodySchema.safeParse(await parseJson(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const identity = requestIdentity(c, context)
      const released = releaseQueuedItem({
        registryDir,
        itemId,
        identity: identity.id,
        ...(parsed.data.by === undefined ? {} : { by: parsed.data.by }),
      })
      const entry = entryView(context, itemId)
      return c.json({ entry: entry ?? released })
    } catch (error) {
      return failFromError(c, error)
    }
  })
}
