import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { PortItem } from '../../shared/contracts.ts'
import { portItemSchema } from '../../shared/contracts.ts'
import { gateRecordRefusalReason } from '../../shared/gate-authority.ts'
import { fileNodeId } from '../../shared/ids.ts'
import { asJson, canonicalJson } from '../../shared/json.ts'
import {
  type ScopePlanApproval,
  type ScopePlanContent,
  type ScopePlanCreation,
  type ScopePlanCreationItem,
  type ScopePlanPreview,
  type ScopePlanRequest,
  type ScopePlanRevision,
  type ScopePlanStore,
  scopePlanIdSchema,
  scopePlanPreviewSchema,
  scopePlanRequestSchema,
  scopePlanRevisionSchema,
} from '../../shared/scope-plan.ts'
import { absorptionOptionsForRegistry } from '../board/registry-blockers.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { EventLog } from '../events/log.ts'
import {
  type Authorization,
  authorizeAction,
  eventIdentityFields,
  gateRecordFor,
  isValidationWorkspace,
  type ResolvedIdentity,
} from '../identity/store.ts'
import { orderQueuedItems } from '../queue/ordering.ts'
import { ITEMS_DIR, ITEMS_VALIDATION_DIR, itemPath, validationItemPath } from '../registry/items.ts'
import { nextItemNumber } from '../registry/seed.ts'
import { isSkippedByEngineRules } from '../status/engine.ts'
import { type AtomicCommitInput, commitAtomicWrites } from './atomic.ts'
import { type DerivedScopePlan, defaultAreaForPlan, deriveScopePlan } from './derive.ts'
import {
  materiallyEqual,
  scopePlanContentOf,
  scopePlanRevisionDigest,
  verifyScopePlan,
} from './integrity.ts'
import {
  acquireScopePlanLock,
  approvalsForPlan,
  creationForRevision,
  knownPlanIds,
  latestRevisionForPlan,
  loadScopePlanStore,
  revisionsForPlan,
  saveScopePlanStore,
  scopePlanIdForCapability,
  scopePlanIdForExplicit,
  scopePlanStoreDocument,
  scopePlansPath,
} from './store.ts'

/**
 * Scope plan operations (ticket #213, decision D37): preview, amend,
 * approve and create over immutable stored revisions. Every refusal is
 * coded and writes nothing; owner approval is checked against the bound
 * identity (D38), and creation re-derives the current plan so a material
 * change after approval is refused stale instead of creating drifted scope.
 */

export interface ScopePlanContext {
  registryDir: string
  sourceRepo: string
  targetRepo?: string | null
  pinnedSourceCommit?: string | null
  targetBaseline?: string | null
  existingItems: readonly PortItem[]
  targetFiles: readonly string[]
}

export interface ScopePlanDraftInput {
  planId?: string | undefined
  capabilityId?: string | null
  unitIds?: readonly string[]
  files?: readonly string[]
  includeUnitIds?: readonly string[]
  exclusions?: readonly { unitId: string; reason: string }[]
  order?: readonly string[] | null
  estimatePoints?: number | null
  estimateNote?: string | null
  title?: string | null
  notes?: string | null
  /** Explicit non-material classification for a metadata/estimate change. */
  nonMaterial?: boolean | undefined
  summary?: string | undefined
}

export interface ScopePlanIdentityInput {
  registryDir: string
  /** Bound identity id or resolved identity (D38); mandatory for every write. */
  identity: string | ResolvedIdentity
  by?: string | undefined
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
}

export interface PreviewScopePlanInput extends ScopePlanContext, ScopePlanDraftInput {}

export interface AmendScopePlanInput
  extends ScopePlanContext,
    ScopePlanDraftInput,
    ScopePlanIdentityInput {}

export interface ApproveScopePlanInput {
  registryDir: string
  planId: string
  revision?: number | undefined
  identity: string | ResolvedIdentity
  by?: string | undefined
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
}

export interface CreateScopePlanInput extends ScopePlanContext {
  planId: string
  revision?: number | undefined
  identity: string | ResolvedIdentity
  by?: string | undefined
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
  /** Test seam for mid-creation write failure injection; production omits it. */
  atomicWriteHooks?: Pick<AtomicCommitInput, 'write' | 'remove'> | undefined
}

export interface ScopePlanStatusView {
  approvalState: 'none' | 'stale' | 'valid'
  approvedRevision: number | null
  created: boolean
  createdItemIds: string[]
  blockers: string[]
}

export interface ScopePlanDetail {
  planId: string
  revisions: ScopePlanRevision[]
  approvals: ScopePlanApproval[]
  creations: ScopePlanCreation[]
  latest: ScopePlanRevision | null
  status: ScopePlanStatusView
}

function scopeRefusal(
  code: string,
  message: string,
  why: string,
  fix: string,
  preserved = 'nothing was changed: the scope plan store is unchanged',
): AtlasError {
  return new AtlasError({ code, message, why, fix, preserved })
}

function clock(input: { now?: (() => Date) | undefined }): string {
  return (input.now ?? (() => new Date()))().toISOString()
}

function eventLogFor(registryDir: string, eventLog?: EventLog): EventLog {
  return eventLog ?? new EventLog(join(registryDir, 'events.jsonl'))
}

