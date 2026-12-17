import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { GraphStore } from '../../core/graph/store.ts'
import { loadPortItems } from '../../core/registry/items.ts'
import {
  amendScopePlan,
  approveScopePlan,
  createScopePlan,
  currentScopePlanDrift,
  listScopePlans,
  previewScopePlan,
  type ScopePlanContext,
  type ScopePlanDraftInput,
  scopePlanDetail,
} from '../../core/scope-plan/service.ts'
import { DB_FILE, repositoryByRole } from '../../core/workspace/config.ts'
import type { NodeRepo } from '../../shared/contracts.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { refuseValidationWriter, requestIdentity } from '../identity.ts'
import { failWithCode } from '../security.ts'

/**
 * Preview-first capability scope planning (ticket #213, decision D37).
 * - GET  /api/scope-plans                    { plans: [summary, ...] }
 * - GET  /api/scope-plans/:planId            { plan, drift }
 * - POST /api/scope-plans/preview            { capabilityId? | unitIds? | files? , ... } -> { preview, blockers }
 * - POST /api/scope-plans/amend              same body + planId?, nonMaterial? -> { revision, plan, drift }
 * - POST /api/scope-plans/:planId/approve    { revision?, by? } -> { approval, plan, drift }
 * - POST /api/scope-plans/:planId/create     { revision?, by? } -> { creation, plan, drift }
 * Reads never write. Every write is bound to the session identity (D38);
 * validation identities are refused on writes; only the owner may approve.
 */

const draftFields = {
  planId: z.string().min(1).optional(),
  capabilityId: z.string().min(1).nullable().optional(),
  unitIds: z.array(z.string().min(1)).optional(),
  files: z.array(z.string().min(1)).optional(),
  includeUnitIds: z.array(z.string().min(1)).optional(),
  exclusions: z
    .array(z.object({ unitId: z.string().min(1), reason: z.string().min(1) }))
    .optional(),
  order: z.array(z.string().min(1)).nullable().optional(),
  estimatePoints: z.number().int().nonnegative().nullable().optional(),
  estimateNote: z.string().min(1).nullable().optional(),
  title: z.string().min(1).nullable().optional(),
  notes: z.string().min(1).nullable().optional(),
  nonMaterial: z.boolean().optional(),
  summary: z.string().min(1).optional(),
  by: z.string().min(1).optional(),
}

const previewBodySchema = z.strictObject({
  capabilityId: draftFields.capabilityId,
  unitIds: draftFields.unitIds,
  files: draftFields.files,
  includeUnitIds: draftFields.includeUnitIds,
  exclusions: draftFields.exclusions,
  order: draftFields.order,
  estimatePoints: draftFields.estimatePoints,
  estimateNote: draftFields.estimateNote,
  title: draftFields.title,
  notes: draftFields.notes,
})

const amendBodySchema = z.strictObject(draftFields)
const actionBodySchema = z.strictObject({
  revision: z.number().int().positive().optional(),
  by: z.string().min(1).optional(),
})

function draftInputFrom(data: z.infer<typeof amendBodySchema>): ScopePlanDraftInput {
  return {
    ...(data.planId === undefined ? {} : { planId: data.planId }),
    ...(data.capabilityId === undefined ? {} : { capabilityId: data.capabilityId }),
    ...(data.unitIds === undefined ? {} : { unitIds: data.unitIds }),
    ...(data.files === undefined ? {} : { files: data.files }),
    ...(data.includeUnitIds === undefined ? {} : { includeUnitIds: data.includeUnitIds }),
    ...(data.exclusions === undefined ? {} : { exclusions: data.exclusions }),
    ...(data.order === undefined ? {} : { order: data.order }),
    ...(data.estimatePoints === undefined ? {} : { estimatePoints: data.estimatePoints }),
    ...(data.estimateNote === undefined ? {} : { estimateNote: data.estimateNote }),
    ...(data.title === undefined ? {} : { title: data.title }),
    ...(data.notes === undefined ? {} : { notes: data.notes }),
    ...(data.nonMaterial === undefined ? {} : { nonMaterial: data.nonMaterial }),
    ...(data.summary === undefined ? {} : { summary: data.summary }),
  }
}

