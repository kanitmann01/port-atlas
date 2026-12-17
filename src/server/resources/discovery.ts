import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { combineDiscovery } from '../../core/discovery/combine.ts'
import { selectCapability } from '../../core/discovery/select.ts'
import { appendDiscoveryRecord, loadDiscoveryRecords } from '../../core/discovery/store.ts'
import { ATLAS_CODES, AtlasError } from '../../core/errors.ts'
import { authorizeAction, gateRecordFor } from '../../core/identity/store.ts'
import { repositoryByRole } from '../../core/workspace/config.ts'
import type { NodeRepo } from '../../shared/contracts.ts'
import type { DiscoveryRecord } from '../../shared/discovery.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { openGraphStore } from '../graph-facts.ts'
import { failIdentity, requestIdentity } from '../identity.ts'
import { failWithCode } from '../security.ts'

/**
 * The capability discovery resource (ticket #212, decision D36):
 * - GET /api/discovery
 *     { latest: DiscoveryRecord | null, records: [summary, ...] }
 *   Reads the tracked discovery store; reading writes nothing. Every
 *   historical record stays readable in order, newest last.
 * - POST /api/discovery/run
 *     Runs deterministic structural discovery over the pinned source export
 *     of the current build, writes one new discovery record and answers
 *     { record }. AI-assisted grouping is the CLI `atlas discover` workflow
 *     (it needs a runner CLI); this route is the console's structural run.
 *     It never writes inside the pinned source or runs source code.
 * - POST /api/discovery/select { capabilityId }
 *     Answers the read-only capability selection: required units/files,
 *     direct/transitive/shared dependencies, exclusions, execution order,
 *     provenance, confidence, unresolved dependencies, contradictions and
 *     scope/conformance blockers.
 */

const selectBodySchema = z.strictObject({ capabilityId: z.string().min(1) })
const runBodySchema = z.strictObject({})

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
  return failWithCode(c, {
    code: SERVER_CODES.internal,
    message: 'The capability discovery request failed',
    why: error instanceof Error ? error.message : String(error),
    fix: 'Retry the request; if it keeps failing, inspect the workspace registry and cache',
  })
}

function loadSourceNodes(
  store: NonNullable<ReturnType<typeof openGraphStore>>,
  repo: string,
): ReturnType<NonNullable<ReturnType<typeof openGraphStore>>['listNodes']>['nodes'] {
  const nodes: ReturnType<NonNullable<ReturnType<typeof openGraphStore>>['listNodes']>['nodes'] = []
  let offset = 0
  const limit = 500
  for (;;) {
    const page = store.listNodes({ repo: repo as NodeRepo, limit, offset })
    nodes.push(...page.nodes)
    offset += page.nodes.length
    if (page.nodes.length === 0 || offset >= page.total) break
  }
  return nodes
}

function serverRunId(): string {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
  return `discovery-${stamp}-${randomBytes(3).toString('hex')}`
}