function trimOrNull(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function sortedUnique(values: readonly string[] | undefined): string[] {
  return [
    ...new Set((values ?? []).map((value) => value.trim()).filter((value) => value !== '')),
  ].sort()
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

function canonicalEqual(a: unknown, b: unknown): boolean {
  return canonicalJson(asJson(a)) === canonicalJson(asJson(b))
}

function normaliseExclusions(
  exclusions: readonly { unitId: string; reason: string }[] | undefined,
): Array<{ unitId: string; reason: string }> {
  const byUnit = new Map<string, string>()
  for (const entry of exclusions ?? []) {
    const unitId = entry.unitId.trim()
    const reason = entry.reason.trim()
    if (unitId === '') {
      throw scopeRefusal(
        ATLAS_CODES.scopePlanRequestInvalid,
        'An exclusion needs a unit id',
        'an exclusion entry carried an empty unit id',
        'Name the unit to exclude and give a reason',
        'nothing was changed: no scope plan was written',
      )
    }
    if (reason === '') {
      throw scopeRefusal(
        ATLAS_CODES.scopePlanRequestInvalid,
        `Excluding ${unitId} needs a reason`,
        'a deliberate exclusion is recorded with its reason, never silently',
        'Give the reason for excluding this unit',
        'nothing was changed: no scope plan was written',
      )
    }
    byUnit.set(unitId, reason)
  }
  return [...byUnit.entries()]
    .map(([unitId, reason]) => ({ unitId, reason }))
    .sort((a, b) => a.unitId.localeCompare(b.unitId))
}

function validateEstimate(
  points: number | null,
  note: string | null,
): { points: number | null; note: string | null } {
  if (points === null) return { points: null, note: null }
  if (!Number.isInteger(points) || points < 0) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanRequestInvalid,
      'Estimate points must be a whole number of 0 or more',
      `got ${String(points)}`,
      'Pass a non-negative whole number for the owner estimate, or omit it',
      'nothing was changed: no scope plan was written',
    )
  }
  if (note === null || note.trim() === '') {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanRequestInvalid,
      'An owner estimate needs a note describing its basis',
      'measured structural counts are shown without points until the owner supplies points and their basis',
      'Pass an estimate note with the estimate points',
      'nothing was changed: no scope plan was written',
    )
  }
  return { points, note: note.trim() }
}

function buildRequest(input: ScopePlanDraftInput): ScopePlanRequest {
  const points = input.estimatePoints === undefined ? null : input.estimatePoints
  const note = trimOrNull(input.estimateNote)
  const estimate = validateEstimate(points, note)
  return scopePlanRequestSchema.parse({
    capabilityId: trimOrNull(input.capabilityId),
    unitIds: sortedUnique(input.unitIds),
    files: sortedUnique(input.files),
    includeUnitIds: sortedUnique(input.includeUnitIds),
    exclusions: normaliseExclusions(input.exclusions),
    order: input.order === undefined || input.order === null ? null : [...input.order],
    estimatePoints: estimate.points,
    estimateNote: estimate.note,
    title: trimOrNull(input.title),
    notes: trimOrNull(input.notes),
  })
}

function patchRequest(base: ScopePlanRequest, input: ScopePlanDraftInput): ScopePlanRequest {
  const capabilityId =
    input.capabilityId === undefined ? base.capabilityId : trimOrNull(input.capabilityId)
  if (capabilityId !== base.capabilityId) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanRequestInvalid,
      'An amendment cannot change the scope base',
      `the plan is based on ${base.capabilityId === null ? 'an explicit unit scope' : `capability ${base.capabilityId}`}, but the amendment named ${capabilityId ?? '(none)'}`,
      'Amend inclusions, exclusions, order, estimates or metadata; preview a new plan for a different base',
      'nothing was changed: no scope plan revision was written',
    )
  }
  if (input.unitIds !== undefined && !sameStrings(sortedUnique(input.unitIds), base.unitIds)) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanRequestInvalid,
      'An amendment cannot replace the explicit requested units',
      `the plan requested ${base.unitIds.join(', ') || '(none)'} but the amendment named ${sortedUnique(input.unitIds).join(', ') || '(none)'}`,
      'Amend inclusions, exclusions, order, estimates or metadata; preview a new plan for different units',
      'nothing was changed: no scope plan revision was written',
    )
  }
  if (input.files !== undefined && !sameStrings(sortedUnique(input.files), base.files)) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanRequestInvalid,
      'An amendment cannot replace the explicit requested files',
      `the plan requested ${base.files.join(', ') || '(none)'} but the amendment named ${sortedUnique(input.files).join(', ') || '(none)'}`,
      'Amend inclusions, exclusions, order, estimates or metadata; preview a new plan for different files',
      'nothing was changed: no scope plan revision was written',
    )
  }
  const include = new Set(base.includeUnitIds)
  for (const unitId of sortedUnique(input.includeUnitIds)) include.add(unitId)
  const exclusions = new Map(base.exclusions.map((entry) => [entry.unitId, entry.reason]))
  for (const unitId of include) exclusions.delete(unitId)
  for (const entry of normaliseExclusions(input.exclusions))
    exclusions.set(entry.unitId, entry.reason)
  const order =
    input.order === undefined ? base.order : input.order === null ? null : [...input.order]
  let estimatePoints =
    input.estimatePoints === undefined ? base.estimatePoints : input.estimatePoints
  let estimateNote =
    input.estimateNote === undefined ? base.estimateNote : trimOrNull(input.estimateNote)
  if (input.estimatePoints === null && input.estimateNote === undefined) estimateNote = null
  if (estimatePoints === null) estimateNote = null
  const estimate = validateEstimate(estimatePoints, estimateNote)
  estimatePoints = estimate.points
  estimateNote = estimate.note
  const title = input.title === undefined ? base.title : trimOrNull(input.title)
  const notes = input.notes === undefined ? base.notes : trimOrNull(input.notes)
  return scopePlanRequestSchema.parse({
    capabilityId: base.capabilityId,
    unitIds: base.unitIds,
    files: base.files,
    includeUnitIds: [...include].sort(),
    exclusions: [...exclusions.entries()]
      .map(([unitId, reason]) => ({ unitId, reason }))
      .sort((a, b) => a.unitId.localeCompare(b.unitId)),
    order,
    estimatePoints,
    estimateNote,
    title,
    notes,
  })
}