async function parseJsonBody(c: Context): Promise<unknown> {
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

function badBody(c: Context, error: z.ZodError): Response {
  return failWithCode(c, {
    code: SERVER_CODES.badRequest,
    message: 'The scope plan request body is not valid',
    why: error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; '),
    fix: 'Send a capability id or unit/file list, amendments, estimates or metadata as documented',
  })
}

function loadScopeContext(context: ResourceContext): ScopePlanContext {
  const registryDir = context.workspace.registryDir
  const source = repositoryByRole(context.workspace.config, 'source')
  const target = repositoryByRole(context.workspace.config, 'target')
  const existingItems = loadPortItems(registryDir)
  const targetFiles: string[] = []
  let pinnedSourceCommit: string | null = null
  let targetBaseline: string | null = null
  const dbPath = join(context.workspace.cacheDir, DB_FILE)
  if (existsSync(dbPath)) {
    const store = new GraphStore(dbPath, { readonly: true })
    try {
      const build = store.currentBuild()
      if (build !== null) {
        pinnedSourceCommit = build.metadata.repos[source.name]?.commit ?? null
        targetBaseline = build.metadata.repos[target.name]?.commit ?? null
        let offset = 0
        const limit = 500
        for (;;) {
          const page = store.listNodes({
            repo: target.name as NodeRepo,
            kind: 'File',
            limit,
            offset,
          })
          for (const node of page.nodes) {
            const file = node.file ?? node.id.slice(node.id.indexOf('File/') + 'File/'.length)
            if (file !== '') targetFiles.push(file.replace(/\\/g, '/'))
          }
          offset += page.nodes.length
          if (page.nodes.length === 0 || offset >= page.total) break
        }
      }
    } finally {
      store.close()
    }
  }
  return {
    registryDir,
    sourceRepo: source.name,
    targetRepo: target.name,
    pinnedSourceCommit,
    targetBaseline,
    existingItems,
    targetFiles: [...new Set(targetFiles)].sort(),
  }
}

function detailWithDrift(context: ScopePlanContext, planId: string) {
  const detail = scopePlanDetail(context.registryDir, planId)
  const drift = currentScopePlanDrift({ ...context, planId })
  return {
    plan: {
      ...detail,
      status: {
        ...detail.status,
        blockers: [...detail.status.blockers, ...(drift.blocker === null ? [] : [drift.blocker])],
      },
    },
    drift,
  }
}

export function scopePlansResource(app: Hono, context: ResourceContext): void {
  const registryDir = context.workspace.registryDir

  app.get('/api/scope-plans', (c) => {
    try {
      const scopeContext = loadScopeContext(context)
      const plans = listScopePlans(registryDir).map((planId) => {
        try {
          const { plan, drift } = detailWithDrift(scopeContext, planId)
          return {
            planId,
            latestRevision: plan.latest?.revision ?? null,
            title: plan.latest?.metadata.title ?? null,
            approvalState: plan.status.approvalState,
            approvedRevision: plan.status.approvedRevision,
            created: plan.status.created,
            createdItemIds: plan.status.createdItemIds,
            blockers: plan.status.blockers,
            latest: plan.latest,
            drift,
            tampered: false,
          }
        } catch (error) {
          if (error instanceof AtlasError && error.code === ATLAS_CODES.scopePlanTampered) {
            return {
              planId,
              latestRevision: null,
              title: null,
              approvalState: 'none' as const,
              approvedRevision: null,
              created: false,
              createdItemIds: [],
              blockers: [`${error.code}: ${error.message}`],
              latest: null,
              drift: {
                blocker: error.message,
                code: error.code,
                materialFingerprint: null,
              },
              tampered: true,
              error: {
                code: error.code,
                message: error.message,
                ...(error.why === undefined ? {} : { why: error.why }),
                ...(error.fix === undefined ? {} : { fix: error.fix }),
                ...(error.preserved === undefined ? {} : { preserved: error.preserved }),
              },
            }
          }
          throw error
        }
      })
      return c.json({ plans })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/scope-plans/preview', async (c) => {
    const parsed = previewBodySchema.safeParse(await parseJsonBody(c))
    if (!parsed.success) return badBody(c, parsed.error)
    try {
      const scopeContext = loadScopeContext(context)
      const preview = previewScopePlan({
        ...scopeContext,
        ...draftInputFrom(parsed.data),
      })
      return c.json({ preview, blockers: preview.blockers })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/scope-plans/amend', async (c) => {
    const parsed = amendBodySchema.safeParse(await parseJsonBody(c))
    if (!parsed.success) return badBody(c, parsed.error)
    const refused = refuseValidationWriter(c, context, 'amend a scope plan')
    if (refused !== null) return refused
    try {
      const identity = requestIdentity(c, context)
      const scopeContext = loadScopeContext(context)
      const revision = amendScopePlan({
        ...scopeContext,
        ...draftInputFrom(parsed.data),
        identity,
        ...(parsed.data.by === undefined ? {} : { by: parsed.data.by }),
      })
      const { plan, drift } = detailWithDrift(scopeContext, revision.planId)
      return c.json({ revision, plan, drift })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.get('/api/scope-plans/:planId', (c) => {
    const planId = c.req.param('planId')
    try {
      const scopeContext = loadScopeContext(context)
      return c.json(detailWithDrift(scopeContext, planId))
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/scope-plans/:planId/approve', async (c) => {
    const planId = c.req.param('planId')
    const parsed = actionBodySchema.safeParse(await parseJsonBody(c))
    if (!parsed.success) return badBody(c, parsed.error)
    const refused = refuseValidationWriter(c, context, 'approve a scope plan')
    if (refused !== null) return refused
    try {
      const identity = requestIdentity(c, context)
      const result = approveScopePlan({
        registryDir,
        planId,
        ...(parsed.data.revision === undefined ? {} : { revision: parsed.data.revision }),
        identity,
        ...(parsed.data.by === undefined ? {} : { by: parsed.data.by }),
      })
      const scopeContext = loadScopeContext(context)
      const { plan, drift } = detailWithDrift(scopeContext, planId)
      return c.json({ ...result, plan, drift })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/scope-plans/:planId/create', async (c) => {
    const planId = c.req.param('planId')
    const parsed = actionBodySchema.safeParse(await parseJsonBody(c))
    if (!parsed.success) return badBody(c, parsed.error)
    const refused = refuseValidationWriter(c, context, 'create scope from a plan')
    if (refused !== null) return refused
    try {
      const identity = requestIdentity(c, context)
      const scopeContext = loadScopeContext(context)
      const result = createScopePlan({
        ...scopeContext,
        planId,
        ...(parsed.data.revision === undefined ? {} : { revision: parsed.data.revision }),
        identity,
        ...(parsed.data.by === undefined ? {} : { by: parsed.data.by }),
      })
      const { plan, drift } = detailWithDrift(scopeContext, planId)
      return c.json({ ...result, plan, drift })
    } catch (error) {
      return failFromError(c, error)
    }
  })
}
