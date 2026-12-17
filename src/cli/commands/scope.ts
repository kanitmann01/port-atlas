import { existsSync } from 'node:fs'
import { join } from 'node:path'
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
import {
  DB_FILE,
  loadWorkspace,
  repositoryByRole,
  type Workspace,
} from '../../core/workspace/config.ts'
import type { NodeRepo } from '../../shared/contracts.ts'
import type {
  ScopePlanCreation,
  ScopePlanPreview,
  ScopePlanRevision,
} from '../../shared/scope-plan.ts'
import { type ParsedArgs, stringFlag, UsageError } from '../args.ts'
import { authenticateCliIdentity } from '../identity-credentials.ts'
import type { CliIo } from '../render.ts'
import { EXIT_OK } from './shared.ts'

const DRAFT_FLAGS = [
  'capability',
  'unit',
  'file',
  'include-unit',
  'exclude-unit',
  'exclude-reason',
  'order',
  'estimate-points',
  'estimate-note',
  'title',
  'notes',
] as const
const IDENTITY_FLAGS = [
  'identity',
  'identity-credential',
  'credential',
  'credential-file',
  'by',
] as const
const DRAFT_ALLOWED = [...DRAFT_FLAGS, 'plan', 'non-material'] as const

function loadScopeContext(workspace: Workspace): ScopePlanContext {
  const sourceRepo = repositoryByRole(workspace.config, 'source').name
  const targetRepo = repositoryByRole(workspace.config, 'target').name
  const existingItems = loadPortItems(workspace.registryDir)
  const targetFiles: string[] = []
  let pinnedSourceCommit: string | null = null
  let targetBaseline: string | null = null
  const dbPath = join(workspace.cacheDir, DB_FILE)
  if (existsSync(dbPath)) {
    const store = new GraphStore(dbPath, { readonly: true })
    try {
      const build = store.currentBuild()
      if (build !== null) {
        pinnedSourceCommit = build.metadata.repos[sourceRepo]?.commit ?? null
        targetBaseline = build.metadata.repos[targetRepo]?.commit ?? null
        let offset = 0
        const limit = 500
        for (;;) {
          const page = store.listNodes({
            repo: targetRepo as NodeRepo,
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
    registryDir: workspace.registryDir,
    sourceRepo,
    targetRepo,
    pinnedSourceCommit,
    targetBaseline,
    existingItems,
    targetFiles: [...new Set(targetFiles)].sort(),
  }
}

function parseRevision(parsed: ParsedArgs): number | undefined {
  const raw = stringFlag(parsed, 'revision')
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) {
    throw new UsageError(`--revision must be a positive whole number, got ${raw}`, {
      why: 'revisions are numbered from 1',
      fix: 'Pass a revision number printed by atlas scope show',
    })
  }
  return value
}

function draftInputFrom(parsed: ParsedArgs): ScopePlanDraftInput {
  const excludeUnits = parsed.repeated.get('exclude-unit') ?? []
  const excludeReasons = parsed.repeated.get('exclude-reason') ?? []
  if (excludeUnits.length !== excludeReasons.length) {
    throw new UsageError('Every --exclude-unit needs a matching --exclude-reason', {
      why: `${excludeUnits.length} excluded unit(s) were named with ${excludeReasons.length} reason(s)`,
      fix: 'Repeat --exclude-unit <unit id> --exclude-reason <reason> in matching order',
    })
  }
  const exclusions = excludeUnits.map((unitId, index) => ({
    unitId,
    reason: excludeReasons[index] ?? '',
  }))
  const orderRaw = stringFlag(parsed, 'order')
  const order =
    orderRaw === undefined
      ? undefined
      : orderRaw
          .split(',')
          .map((value) => value.trim())
          .filter((value) => value !== '')
  const pointsRaw = stringFlag(parsed, 'estimate-points')
  const estimatePoints = pointsRaw === undefined ? undefined : Number(pointsRaw)
  const capabilityId = stringFlag(parsed, 'capability')
  const planIdFlag = stringFlag(parsed, 'plan')
  const estimateNote = stringFlag(parsed, 'estimate-note')
  const title = stringFlag(parsed, 'title')
  const notes = stringFlag(parsed, 'notes')
  const unitIds = parsed.repeated.get('unit')
  const files = parsed.repeated.get('file')
  const includeUnitIds = parsed.repeated.get('include-unit')
  return {
    ...(planIdFlag === undefined ? {} : { planId: planIdFlag }),
    ...(capabilityId === undefined ? {} : { capabilityId }),
    ...(unitIds === undefined ? {} : { unitIds }),
    ...(files === undefined ? {} : { files }),
    ...(includeUnitIds === undefined ? {} : { includeUnitIds }),
    exclusions,
    ...(order === undefined ? {} : { order }),
    ...(estimatePoints === undefined ? {} : { estimatePoints }),
    ...(estimateNote === undefined ? {} : { estimateNote }),
    ...(title === undefined ? {} : { title }),
    ...(notes === undefined ? {} : { notes }),
    ...(parsed.flags.get('non-material') === true ? { nonMaterial: true } : {}),
  }
}

function allowOnly(parsed: ParsedArgs, allowed: readonly string[]): void {
  for (const name of parsed.flags.keys()) {
    if (name === 'json' || name === 'help') continue
    if (!allowed.includes(name)) {
      throw new UsageError(`Unknown flag for scope: --${name}`)
    }
  }
}

function printPlanSummary(
  plan: Pick<
    ScopePlanPreview,
    | 'planId'
    | 'revision'
    | 'metadata'
    | 'units'
    | 'includedUnitIds'
    | 'dependencyUnitIds'
    | 'sharedDependencyUnitIds'
    | 'executionOrder'
    | 'exclusions'
    | 'existingTargetFunctionality'
    | 'conflicts'
    | 'blockers'
    | 'effort'
  >,
  io: CliIo,
): void {
  io.stdout(
    `scope plan ${plan.planId} revision ${plan.revision} "${plan.metadata.title}" units ${plan.units.length} files ${plan.effort.files}`,
  )
  io.stdout(
    `  included ${plan.includedUnitIds.length}, dependencies ${plan.dependencyUnitIds.length}, shared ${plan.sharedDependencyUnitIds.length}`,
  )
  io.stdout(`  order ${plan.executionOrder.join(' -> ')}`)
  for (const exclusion of plan.exclusions) {
    io.stdout(`  excluded ${exclusion.ref}: ${exclusion.reason} (${exclusion.source})`)
  }
  for (const existing of plan.existingTargetFunctionality) {
    io.stdout(`  existing target ${existing.kind} ${existing.ref}: ${existing.summary}`)
  }
  for (const conflict of plan.conflicts) {
    io.stdout(`  conflict ${conflict.kind} ${conflict.id}: ${conflict.summary}`)
  }
  io.stdout(
    `  effort units=${plan.effort.units} files=${plan.effort.files} edges=${plan.effort.dependencyEdges} waves=${plan.effort.executionWaves} shared=${plan.effort.sharedDependencies} points=${plan.effort.points === null ? 'not estimated' : String(plan.effort.points)}`,
  )
  if (plan.effort.pointsNote !== null) io.stdout(`  effort note ${plan.effort.pointsNote}`)
  for (const blocker of plan.blockers) io.stdout(`  blocker ${blocker}`)
}

function printRevision(revision: ScopePlanRevision, io: CliIo): void {
  io.stdout(
    `scope plan ${revision.planId} revision ${revision.revision} ${revision.amendment.classification} by ${revision.provenance.author.identityId} (${revision.provenance.author.identityKind})`,
  )
  io.stdout(
    `  units ${revision.units.length}, included ${revision.includedUnitIds.length}, dependencies ${revision.dependencyUnitIds.length}, exclusions ${revision.exclusions.length}, conflicts ${revision.conflicts.length}`,
  )
  io.stdout(`  order ${revision.executionOrder.join(' -> ')}`)
  io.stdout(
    `  effort units=${revision.effort.units} files=${revision.effort.files} edges=${revision.effort.dependencyEdges} waves=${revision.effort.executionWaves} points=${revision.effort.points === null ? 'not estimated' : String(revision.effort.points)}`,
  )
  for (const blocker of revision.blockers) io.stdout(`  blocker ${blocker}`)
}

function printCreation(creation: ScopePlanCreation, io: CliIo): void {
  io.stdout(
    `scope created ${creation.planId} revision ${creation.revision} (approved revision ${creation.approvedRevision})`,
  )
  for (const item of creation.items) {
    io.stdout(
      `  unit ${item.unitId} -> item ${item.itemId} ${item.existing ? '(existing)' : '(created)'}`,
    )
  }
  for (const [itemId, dependencies] of Object.entries(creation.dependsOn).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    io.stdout(`  depends ${itemId} <- ${dependencies.join(', ') || '(none)'}`)
  }
}

export async function scopeCommand(parsed: ParsedArgs, io: CliIo): Promise<number> {
  const action = parsed.positionals[0]
  const workspace = loadWorkspace(io.cwd)
  const context = loadScopeContext(workspace)

  if (action === 'preview') {
    if (parsed.positionals.length !== 1) {
      throw new UsageError('Usage: atlas scope preview --capability <id> [options]', {
        why: 'preview takes no extra positional argument',
        fix: 'Run atlas scope preview --capability <capability id>',
      })
    }
    allowOnly(parsed, DRAFT_ALLOWED)
    const preview = previewScopePlan({ ...context, ...draftInputFrom(parsed) })
    if (parsed.json) io.stdout(JSON.stringify({ action: 'preview', preview }, null, 2))
    else printPlanSummary(preview, io)
    return EXIT_OK
  }

  if (action === 'amend') {
    if (parsed.positionals.length !== 1) {
      throw new UsageError('Usage: atlas scope amend --capability <id> [options]', {
        why: 'amend takes no extra positional argument',
        fix: 'Run atlas scope amend --plan <plan id> [options]',
      })
    }
    allowOnly(parsed, [...DRAFT_ALLOWED, ...IDENTITY_FLAGS])
    const identity = authenticateCliIdentity({ registryDir: workspace.registryDir, parsed, io })
    const input = draftInputFrom(parsed)
    const by = stringFlag(parsed, 'by')
    const revision = amendScopePlan({
      ...context,
      ...input,
      identity,
      ...(by === undefined ? {} : { by }),
    })
    if (parsed.json) io.stdout(JSON.stringify({ action: 'amend', revision }, null, 2))
    else printRevision(revision, io)
    return EXIT_OK
  }

  if (action === 'approve') {
    if (parsed.positionals.length !== 1) {
      throw new UsageError('Usage: atlas scope approve --plan <plan id> [--revision <n>]', {
        why: 'approve takes no extra positional argument',
        fix: 'Run atlas scope approve --plan <plan id> --revision <n>',
      })
    }
    allowOnly(parsed, ['plan', 'revision', ...IDENTITY_FLAGS])
    const planId = stringFlag(parsed, 'plan')
    if (planId === undefined) {
      throw new UsageError('atlas scope approve needs --plan <plan id>', {
        why: 'approval names the scope plan revision it approves',
        fix: 'Pass --plan <plan id> and the revision from atlas scope show',
      })
    }
    const identity = authenticateCliIdentity({ registryDir: workspace.registryDir, parsed, io })
    const revision = parseRevision(parsed)
    const by = stringFlag(parsed, 'by')
    const result = approveScopePlan({
      registryDir: workspace.registryDir,
      planId,
      ...(revision === undefined ? {} : { revision }),
      identity,
      ...(by === undefined ? {} : { by }),
    })
    if (parsed.json) io.stdout(JSON.stringify({ action: 'approve', ...result }, null, 2))
    else {
      io.stdout(
        `scope plan ${planId} revision ${result.revision.revision} approved by ${result.approval.identityId} (${result.approval.identityKind}) at ${result.approval.at}`,
      )
    }
    return EXIT_OK
  }

  if (action === 'create') {
    if (parsed.positionals.length !== 1) {
      throw new UsageError('Usage: atlas scope create --plan <plan id> [--revision <n>]', {
        why: 'create takes no extra positional argument',
        fix: 'Run atlas scope create --plan <plan id> --revision <n>',
      })
    }
    allowOnly(parsed, ['plan', 'revision', ...IDENTITY_FLAGS])
    const planId = stringFlag(parsed, 'plan')
    if (planId === undefined) {
      throw new UsageError('atlas scope create needs --plan <plan id>', {
        why: 'creation names the approved plan revision it turns into items',
        fix: 'Pass --plan <plan id> and the approved revision',
      })
    }
    const identity = authenticateCliIdentity({ registryDir: workspace.registryDir, parsed, io })
    const revision = parseRevision(parsed)
    const by = stringFlag(parsed, 'by')
    const result = createScopePlan({
      ...context,
      planId,
      ...(revision === undefined ? {} : { revision }),
      identity,
      ...(by === undefined ? {} : { by }),
    })
    if (parsed.json) io.stdout(JSON.stringify({ action: 'create', ...result }, null, 2))
    else printCreation(result.creation, io)
    return EXIT_OK
  }

  if (action === 'show') {
    if (parsed.positionals.length !== 1) {
      throw new UsageError('Usage: atlas scope show --plan <plan id>', {
        why: 'show takes no extra positional argument',
        fix: 'Run atlas scope show --plan <plan id>',
      })
    }
    allowOnly(parsed, ['plan'])
    const planId = stringFlag(parsed, 'plan')
    if (planId === undefined) {
      throw new UsageError('atlas scope show needs --plan <plan id>', {
        why: 'show reads the revision history of one scope plan',
        fix: 'Pass --plan <plan id> from atlas scope list',
      })
    }
    const detail = scopePlanDetail(workspace.registryDir, planId)
    const drift = currentScopePlanDrift({ ...context, planId })
    const plan = {
      ...detail,
      status: {
        ...detail.status,
        blockers: [...detail.status.blockers, ...(drift.blocker === null ? [] : [drift.blocker])],
      },
    }
    if (parsed.json) io.stdout(JSON.stringify({ action: 'show', plan, drift }, null, 2))
    else {
      for (const revision of detail.revisions) printRevision(revision, io)
      io.stdout(
        `scope plan ${planId} approval ${detail.status.approvalState}${detail.status.approvedRevision === null ? '' : ` (revision ${detail.status.approvedRevision})`}, created ${detail.status.created ? 'yes' : 'no'}`,
      )
      for (const blocker of plan.status.blockers) io.stdout(`  blocker ${blocker}`)
    }
    return EXIT_OK
  }

  if (action === 'list') {
    if (parsed.positionals.length !== 1) {
      throw new UsageError('Usage: atlas scope list', {
        why: 'list takes no extra positional argument',
        fix: 'Run atlas scope list',
      })
    }
    allowOnly(parsed, [])
    const summaries = listScopePlans(workspace.registryDir).map((planId) => {
      try {
        const detail = scopePlanDetail(workspace.registryDir, planId)
        return {
          planId,
          latestRevision: detail.latest?.revision ?? null,
          title: detail.latest?.metadata.title ?? null,
          approvalState: detail.status.approvalState,
          approvedRevision: detail.status.approvedRevision,
          created: detail.status.created,
          blockers: detail.status.blockers,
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
            blockers: [`${error.code}: ${error.message}`],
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
    if (parsed.json) io.stdout(JSON.stringify({ action: 'list', plans: summaries }, null, 2))
    else if (summaries.length === 0) io.stdout('no scope plans recorded')
    else {
      for (const summary of summaries) {
        if (summary.tampered) {
          io.stdout(
            `scope plan ${summary.planId} tampered ${summary.error?.code ?? ''}: ${summary.error?.message ?? ''}`,
          )
        } else {
          io.stdout(
            `scope plan ${summary.planId} revision ${summary.latestRevision ?? '-'} "${summary.title ?? ''}" approval ${summary.approvalState} created ${summary.created ? 'yes' : 'no'}`,
          )
        }
      }
    }
    return EXIT_OK
  }

  throw new UsageError('Usage: atlas scope preview|amend|approve|create|show|list [options]', {
    why: `unknown scope action ${action ?? '(none)'}`,
    fix: 'Run atlas scope preview --capability <id>, amend, approve, create, show or list',
  })
}