function authorizeScopeWrite(
  input: ScopePlanIdentityInput,
  action: 'scope.prepare' | 'scope.approve',
  preserved: string,
): Authorization {
  const identityId = typeof input.identity === 'string' ? input.identity : input.identity.id
  let authorization: Authorization
  try {
    authorization = authorizeAction({
      registryDir: input.registryDir,
      identity: identityId,
      action,
      ...(input.by === undefined ? {} : { by: input.by }),
      ...(input.now === undefined ? {} : { now: input.now() }),
    })
  } catch (error) {
    if (error instanceof AtlasError) {
      throw new AtlasError({
        code: error.code,
        message: error.message,
        ...(error.why === undefined ? {} : { why: error.why }),
        ...(error.fix === undefined ? {} : { fix: error.fix }),
        preserved,
      })
    }
    throw error
  }
  return authorization
}

function validationStoreOptions(registryDir: string): { validationOnly: boolean } {
  return { validationOnly: isValidationWorkspace(registryDir) }
}

function recordEvent(
  registryDir: string,
  eventLog: EventLog | undefined,
  kind: string,
  planId: string,
  authorization: Authorization,
  at: string,
  after: Record<string, unknown>,
): void {
  eventLogFor(registryDir, eventLog).append({
    kind,
    subjectId: planId,
    ...eventIdentityFields(authorization, { decision: kind }),
    time: at,
    after: asJson(after),
  })
}

function previewOf(derived: DerivedScopePlan, nextRevision: number): ScopePlanPreview {
  return scopePlanPreviewSchema.parse({
    ...derived.content,
    revision: nextRevision,
    preview: true,
    materialFingerprint: derived.materialFingerprint,
    contentDigest: derived.contentDigest,
  })
}

/** Read-only preview of a derived scope plan; writes nothing. */
export function previewScopePlan(input: PreviewScopePlanInput): ScopePlanPreview {
  const request = buildRequest(input)
  const options = validationStoreOptions(input.registryDir)
  const store = loadScopePlanStore(input.registryDir, options)
  const derived = deriveScopePlan({
    registryDir: input.registryDir,
    sourceRepo: input.sourceRepo,
    ...(input.targetRepo === undefined ? {} : { targetRepo: input.targetRepo }),
    ...(input.pinnedSourceCommit === undefined
      ? {}
      : { pinnedSourceCommit: input.pinnedSourceCommit }),
    ...(input.targetBaseline === undefined ? {} : { targetBaseline: input.targetBaseline }),
    existingItems: input.existingItems,
    targetFiles: input.targetFiles,
    request,
  })
  verifyScopePlan(store, derived.planId, options)
  const existing = latestRevisionForPlan(store, derived.planId)
  const nextRevision = (existing?.revision ?? 0) + 1
  return previewOf(derived, nextRevision)
}

/** Append a new immutable draft revision, creating the plan on first write. */
export function amendScopePlan(input: AmendScopePlanInput): ScopePlanRevision {
  const release = acquireScopePlanLock(input.registryDir, 'scope plan amendment')
  try {
    return amendScopePlanLocked(input)
  } finally {
    release()
  }
}

function amendScopePlanLocked(input: AmendScopePlanInput): ScopePlanRevision {
  const options = validationStoreOptions(input.registryDir)
  const store = loadScopePlanStore(input.registryDir, options)
  const authorization = authorizeScopeWrite(
    input,
    'scope.prepare',
    'nothing was changed: no scope plan revision was written',
  )
  let planId: string
  let latest: ScopePlanRevision | null = null
  let request: ScopePlanRequest
  if (input.planId !== undefined) {
    const parsedPlanId = scopePlanIdSchema.safeParse(input.planId)
    if (!parsedPlanId.success) {
      throw scopeRefusal(
        ATLAS_CODES.scopePlanRequestInvalid,
        `Scope plan id ${input.planId} is not valid`,
        parsedPlanId.error.issues.map((issue) => issue.message).join('; '),
        'Use a plan id like plan:<source repo>:<scope>',
        'nothing was changed: no scope plan revision was written',
      )
    }
    planId = input.planId
    verifyScopePlan(store, planId, options)
    latest = latestRevisionForPlan(store, planId)
    request = latest === null ? buildRequest(input) : patchRequest(latest.request, input)
  } else {
    const capabilityId = trimOrNull(input.capabilityId)
    if (capabilityId !== null) {
      planId = scopePlanIdForCapability(input.sourceRepo, capabilityId)
      verifyScopePlan(store, planId, options)
      latest = latestRevisionForPlan(store, planId)
      request = latest === null ? buildRequest(input) : patchRequest(latest.request, input)
    } else {
      const initialRequest = buildRequest(input)
      planId = scopePlanIdForExplicit(
        input.sourceRepo,
        initialRequest.unitIds,
        initialRequest.files,
      )
      verifyScopePlan(store, planId, options)
      latest = latestRevisionForPlan(store, planId)
      request = latest === null ? initialRequest : patchRequest(latest.request, input)
    }
  }
  const derived = deriveScopePlan({
    registryDir: input.registryDir,
    sourceRepo: input.sourceRepo,
    ...(input.targetRepo === undefined ? {} : { targetRepo: input.targetRepo }),
    ...(input.pinnedSourceCommit === undefined
      ? {}
      : { pinnedSourceCommit: input.pinnedSourceCommit }),
    ...(input.targetBaseline === undefined ? {} : { targetBaseline: input.targetBaseline }),
    existingItems: input.existingItems,
    targetFiles: input.targetFiles,
    request,
    planId,
  })
  let classification: 'initial' | 'material' | 'non-material' = 'initial'
  let baseRevision: number | null = null
  let summary = input.summary ?? 'initial scope plan revision'
  if (latest !== null) {
    baseRevision = latest.revision
    const changed = derived.materialFingerprint !== latest.materialFingerprint
    if (input.nonMaterial === true && changed) {
      throw scopeRefusal(
        ATLAS_CODES.scopePlanClassificationInvalid,
        'The amendment is not a non-material change',
        'non-material classification is allowed only when included units, exclusions, dependency closure, conflicts, target baseline and execution order are unchanged',
        'Classify the change as material and renew owner approval, or amend only metadata or estimate fields',
        'nothing was changed: no scope plan revision was written',
      )
    }
    classification = changed ? 'material' : 'non-material'
    summary =
      input.summary ??
      (changed ? 'material scope change' : 'non-material metadata or estimate change')
  }
  const revisionNumber = (latest?.revision ?? 0) + 1
  const at = clock(input)
  const gateRecord = gateRecordFor(authorization, {
    at,
    decision: 'scope plan revision authored',
  })
  const revisionBase = {
    ...derived.content,
    planId,
    revision: revisionNumber,
    createdAt: at,
    request,
    amendment: {
      classification,
      requestedClassification: input.nonMaterial === true ? ('non-material' as const) : null,
      summary,
      baseRevision,
    },
    provenance: {
      author: gateRecord,
      evidenceRevision: derived.content.derivedFrom.evidenceRevision,
      discoveryRunId: derived.content.derivedFrom.discoveryRunId,
      discoveryInputDigest: derived.content.derivedFrom.discoveryInputDigest,
      capabilityId: derived.content.derivedFrom.capabilityId,
      sourceRepo: derived.content.derivedFrom.sourceRepo,
      sourceCommit: derived.content.derivedFrom.sourceCommit,
      targetRepo: derived.content.derivedFrom.targetRepo,
      targetBaseline: derived.content.derivedFrom.targetBaseline,
      sourceEvidence: derived.content.derivedFrom.sourceEvidence.map((entry) => entry.pointer),
      criteriaRevisions: derived.content.derivedFrom.criteriaRevisions,
    },
    materialFingerprint: derived.materialFingerprint,
  }
  const revision = scopePlanRevisionSchema.parse({
    ...revisionBase,
    contentDigest: scopePlanRevisionDigest(revisionBase),
  })
  saveScopePlanStore(
    input.registryDir,
    {
      ...store,
      revisions: [...store.revisions, revision],
    },
    options,
  )
  recordEvent(
    input.registryDir,
    input.eventLog,
    'scope.plan.revisioned',
    planId,
    authorization,
    at,
    { revision: revisionNumber, classification, materialFingerprint: derived.materialFingerprint },
  )
  return revision
}