export function discoveryResource(app: Hono, context: ResourceContext): void {
  const registryDir = context.workspace.registryDir

  app.get('/api/discovery', (c) => {
    try {
      const records = loadDiscoveryRecords(registryDir)
      const latest: DiscoveryRecord | null = records[records.length - 1] ?? null
      return c.json({
        latest,
        records: records.map((record) => ({
          runId: record.runId,
          method: record.method,
          sourceRepo: record.sourceRepo,
          sourceCommit: record.sourceCommit,
          inputDigest: record.inputDigest,
          generatedAt: record.generatedAt,
          tierOutcomes: record.tierOutcomes,
          capabilityCount: record.capabilities.length,
          validationOnly: record.validationOnly === true,
        })),
      })
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/discovery/run', async (c) => {
    let identity: ReturnType<typeof requestIdentity>
    try {
      identity = requestIdentity(c, context)
    } catch (error) {
      return failIdentity(c, error)
    }
    let validationOnly = false
    let discoveryGateRecord: ReturnType<typeof gateRecordFor> | undefined
    if (identity.kind === 'validation' || identity.workspaceClassification === 'validation') {
      try {
        const authorization = authorizeAction({
          registryDir,
          identity: identity.id,
          action: 'item.edit',
        })
        validationOnly = authorization.validationOnly
        if (validationOnly) {
          discoveryGateRecord = gateRecordFor(authorization, {
            at: new Date().toISOString(),
            decision: 'capability discovery written',
          })
        }
      } catch (error) {
        return failIdentity(c, error)
      }
    }
    const parsedRun = runBodySchema.safeParse(await parseJsonBody(c))
    if (!parsedRun.success) {
      return failWithCode(c, {
        code: SERVER_CODES.badRequest,
        message: 'The discovery run body is not valid',
        why: parsedRun.error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('; '),
        fix: 'Send an empty JSON object {} with no extra fields',
      })
    }
    try {
      const [{ extractStructuralCandidates }, { exportDirOf, pinnedCommit }] = await Promise.all([
        import('../../extract/discovery/structural.ts'),
        import('../../extract/build.ts'),
      ])
      const source = repositoryByRole(context.workspace.config, 'source')
      const store = openGraphStore(context.workspace)
      if (store === null) {
        throw new AtlasError({
          code: ATLAS_CODES.noBuild,
          message: 'No graph build to discover capabilities from',
          why: 'There is no current graph build, so there is no pinned source export to read',
          fix: 'Build the graph first, then run discovery',
          preserved: 'nothing was changed: no discovery record was written',
        })
      }
      try {
        const build = store.currentBuild()
        if (build === null) {
          throw new AtlasError({
            code: ATLAS_CODES.noBuild,
            message: 'No graph build to discover capabilities from',
            why: 'The workspace graph store holds no current build',
            fix: 'Build the graph first, then run discovery',
            preserved: 'nothing was changed: no discovery record was written',
          })
        }
        const sourceCommit = pinnedCommit(build.metadata, source.name)
        if (sourceCommit === null) {
          throw new AtlasError({
            code: ATLAS_CODES.noBuild,
            message: `The current build has no pinned commit for ${source.name}`,
            why: 'Build metadata does not name a source commit',
            fix: 'Rebuild the graph, then run discovery',
            preserved: 'nothing was changed: no discovery record was written',
          })
        }
        const exportDir = exportDirOf(context.workspace, source.name, sourceCommit)
        if (!existsSync(exportDir)) {
          throw new AtlasError({
            code: ATLAS_CODES.exportFailed,
            message: `The pinned export of ${source.name} at ${sourceCommit.slice(0, 7)} is missing`,
            why: `${exportDir} does not exist in the workspace cache`,
            fix: 'Rebuild the graph so the pinned export is written, then run discovery',
            preserved: 'nothing was changed: no discovery record was written',
          })
        }
        const structural = extractStructuralCandidates({
          sourceRepo: source.name,
          sourceCommit,
          exportDir,
          graphNodes: loadSourceNodes(store, source.name),
        })
        const record = combineDiscovery({
          structural,
          runId: serverRunId(),
          generatedAt: new Date().toISOString(),
          ...(validationOnly ? { validationOnly: true } : {}),
          ...(discoveryGateRecord === undefined ? {} : { gateRecord: discoveryGateRecord }),
        })
        appendDiscoveryRecord(registryDir, record)
        return c.json({ record })
      } finally {
        store.close()
      }
    } catch (error) {
      return failFromError(c, error)
    }
  })

  app.post('/api/discovery/select', async (c) => {
    const parsed = selectBodySchema.safeParse(await parseJsonBody(c))
    if (!parsed.success) {
      return failWithCode(c, {
        code: SERVER_CODES.badRequest,
        message: 'The capability selection body is not valid',
        why: parsed.error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('; '),
        fix: 'Send { capabilityId } with a discovered capability id',
      })
    }
    try {
      const sourceRepo = repositoryByRole(context.workspace.config, 'source').name
      const store = openGraphStore(context.workspace)
      let pinnedSourceCommit: string | undefined
      try {
        const build = store?.currentBuild() ?? null
        const commit = build?.metadata.repos[sourceRepo]?.commit
        if (commit !== undefined) pinnedSourceCommit = commit
      } finally {
        store?.close()
      }
      return c.json(
        selectCapability({
          registryDir,
          capabilityId: parsed.data.capabilityId,
          sourceRepo,
          ...(pinnedSourceCommit === undefined ? {} : { pinnedSourceCommit }),
        }),
      )
    } catch (error) {
      return failFromError(c, error)
    }
  })
}