interface ValidApprovalResult {
  state: 'none' | 'stale' | 'valid'
  approval: ScopePlanApproval | null
  approvedRevision: number | null
  reason: 'none' | 'material-change' | 'revision-mismatch' | 'invalid-approval' | null
}

/**
 * Resolve the production owner approval for the exact requested revision.
 * An approval is valid only for the exact revision and content digest it
 * names, with a production owner gate record and no validation-only marker;
 * earlier approvals never carry over to a different revision.
 */
export function resolveValidApproval(
  store: ScopePlanStore,
  planId: string,
  target: ScopePlanRevision,
  options: { validationOnly?: boolean | undefined } = {},
): ValidApprovalResult {
  const revisions = revisionsForPlan(store, planId)
  const approvals = approvalsForPlan(store, planId)
  if (approvals.length === 0) {
    return { state: 'none', approval: null, approvedRevision: null, reason: 'none' }
  }
  const validation = options.validationOnly === true
  const exact = approvals.find((approval) => approval.revision === target.revision)
  if (exact !== undefined) {
    const valid = validation
      ? gateRecordRefusalReason(exact.gateRecord, 'scope plan approval', { validation: true }) ===
          undefined &&
        exact.validationOnly === true &&
        (exact.identityKind === 'owner' || exact.identityKind === 'validation') &&
        exact.gateRecord.workspaceClassification === 'validation' &&
        exact.contentDigest === target.contentDigest &&
        exact.materialFingerprint === target.materialFingerprint
      : gateRecordRefusalReason(exact.gateRecord, 'scope plan approval') === undefined &&
        exact.gateRecord.identityKind === 'owner' &&
        exact.gateRecord.validationOnly !== true &&
        exact.validationOnly !== true &&
        exact.identityKind === 'owner' &&
        exact.gateRecord.workspaceClassification === 'production' &&
        exact.contentDigest === target.contentDigest &&
        exact.materialFingerprint === target.materialFingerprint
    if (valid) {
      return {
        state: 'valid',
        approval: exact,
        approvedRevision: exact.revision,
        reason: null,
      }
    }
    return {
      state: 'stale',
      approval: null,
      approvedRevision: null,
      reason: 'invalid-approval',
    }
  }
  const earlier = approvals.filter((approval) => approval.revision < target.revision)
  if (earlier.length === 0) {
    return { state: 'none', approval: null, approvedRevision: null, reason: 'none' }
  }
  const latestEarlier = earlier[earlier.length - 1] as ScopePlanApproval
  const approvedRevision = revisions.find((entry) => entry.revision === latestEarlier.revision)
  const targetContent = scopePlanContentOf(target)
  const materialChanged =
    approvedRevision === undefined ||
    approvedRevision.materialFingerprint !== target.materialFingerprint ||
    !materiallyEqual(scopePlanContentOf(approvedRevision), targetContent) ||
    revisions.some(
      (entry) =>
        entry.revision > latestEarlier.revision &&
        entry.revision <= target.revision &&
        (entry.materialFingerprint !== target.materialFingerprint ||
          entry.amendment.classification === 'material' ||
          !materiallyEqual(scopePlanContentOf(entry), targetContent)),
    )
  return {
    state: 'stale',
    approval: null,
    approvedRevision: null,
    reason: materialChanged ? 'material-change' : 'revision-mismatch',
  }
}

/** Record owner approval of one immutable plan revision. */
export function approveScopePlan(input: ApproveScopePlanInput): {
  approval: ScopePlanApproval
  revision: ScopePlanRevision
} {
  const release = acquireScopePlanLock(input.registryDir, 'scope plan approval')
  try {
    return approveScopePlanLocked(input)
  } finally {
    release()
  }
}

function approveScopePlanLocked(input: ApproveScopePlanInput): {
  approval: ScopePlanApproval
  revision: ScopePlanRevision
} {
  const preserved = 'nothing was changed: the plan revision is still unapproved'
  const options = validationStoreOptions(input.registryDir)
  const store = loadScopePlanStore(input.registryDir, options)
  verifyScopePlan(store, input.planId, options)
  const revisions = revisionsForPlan(store, input.planId)
  if (revisions.length === 0) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanUnknown,
      `No scope plan ${input.planId}`,
      `registry/scope-plans.json holds no revision for ${input.planId}`,
      'Preview and amend the scope plan first, then approve its revision',
      preserved,
    )
  }
  const target =
    input.revision === undefined
      ? (revisions[revisions.length - 1] as ScopePlanRevision)
      : revisions.find((entry) => entry.revision === input.revision)
  if (target === undefined) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanUnknown,
      `No revision ${input.revision} for scope plan ${input.planId}`,
      `stored revisions are ${revisions.map((entry) => entry.revision).join(', ')}`,
      'Read the plan history and approve an existing revision',
      preserved,
    )
  }
  if (creationForRevision(store, input.planId, target.revision) !== null) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanAlreadyCreated,
      `Scope plan ${input.planId} revision ${target.revision} was already created`,
      'this immutable revision already produced its items; approve a newer revision instead',
      'Amend the plan to a new revision if more scope is needed, then approve that revision',
      preserved,
    )
  }
  if (target.conflicts.length > 0 || target.blockers.length > 0) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanConflict,
      `Scope plan ${input.planId} revision ${target.revision} has unresolved conflicts`,
      target.blockers.join('; '),
      'Resolve the listed conflicts by amending inclusions or exclusions, then approve again',
      preserved,
    )
  }
  const authorization = authorizeScopeWrite(input, 'scope.approve', preserved)
  const validation = authorization.validationOnly === true
  const validApprover = validation
    ? authorization.identityKind === 'owner' || authorization.identityKind === 'validation'
    : authorization.identityKind === 'owner'
  if (!validApprover) {
    throw scopeRefusal(
      ATLAS_CODES.identityOwnerRequired,
      `Identity ${authorization.identityId} cannot approve a scope plan; owner ratification is required`,
      `the bound identity is ${authorization.identityKind}, and scope approval is an owner-only gate`,
      'Have the human owner approve the plan revision with the owner identity or owner session',
      preserved,
    )
  }
  const existing = store.approvals.find(
    (entry) => entry.planId === input.planId && entry.revision === target.revision,
  )
  if (existing !== undefined) {
    if (
      gateRecordRefusalReason(existing.gateRecord, 'scope plan approval', { validation }) ===
      undefined
    ) {
      return { approval: existing, revision: target }
    }
    throw scopeRefusal(
      ATLAS_CODES.scopePlanInvalid,
      `Scope plan ${input.planId} revision ${target.revision} already carries a non-owner approval`,
      gateRecordRefusalReason(existing.gateRecord, 'scope plan approval') ??
        'approval is not owner-attributed',
      'Fix the stored approval history deliberately; approvals are append-only',
      preserved,
    )
  }
  const at = clock(input)
  const gateRecord = gateRecordFor(authorization, {
    at,
    decision: 'scope plan approved',
  })
  const approvalIdentityKind: ScopePlanApproval['identityKind'] =
    authorization.identityKind === 'validation' ? 'validation' : 'owner'
  const approval: ScopePlanApproval = {
    planId: input.planId,
    revision: target.revision,
    materialFingerprint: target.materialFingerprint,
    contentDigest: target.contentDigest,
    decision: 'approved',
    identityId: authorization.identityId,
    identityKind: approvalIdentityKind,
    delegatedAuthority: authorization.delegatedAuthority,
    ...(authorization.validationOnly ? { validationOnly: true } : {}),
    at,
    gateRecord,
  }
  saveScopePlanStore(
    input.registryDir,
    {
      ...store,
      approvals: [...store.approvals, approval],
    },
    options,
  )
  recordEvent(
    input.registryDir,
    input.eventLog,
    'scope.plan.approved',
    input.planId,
    authorization,
    at,
    {
      revision: target.revision,
      materialFingerprint: target.materialFingerprint,
      decision: 'approved',
    },
  )
  return { approval, revision: target }
}

function materialChangeSummary(
  approved: ScopePlanRevision,
  current: DerivedScopePlan | ScopePlanContent,
): string {
  const differences: string[] = []
  const currentContent = 'content' in current ? current.content : current
  if (!sameStrings(approved.includedUnitIds, currentContent.includedUnitIds)) {
    differences.push('included units')
  }
  if (!sameStrings(approved.dependencyUnitIds, currentContent.dependencyUnitIds)) {
    differences.push('dependency closure')
  }
  if (!sameStrings(approved.executionOrder, currentContent.executionOrder)) {
    differences.push('execution order')
  }
  if (
    !canonicalEqual(
      approved.units.map((unit) => ({
        id: unit.id,
        file: unit.file,
        dependsOn: unit.dependsOn,
        origin: unit.origin,
        existingItemId: unit.existingItemId ?? null,
      })),
      currentContent.units.map((unit) => ({
        id: unit.id,
        file: unit.file,
        dependsOn: unit.dependsOn,
        origin: unit.origin,
        existingItemId: unit.existingItemId ?? null,
      })),
    )
  ) {
    differences.push('units or dependency edges')
  }
  if (!canonicalEqual(approved.exclusions, currentContent.exclusions)) {
    differences.push('exclusions')
  }
  if (!canonicalEqual(approved.conflicts, currentContent.conflicts)) {
    differences.push('conflicts')
  }
  if (
    !canonicalEqual(
      approved.existingTargetFunctionality,
      currentContent.existingTargetFunctionality,
    )
  ) {
    differences.push('target functionality')
  }
  if (
    approved.derivedFrom.targetBaseline !== currentContent.derivedFrom.targetBaseline ||
    approved.derivedFrom.targetRepo !== currentContent.derivedFrom.targetRepo ||
    approved.derivedFrom.sourceCommit !== currentContent.derivedFrom.sourceCommit
  ) {
    differences.push('target baseline')
  }
  return differences.length === 0 ? 'material content' : differences.join(', ')
}

/** Create items atomically from an approved revision, recording dependency order. */
export function createScopePlan(input: CreateScopePlanInput): {
  creation: ScopePlanCreation
  revision: ScopePlanRevision
} {
  const release = acquireScopePlanLock(input.registryDir, 'scope plan creation')
  try {
    return createScopePlanLocked(input)
  } finally {
    release()
  }
}

function createScopePlanLocked(input: CreateScopePlanInput): {
  creation: ScopePlanCreation
  revision: ScopePlanRevision
} {
  const preserved = 'nothing was changed: no items were created'
  const options = validationStoreOptions(input.registryDir)
  const store = loadScopePlanStore(input.registryDir, options)
  verifyScopePlan(store, input.planId, options)
  const revisions = revisionsForPlan(store, input.planId)
  if (revisions.length === 0) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanUnknown,
      `No scope plan ${input.planId}`,
      `registry/scope-plans.json holds no revision for ${input.planId}`,
      'Preview, amend and approve a scope plan first',
      preserved,
    )
  }
  const target =
    input.revision === undefined
      ? (revisions[revisions.length - 1] as ScopePlanRevision)
      : revisions.find((entry) => entry.revision === input.revision)
  if (target === undefined) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanUnknown,
      `No revision ${input.revision} for scope plan ${input.planId}`,
      `stored revisions are ${revisions.map((entry) => entry.revision).join(', ')}`,
      'Read the plan history and create an existing revision',
      preserved,
    )
  }
  const latestRevision = revisions[revisions.length - 1] as ScopePlanRevision
  if (target.revision !== latestRevision.revision) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanApprovalStale,
      `Scope plan ${input.planId} revision ${target.revision} is not the latest revision`,
      `revision ${latestRevision.revision} supersedes it; create the latest revision so the approved preview matches what is created`,
      'Read the latest revision, have the owner approve it if needed, then create that revision',
      preserved,
    )
  }
  if (creationForRevision(store, input.planId, target.revision) !== null) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanAlreadyCreated,
      `Scope plan ${input.planId} revision ${target.revision} was already created`,
      'scope creation runs once per immutable revision',
      'Read the creation record and created items instead',
      'nothing was changed: the existing items and creation record are untouched',
    )
  }
  if (target.conflicts.length > 0 || target.blockers.length > 0) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanConflict,
      `Scope plan ${input.planId} revision ${target.revision} has unresolved conflicts`,
      target.blockers.join('; '),
      'Resolve the conflicts in a new revision, get owner approval, then create',
      preserved,
    )
  }
  const valid = resolveValidApproval(store, input.planId, target, options)
  if (valid.state === 'none' || (valid.state === 'stale' && valid.reason !== 'material-change')) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanApprovalRequired,
      `Scope plan ${input.planId} revision ${target.revision} is not approved`,
      valid.reason === 'revision-mismatch'
        ? `approval covers a different revision, not revision ${target.revision}; approval must name the exact revision and content digest`
        : valid.reason === 'invalid-approval'
          ? 'the stored approval for this revision is not a valid production owner approval'
          : 'owner approval of the plan revision is required before atomic scope creation',
      `Approve revision ${target.revision} with the owner identity, then create`,
      preserved,
    )
  }
  if (valid.state === 'stale' || valid.approval === null) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanApprovalStale,
      `Material change invalidated approval for ${input.planId} revision ${target.revision}`,
      'a later material revision changed included units, exclusions, dependency closure, conflicts, target baseline or execution order; owner renewal is required',
      'Have the owner review and approve the changed revision before creating scope',
      preserved,
    )
  }
  const authorization = authorizeScopeWrite(input, 'scope.prepare', preserved)
  const validation = authorization.validationOnly === true
  const at = clock(input)
  const creationGateRecord = gateRecordFor(authorization, {
    at,
    decision: 'scope plan created',
  })
  const derived = deriveScopePlan({
    registryDir: input.registryDir,
    sourceRepo: input.sourceRepo,
    ...(input.targetRepo === undefined ? {} : { targetRepo: input.targetRepo }),
    ...(input.pinnedSourceCommit === undefined
      ? {}
      : { pinnedSourceCommit: input.pinnedSourceCommit }),
    ...(input.targetBaseline === undefined ? {} : { targetBaseline: input.targetBaseline }),
    existingItems: input.existingItems,
    targetFiles: input.targetFiles,
    request: target.request,
    planId: input.planId,
  })
  if (
    !materiallyEqual(scopePlanContentOf(target), derived.content) ||
    derived.materialFingerprint !== target.materialFingerprint
  ) {
    const changed = materialChangeSummary(target, derived)
    throw scopeRefusal(
      ATLAS_CODES.scopePlanApprovalStale,
      `Material change invalidated approval for ${input.planId} revision ${target.revision}`,
      `the current preview differs from the approved revision in ${changed}; owner renewal is required`,
      'Amend the plan to a new revision for the current state, have the owner approve it, then create',
      preserved,
    )
  }
  if (derived.content.conflicts.length > 0 || derived.content.blockers.length > 0) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanConflict,
      `Scope plan ${input.planId} revision ${target.revision} now has unresolved conflicts`,
      derived.content.blockers.join('; '),
      'Resolve the conflicts in a new revision, get owner approval, then create',
      preserved,
    )
  }

  const content: ScopePlanContent = target
  const currentUnits = derived.content.units
  const existingById = new Map(input.existingItems.map((item) => [item.id, item]))
  const absorptionOptions = absorptionOptionsForRegistry(input.registryDir, input.existingItems)
  const existingUnitById = new Map(
    currentUnits.map((unit) => [unit.id, unit.existingItemId] as const),
  )
  const itemIdsByUnit: Record<string, string> = {}
  let nextNumber = nextItemNumber(input.existingItems)
  for (const unitId of content.executionOrder) {
    const existingItemId = existingUnitById.get(unitId)
    if (existingItemId !== undefined) {
      const existing = existingById.get(existingItemId)
      if (existing !== undefined && !isSkippedByEngineRules(existing, [], absorptionOptions)) {
        itemIdsByUnit[unitId] = existingItemId
        continue
      }
    }
    const assigned = `F-${String(nextNumber).padStart(3, '0')}`
    nextNumber += 1
    itemIdsByUnit[unitId] = assigned
  }
  const unitsById = new Map(currentUnits.map((unit) => [unit.id, unit]))
  const area = defaultAreaForPlan(content)
  const itemsToWrite: PortItem[] = []
  const dependsOn: Record<string, string[]> = {}
  const reusedEdgeViolations: string[] = []
  for (const unitId of content.executionOrder) {
    const itemId = itemIdsByUnit[unitId] as string
    const unit = unitsById.get(unitId)
    if (unit === undefined) continue
    const dependencyItemIds = [
      ...new Set(
        unit.dependsOn
          .map((dependencyUnitId) => itemIdsByUnit[dependencyUnitId])
          .filter((value): value is string => value !== undefined && value !== itemId),
      ),
    ].sort()
    const existingItemId = existingUnitById.get(unitId)
    if (existingItemId === itemId) {
      const existing = existingById.get(itemId)
      const actual = [
        ...new Set((existing?.dependsOn ?? []).filter((dependency) => dependency !== itemId)),
      ].sort()
      if (!sameStrings(dependencyItemIds, actual)) {
        reusedEdgeViolations.push(
          `existing item ${itemId} (${unit.file}): approved dependsOn [${dependencyItemIds.join(', ') || 'none'}] but stored dependsOn [${actual.join(', ') || 'none'}]`,
        )
      }
      dependsOn[itemId] = actual
      continue
    }
    dependsOn[itemId] = dependencyItemIds
    const sourceNodeId = unit.nodeId ?? fileNodeId(input.sourceRepo, unit.file)
    const pointer = unit.evidence[0] ?? `${input.sourceRepo}:${unit.file}`
    const item: PortItem = portItemSchema.parse({
      schemaVersion: 1,
      id: itemId,
      unitKey: `file:${input.sourceRepo}:${unit.file}`,
      title: unit.title.trim() === '' ? basename(unit.file) : unit.title,
      area,
      parity: 'none',
      sourceNodeIds: [sourceNodeId],
      tierPointers: [{ tier: 'tier2', pointer, sourceNodeId }],
      evidence: unit.evidence.length === 0 ? [pointer] : [...unit.evidence],
      links: [],
      tickets: [],
      ...(dependencyItemIds.length === 0 ? {} : { dependsOn: dependencyItemIds }),
      scopePlan: { planId: input.planId, revision: target.revision, unitId },
      ...(validation ? { validationOnly: true, gateRecord: creationGateRecord } : {}),
    })
    itemsToWrite.push(item)
  }
  if (reusedEdgeViolations.length > 0) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanConflict,
      'Scope creation would drop approved dependency edges on reused existing items',
      reusedEdgeViolations.join('; '),
      'Existing items are reused untouched: exclude the unit, or skip the existing item with a decision reference so a fresh item carries the approved dependencies, then amend and approve the plan',
      preserved,
    )
  }
  const expectedOrderIds = content.executionOrder.map((unitId) => itemIdsByUnit[unitId] as string)
  const queueOrder = orderQueuedItems([...input.existingItems, ...itemsToWrite])
  const planItemIds = new Set(expectedOrderIds)
  const queuePlanOrder = queueOrder.filter((itemId) => planItemIds.has(itemId))
  if (!sameStrings(queuePlanOrder, expectedOrderIds)) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanConflict,
      'The approved execution order does not match queue order after creation',
      `queue order over the resulting items would be ${queuePlanOrder.join(' -> ') || '(none)'}, but the approved execution order is ${expectedOrderIds.join(' -> ') || '(none)'}`,
      'Existing items are reused untouched: amend the plan execution order to match queue ordering for the reused item area and id, exclude the unit, or skip the existing item with a decision reference, then get owner approval',
      preserved,
    )
  }
  const createdItemIds = itemsToWrite.map((item) => item.id)
  const reusedItemIds = Object.entries(itemIdsByUnit)
    .filter(([unitId, itemId]) => existingUnitById.get(unitId) === itemId)
    .map(([, itemId]) => itemId)
    .sort()
  const creationItems: ScopePlanCreationItem[] = content.executionOrder.map((unitId) => {
    const unit = unitsById.get(unitId)
    const itemId = itemIdsByUnit[unitId] as string
    return {
      unitId,
      itemId,
      file: unit?.file ?? '',
      existing: reusedItemIds.includes(itemId),
    }
  })
  const gateRecord = creationGateRecord
  const creation: ScopePlanCreation = {
    planId: input.planId,
    revision: target.revision,
    approvedRevision: valid.approvedRevision as number,
    materialFingerprint: target.materialFingerprint,
    contentDigest: target.contentDigest,
    createdAt: at,
    createdBy: gateRecord,
    createdItemIds,
    reusedItemIds,
    items: creationItems,
    itemIdsByUnit,
    executionOrder: content.executionOrder,
    exclusions: content.exclusions,
    dependsOn,
  }
  const itemsDir = join(input.registryDir, validation ? ITEMS_VALIDATION_DIR : ITEMS_DIR)
  const itemsDirExisted = existsSync(itemsDir)
  try {
    commitAtomicWrites({
      itemWrites: itemsToWrite.map((item) => ({
        path:
          validation === true
            ? validationItemPath(input.registryDir, item.id)
            : itemPath(input.registryDir, item.id),
        value: asJson(item),
      })),
      storeWrite: {
        path: scopePlansPath(input.registryDir, options),
        value: scopePlanStoreDocument({
          ...store,
          creations: [...store.creations, creation],
        }),
      },
      itemsDir,
      itemsDirExisted,
      ...(input.atomicWriteHooks?.write === undefined
        ? {}
        : { write: input.atomicWriteHooks.write }),
      ...(input.atomicWriteHooks?.remove === undefined
        ? {}
        : { remove: input.atomicWriteHooks.remove }),
    })
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.scopePlanInvalid,
      message: 'Scope creation failed and was rolled back',
      why: error instanceof Error ? error.message : String(error),
      fix: 'Inspect the registry folder and disk state, then retry the creation',
      preserved:
        'nothing was changed: every item file written by this attempt and the plan store were rolled back',
    })
  }
  recordEvent(
    input.registryDir,
    input.eventLog,
    'scope.plan.created',
    input.planId,
    authorization,
    at,
    {
      revision: target.revision,
      approvedRevision: creation.approvedRevision,
      createdItemIds,
      reusedItemIds,
      executionOrder: content.executionOrder,
    },
  )
  return { creation, revision: target }
}

/** Stored revision history and approval/creation blockers for one scope plan. */
export function scopePlanDetail(registryDir: string, planId: string): ScopePlanDetail {
  const options = validationStoreOptions(registryDir)
  const store = loadScopePlanStore(registryDir, options)
  verifyScopePlan(store, planId, options)
  const revisions = revisionsForPlan(store, planId)
  if (revisions.length === 0) {
    throw scopeRefusal(
      ATLAS_CODES.scopePlanUnknown,
      `No scope plan ${planId}`,
      `registry/scope-plans.json holds no revision for ${planId}`,
      'List scope plans or preview a capability to start one',
      'nothing was changed: the workspace was only read',
    )
  }
  const latest = revisions[revisions.length - 1] as ScopePlanRevision
  const approvals = approvalsForPlan(store, planId)
  const creations = store.creations.filter((creation) => creation.planId === planId)
  const valid = resolveValidApproval(store, planId, latest, options)
  const creation = creationForRevision(store, planId, latest.revision)
  const blockers: string[] = [...latest.blockers]
  if (valid.state === 'none') {
    blockers.push(
      `Approval is required before scope creation: no owner approval covers revision ${latest.revision}.`,
    )
  } else if (valid.state === 'stale') {
    if (valid.reason === 'material-change') {
      blockers.push(
        `Material change after approval invalidated the previous approval for revision ${latest.revision}; owner renewal is required.`,
      )
    } else if (valid.reason === 'revision-mismatch') {
      blockers.push(
        `Approval covers a different revision than ${latest.revision}; owner approval of revision ${latest.revision} is required.`,
      )
    } else {
      blockers.push(
        `The stored approval for revision ${latest.revision} is not a valid production owner approval; owner renewal is required.`,
      )
    }
  }
  return {
    planId,
    revisions,
    approvals,
    creations,
    latest,
    status: {
      approvalState: valid.state,
      approvedRevision: valid.approvedRevision,
      created: creation !== null,
      createdItemIds: creation?.createdItemIds ?? [],
      blockers,
    },
  }
}

export interface CurrentScopePlanDrift {
  blocker: string | null
  code: string | null
  materialFingerprint: string | null
}

/**
 * Re-derive the latest revision over current registry/build inputs to expose
 * a material change since the revision was stored. Read-only.
 */
export function currentScopePlanDrift(
  input: ScopePlanContext & { planId: string },
): CurrentScopePlanDrift {
  const options = validationStoreOptions(input.registryDir)
  const store = loadScopePlanStore(input.registryDir, options)
  const latestRaw = latestRevisionForPlan(store, input.planId)
  if (latestRaw !== null) verifyScopePlan(store, input.planId, options)
  const latest = latestRaw
  if (latest === null) {
    return {
      blocker: `No scope plan ${input.planId} is stored.`,
      code: ATLAS_CODES.scopePlanUnknown,
      materialFingerprint: null,
    }
  }
  try {
    const derived = deriveScopePlan({
      registryDir: input.registryDir,
      sourceRepo: input.sourceRepo,
      ...(input.targetRepo === undefined ? {} : { targetRepo: input.targetRepo }),
      ...(input.pinnedSourceCommit === undefined
        ? {}
        : { pinnedSourceCommit: input.pinnedSourceCommit }),
      ...(input.targetBaseline === undefined ? {} : { targetBaseline: input.targetBaseline }),
      existingItems: input.existingItems.filter(
        (item) =>
          !(item.scopePlan?.planId === input.planId && item.scopePlan.revision === latest.revision),
      ),
      targetFiles: input.targetFiles,
      request: latest.request,
      planId: input.planId,
    })
    if (
      !materiallyEqual(scopePlanContentOf(latest), derived.content) ||
      derived.materialFingerprint !== latest.materialFingerprint
    ) {
      const changed = materialChangeSummary(latest, derived)
      return {
        blocker: `Material change since revision ${latest.revision}: ${changed} differ from the stored plan; owner renewal is required before creation.`,
        code: ATLAS_CODES.scopePlanApprovalStale,
        materialFingerprint: derived.materialFingerprint,
      }
    }
    return {
      blocker: null,
      code: null,
      materialFingerprint: derived.materialFingerprint,
    }
  } catch (error) {
    if (error instanceof AtlasError) {
      return {
        blocker: `${error.code}: ${error.message}`,
        code: error.code,
        materialFingerprint: null,
      }
    }
    throw error
  }
}

export function listScopePlans(registryDir: string): string[] {
  return knownPlanIds(loadScopePlanStore(registryDir, validationStoreOptions(registryDir)))
}

export { gateRecordRefusalReason }
