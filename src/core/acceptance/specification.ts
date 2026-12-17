import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import {
  type AcceptanceReferenceProvenance,
  acceptanceOwnerApprovalSchema,
  type BehaviourSpec,
  type BehaviourSpecEscalation,
  type BehaviourSpecFreezeFile,
  type BehaviourSpecFreezeRecord,
  type BehaviourSpecSourceEvidence,
  behaviourSpecFreezeFileSchema,
  behaviourSpecFreezeRecordSchema,
  behaviourSpecSchema,
  behaviourSpecSourceEvidenceSchema,
  type GateRecord,
  pinnedCommitSchema,
} from '../../shared/contracts.ts'
import { gateRecordRefusalReason } from '../../shared/gate-authority.ts'
import { asJson } from '../../shared/json.ts'
import { criteriaGate } from '../criteria/gate.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { EventLog } from '../events/log.ts'
import { GraphStore } from '../graph/store.ts'
import {
  type Authorization,
  authorizeAction,
  eventIdentityFields,
  gateRecordFor,
  isValidationWorkspace,
  type ResolvedIdentity,
} from '../identity/store.ts'
import { canonicalJson } from '../proof/digest.ts'
import { isPathInsideOrEqual } from '../queue/job-sheet.ts'
import { requirePortItem } from '../registry/items.ts'
import { writeJsonAtomic } from '../registry/write.ts'
import {
  DB_FILE,
  loadWorkspace,
  repositoryByRole,
  samePath,
  type Workspace,
} from '../workspace/config.ts'

/** Tracked acceptance storage root under the workspace registry (D46). */
export const ACCEPTANCE_DIR = 'acceptance'
/** Isolated validation-simulation acceptance storage root. */
export const VALIDATION_ACCEPTANCE_DIR = 'acceptance.validation'
export const SPECS_DIR = 'specs'
export const FREEZES_DIR = 'freezes'
export const SUITES_DIR = 'suites'
export const EVIDENCE_DIR = 'evidence'

export function acceptanceDir(registryDir: string): string {
  return join(
    registryDir,
    isValidationWorkspace(registryDir) ? VALIDATION_ACCEPTANCE_DIR : ACCEPTANCE_DIR,
  )
}

export function specDir(registryDir: string, itemId: string): string {
  return join(acceptanceDir(registryDir), SPECS_DIR, itemId)
}

export function specFilePath(registryDir: string, itemId: string, revision: number): string {
  return join(specDir(registryDir, itemId), `v${revision}.json`)
}

export function freezesFilePath(registryDir: string, itemId: string): string {
  return join(acceptanceDir(registryDir), FREEZES_DIR, `${itemId}.json`)
}

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

export function specDigestOf(spec: BehaviourSpec): string {
  return sha256Hex(canonicalJson(spec))
}

export function sourceEvidenceDigestOf(entries: readonly BehaviourSpecSourceEvidence[]): string {
  return sha256Hex(canonicalJson(entries))
}

export function referenceProvenanceOf(
  entries: readonly BehaviourSpec['referenceFixtures'][number][],
): {
  inferredFromSpecification: number
  observedFromSource: number
} {
  let inferredFromSpecification = 0
  let observedFromSource = 0
  for (const entry of entries) {
    if (entry.provenance === 'inferred-from-specification') inferredFromSpecification += 1
    else observedFromSource += 1
  }
  return { inferredFromSpecification, observedFromSource }
}

/**
 * Honest summary of reference provenance: any inferred reference makes the
 * whole set inferred, never claimed as independently observed from source.
 */
export function sourceEquivalenceOf(
  provenances: readonly { provenance: AcceptanceReferenceProvenance }[],
): 'not-claimed' | 'inferred-from-specification' | 'observed-from-source' {
  if (provenances.length === 0) return 'not-claimed'
  if (provenances.some((entry) => entry.provenance === 'inferred-from-specification')) {
    return 'inferred-from-specification'
  }
  return 'observed-from-source'
}

function specInvalid(
  why: string,
  preserved = 'nothing was changed: no specification was written',
): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.verificationSpecInvalid,
    message: 'The behavioural specification is not valid',
    why,
    fix: 'Author a complete specification revision with pinned source evidence and expected behaviours, then retry',
    preserved,
  })
}

export function loadBehaviourSpec(
  registryDir: string,
  itemId: string,
  revision: number,
): BehaviourSpec | null {
  const path = specFilePath(registryDir, itemId, revision)
  if (!existsSync(path)) return null
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecInvalid,
      message: `Behavioural specification v${revision} for ${itemId} is not valid JSON`,
      why: error instanceof Error ? error.message : String(error),
      fix: 'Fix the specification file, or author a new revision',
      preserved: 'nothing was changed: the specification was only read',
    })
  }
  const parsed = behaviourSpecSchema.safeParse(raw)
  if (!parsed.success) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecInvalid,
      message: `Behavioural specification v${revision} for ${itemId} does not match the schema`,
      why: parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
      fix: 'Fix the specification file so it matches the behavioural specification schema',
      preserved: 'nothing was changed: the specification was only read',
    })
  }
  if (parsed.data.itemId !== itemId || parsed.data.revision !== revision) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecInvalid,
      message: `Behavioural specification file v${revision} for ${itemId} carries different identity fields`,
      why: `file says item ${parsed.data.itemId} revision ${parsed.data.revision}, expected item ${itemId} revision ${revision}`,
      fix: 'Restore the matching specification file or author a new revision',
      preserved: 'nothing was changed: the specification was only read',
    })
  }
  return parsed.data
}

export function listBehaviourSpecRevisions(registryDir: string, itemId: string): number[] {
  const dir = specDir(registryDir, itemId)
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .map((name) => /^v(\d+)\.json$/.exec(name)?.[1])
    .filter((value): value is string => value !== undefined)
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value > 0)
    .sort((a, b) => a - b)
}

export function latestBehaviourSpec(registryDir: string, itemId: string): BehaviourSpec | null {
  const revisions = listBehaviourSpecRevisions(registryDir, itemId)
  const latest = revisions.at(-1)
  return latest === undefined ? null : loadBehaviourSpec(registryDir, itemId, latest)
}

export interface SaveBehaviourSpecDraftInput {
  registryDir: string
  spec: unknown
  identity: string | ResolvedIdentity
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
}

function authorizeSpecAuthor(input: {
  registryDir: string
  identity: string | ResolvedIdentity
  now?: (() => Date) | undefined
}): Authorization {
  return authorizeAction({
    registryDir: input.registryDir,
    identity: input.identity,
    action: 'acceptance.author',
    ...(input.now === undefined ? {} : { now: input.now() }),
  })
}

/** Save one verifier-authored specification revision; earlier revisions are immutable. */
export function saveBehaviourSpecDraft(input: SaveBehaviourSpecDraftInput): BehaviourSpec {
  const authorization = authorizeSpecAuthor(input)
  const parsed = behaviourSpecSchema.safeParse(input.spec)
  if (!parsed.success) {
    throw specInvalid(
      parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
    )
  }
  const { validationOnly: _incomingValidationOnly, ...specFields } = parsed.data
  const spec = behaviourSpecSchema.parse({
    ...specFields,
    ...(authorization.validationOnly ? { validationOnly: true } : {}),
  })
  if (spec.approval !== undefined) {
    throw specInvalid(
      'a specification draft cannot carry owner approval; the owner records approval separately',
    )
  }
  if (spec.materialDecisions.some((decision) => decision.approval !== undefined)) {
    throw specInvalid(
      'a specification draft cannot carry material decision approvals; the owner records them separately',
    )
  }
  if (spec.escalations.some((escalation) => escalation.resolvedBy !== undefined)) {
    throw specInvalid(
      'a specification draft cannot carry owner escalation resolutions; the owner resolves them separately',
    )
  }
  const item = requirePortItem(input.registryDir, spec.itemId)
  const criteria = item.criteria
  if (criteria === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecStale,
      message: `Item ${spec.itemId} has no acceptance criteria to specify`,
      why: 'the behavioural specification is derived from the approved criteria and pinned source evidence',
      fix: 'Draft and approve the acceptance criteria first, then author the behavioural specification',
      preserved: 'nothing was changed: no specification was written',
    })
  }
  if (criteria.revision !== spec.criteriaRevision) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecStale,
      message: `Specification targets criteria revision ${spec.criteriaRevision}, but ${spec.itemId} is at revision ${criteria.revision}`,
      why: 'a specification is bound to one criteria revision and must be re-authored when criteria change',
      fix: `Author the specification against criteria revision ${criteria.revision}`,
      preserved: 'nothing was changed: no specification was written',
    })
  }
  const criterionIds = new Set(criteria.entries.map((entry) => entry.id))
  for (const expected of spec.expectedBehaviours) {
    if (!criterionIds.has(expected.criterionId)) {
      throw specInvalid(
        `expected behaviour names criterion ${expected.criterionId}, which is not in criteria revision ${criteria.revision}`,
      )
    }
  }
  for (const fixture of spec.referenceFixtures) {
    for (const criterionId of fixture.criterionIds) {
      if (!criterionIds.has(criterionId)) {
        throw specInvalid(
          `reference fixture ${fixture.id} names criterion ${criterionId}, which is not in criteria revision ${criteria.revision}`,
        )
      }
    }
  }
  const existing = listBehaviourSpecRevisions(input.registryDir, spec.itemId)
  const latest = existing.at(-1) ?? 0
  if (spec.revision !== latest + 1) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecInvalid,
      message: `Specification revision ${spec.revision} cannot be written for ${spec.itemId}`,
      why:
        latest === 0
          ? `this is the first specification revision for ${spec.itemId}; use revision 1`
          : `revision ${latest} already exists and specifications are append-only; the next revision is ${latest + 1}`,
      fix: `Author revision ${latest + 1} instead; earlier specification revisions are never overwritten`,
      preserved: 'nothing was changed: existing specification revisions are unchanged',
    })
  }
  const path = specFilePath(input.registryDir, spec.itemId, spec.revision)
  writeJsonAtomic(path, asJson(spec))
  const eventLog = input.eventLog ?? new EventLog(join(input.registryDir, 'events.jsonl'))
  try {
    eventLog.append({
      kind: 'acceptance.specDrafted',
      subjectId: spec.itemId,
      ...eventIdentityFields(authorization, {
        actor: authorization.identityId,
        decision: 'behavioural specification drafted',
        criteriaRevision: spec.criteriaRevision,
      }),
      time: (input.now ?? (() => new Date()))().toISOString(),
      after: asJson({
        revision: spec.revision,
        criteriaRevision: spec.criteriaRevision,
        digest: specDigestOf(spec),
        expectedBehaviours: spec.expectedBehaviours.length,
        referenceFixtures: spec.referenceFixtures.length,
        materialDecisions: spec.materialDecisions.length,
        escalations: spec.escalations.map((entry) => ({ id: entry.id, kind: entry.kind })),
        sourceEvidence: spec.sourceEvidence.length,
      }),
    })
  } catch {
    // The stored specification is the record; an event append failure does not undo it.
  }
  return spec
}

function assertOwnerApproval(authorization: Authorization, subject: string): void {
  if (authorization.validationOnly) {
    if (
      authorization.workspaceClassification === 'validation' &&
      (authorization.identityKind === 'owner' || authorization.identityKind === 'validation')
    ) {
      return
    }
    throw new AtlasError({
      code: ATLAS_CODES.identityOwnerRequired,
      message: `${subject} requires the human owner, not a validation simulation`,
      why: 'validation-only approval never qualifies as production owner authorization (D42)',
      fix: 'Act with the production owner identity and its credential',
      preserved: 'nothing was changed: no approval was written',
    })
  }
  if (authorization.identityKind !== 'owner') {
    throw new AtlasError({
      code: ATLAS_CODES.identityOwnerRequired,
      message: `${subject} requires the human owner`,
      why: `the acting identity kind is ${authorization.identityKind}`,
      fix: 'Act with the owner identity and credential',
      preserved: 'nothing was changed: no approval was written',
    })
  }
}

export interface ResolveSpecEscalationInput {
  registryDir: string
  itemId: string
  revision: number
  escalationId: string
  resolution: string
  identity: string | ResolvedIdentity
  by?: string | undefined
  evidenceRevision?: string | undefined
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
}

/** Owner resolution of one escalation on an unapproved specification draft. */
export function resolveSpecEscalation(input: ResolveSpecEscalationInput): BehaviourSpec {
  const authorization = authorizeAction({
    registryDir: input.registryDir,
    identity: input.identity,
    action: 'specification.approve',
    ...(input.by === undefined ? {} : { by: input.by }),
    ...(input.now === undefined ? {} : { now: input.now() }),
  })
  assertOwnerApproval(authorization, 'resolving a behavioural specification escalation')
  const spec = loadBehaviourSpec(input.registryDir, input.itemId, input.revision)
  if (spec === null) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecUnknown,
      message: `No behavioural specification v${input.revision} for ${input.itemId}`,
      why: `registry/acceptance/specs/${input.itemId}/v${input.revision}.json does not exist`,
      fix: 'Author the specification revision first, then resolve its escalations',
      preserved: 'nothing was changed: no specification file exists to edit',
    })
  }
  if (spec.approval !== undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecNotApproved,
      message: `Specification v${input.revision} for ${input.itemId} is already owner-approved and immutable`,
      why: 'an approved specification revision is never edited; author a new revision instead',
      fix: 'Author the next specification revision and resolve the escalation there',
      preserved: 'the approved specification revision is unchanged',
    })
  }
  const index = spec.escalations.findIndex((entry) => entry.id === input.escalationId)
  if (index < 0) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecInvalid,
      message: `Specification v${input.revision} for ${input.itemId} has no escalation ${input.escalationId}`,
      why: `escalations: ${spec.escalations.map((entry) => entry.id).join(', ') || '(none)'}`,
      fix: 'Resolve an escalation by the id the specification carries',
      preserved: 'the specification is unchanged',
    })
  }
  const resolution = input.resolution.trim()
  if (resolution === '') {
    throw specInvalid('an owner escalation resolution must say what was decided')
  }
  const at = (input.now ?? (() => new Date()))().toISOString()
  const gateRecord: GateRecord = gateRecordFor(authorization, {
    at,
    decision: 'behavioural specification escalation resolved',
    criteriaRevision: spec.criteriaRevision,
    ...(input.evidenceRevision === undefined ? {} : { evidenceRevision: input.evidenceRevision }),
  })
  const escalations = spec.escalations.map(
    (entry, candidate): BehaviourSpecEscalation =>
      candidate === index
        ? { ...entry, status: 'resolved', resolution, resolvedBy: gateRecord }
        : entry,
  )
  const updated = behaviourSpecSchema.parse({ ...spec, escalations })
  writeJsonAtomic(specFilePath(input.registryDir, spec.itemId, spec.revision), asJson(updated))
  const eventLog = input.eventLog ?? new EventLog(join(input.registryDir, 'events.jsonl'))
  try {
    eventLog.append({
      kind: 'acceptance.specEscalationResolved',
      subjectId: spec.itemId,
      ...eventIdentityFields(authorization, {
        actor: input.by ?? authorization.identityId,
        decision: 'behavioural specification escalation resolved',
        criteriaRevision: spec.criteriaRevision,
      }),
      ...(input.evidenceRevision === undefined ? {} : { evidenceRevision: input.evidenceRevision }),
      time: at,
      after: asJson({
        revision: spec.revision,
        escalationId: input.escalationId,
        resolution,
        gateRecord,
      }),
    })
  } catch {
    // The stored specification is the record.
  }
  return updated
}

export interface ApproveBehaviourSpecInput {
  registryDir: string
  itemId: string
  revision: number
  identity: string | ResolvedIdentity
  by?: string | undefined
  evidenceRevision?: string | undefined
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
}

/**
 * Owner approval of one specification revision and every listed material
 * business decision, with identity, authority, timestamps, criteria revision
 * and evidence revision recorded on each approval (D38, D46). Refused while
 * any escalation is unresolved; deterministic reference fixtures need no
 * individual approval and are not approved here.
 */
export function approveBehaviourSpec(input: ApproveBehaviourSpecInput): BehaviourSpec {
  const authorization = authorizeAction({
    registryDir: input.registryDir,
    identity: input.identity,
    action: 'specification.approve',
    ...(input.by === undefined ? {} : { by: input.by }),
    ...(input.now === undefined ? {} : { now: input.now() }),
  })
  assertOwnerApproval(authorization, 'approving a behavioural specification')
  const spec = loadBehaviourSpec(input.registryDir, input.itemId, input.revision)
  if (spec === null) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecUnknown,
      message: `No behavioural specification v${input.revision} for ${input.itemId}`,
      why: `registry/acceptance/specs/${input.itemId}/v${input.revision}.json does not exist`,
      fix: 'Author the specification revision first, then approve it',
      preserved: 'nothing was changed: no specification file exists to approve',
    })
  }
  if (spec.approval !== undefined && spec.approval.revision === spec.revision) {
    return spec
  }
  const unresolved = spec.escalations.filter((entry) => entry.status !== 'resolved')
  if (unresolved.length > 0) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecEscalated,
      message: `Specification v${spec.revision} for ${spec.itemId} has unresolved escalations`,
      why: unresolved
        .map((entry) => `${entry.id} (${entry.kind}): ${entry.description}`)
        .join('; '),
      fix: 'Resolve ambiguous behaviour, conflicting evidence and intentional deviations with the owner, or escalate them explicitly, before approval',
      preserved: 'the specification is unchanged and unapproved',
    })
  }
  const item = requirePortItem(input.registryDir, spec.itemId)
  if (item.criteria === undefined || item.criteria.revision !== spec.criteriaRevision) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecStale,
      message: `Specification v${spec.revision} targets criteria revision ${spec.criteriaRevision}, which is no longer current for ${spec.itemId}`,
      why: `the current criteria revision is ${item.criteria?.revision ?? '(none)'}`,
      fix: 'Author a new specification revision against the current criteria revision',
      preserved: 'the specification is unchanged and unapproved',
    })
  }
  const at = (input.now ?? (() => new Date()))().toISOString()
  const evidenceRevision =
    input.evidenceRevision ?? `spec:${spec.revision}:criteria:${spec.criteriaRevision}`
  const gateRecord = gateRecordFor(authorization, {
    at,
    decision: 'behavioural specification approved',
    criteriaRevision: spec.criteriaRevision,
    evidenceRevision,
  })
  const by = input.by ?? authorization.identityId
  const approval = {
    revision: spec.revision,
    by,
    at,
    evidenceRevision,
    gateRecord,
  }
  const materialDecisions = spec.materialDecisions.map((decision) =>
    decision.approval === undefined
      ? {
          ...decision,
          approval: acceptanceOwnerApprovalSchema.parse({
            by,
            at,
            evidenceRevision,
            gateRecord: gateRecordFor(authorization, {
              at,
              decision: `material business decision approved: ${decision.id}`,
              criteriaRevision: spec.criteriaRevision,
              evidenceRevision,
            }),
          }),
        }
      : decision,
  )
  const updated = behaviourSpecSchema.parse({ ...spec, approval, materialDecisions })
  writeJsonAtomic(specFilePath(input.registryDir, spec.itemId, spec.revision), asJson(updated))
  const eventLog = input.eventLog ?? new EventLog(join(input.registryDir, 'events.jsonl'))
  try {
    eventLog.append({
      kind: 'acceptance.specApproved',
      subjectId: spec.itemId,
      ...eventIdentityFields(authorization, {
        actor: by,
        decision: 'behavioural specification approved',
        criteriaRevision: spec.criteriaRevision,
      }),
      evidenceRevision,
      time: at,
      after: asJson({
        revision: spec.revision,
        criteriaRevision: spec.criteriaRevision,
        digest: specDigestOf(updated),
        materialDecisions: materialDecisions.map((decision) => decision.id),
        approval,
      }),
    })
  } catch {
    // The stored specification is the record.
  }
  return updated
}

function sourceEvidenceInvalid(why: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.acceptanceSourceUnresolved,
    message: 'Pinned source evidence is not valid',
    why,
    fix: 'Use a safe pinned commit token and a repository-relative path inside the pinned source export, then retry',
    preserved: 'nothing was changed: no acceptance evidence was recorded',
  })
}

function assertExportContained(input: { cacheDir: string; repoRoot: string; commit: string }): {
  exportDir: string
  commit: string
} {
  const commitParsed = pinnedCommitSchema.safeParse(input.commit)
  if (!commitParsed.success) {
    throw sourceEvidenceInvalid(
      `pinned commit ${JSON.stringify(input.commit)} is not a safe single path segment`,
    )
  }
  const commit = commitParsed.data
  const cacheReal = realpathSync.native(input.cacheDir)
  const repoRootReal = realpathSync.native(input.repoRoot)
  if (!isPathInsideOrEqual(repoRootReal, cacheReal) || repoRootReal === cacheReal) {
    throw sourceEvidenceInvalid(
      `the pinned export root ${input.repoRoot} resolves outside the workspace cache`,
    )
  }
  const candidate = resolve(input.repoRoot, commit)
  if (
    !isPathInsideOrEqual(candidate, resolve(input.repoRoot)) ||
    samePath(candidate, input.repoRoot)
  ) {
    throw sourceEvidenceInvalid(`pinned commit ${commit} escapes the repository export folder`)
  }
  if (!existsSync(candidate)) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceSourceUnresolved,
      message: `Pinned source export ${commit} is missing`,
      why: `${candidate} does not exist; source evidence is verified only against pinned exports`,
      fix: 'Run atlas build to pin and export that source commit, or correct the specification pinned source evidence',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  const real = realpathSync.native(candidate)
  if (!isPathInsideOrEqual(real, repoRootReal) || real === repoRootReal) {
    throw sourceEvidenceInvalid(
      `pinned commit ${commit} resolves outside the repository export folder`,
    )
  }
  if (!statSync(real).isDirectory()) {
    throw sourceEvidenceInvalid(`pinned export ${commit} is not a directory`)
  }
  return { exportDir: real, commit }
}

function verifyPinnedExportLocation(input: {
  workspace?: Workspace | undefined
  sourceExportDir?: string | undefined
  sourceCommit?: string | undefined
}): { exportDir: string; commit: string | undefined } | null {
  if (input.sourceExportDir !== undefined) {
    if (input.sourceCommit !== undefined) {
      const parsed = pinnedCommitSchema.safeParse(input.sourceCommit)
      if (!parsed.success) {
        throw sourceEvidenceInvalid(
          `pinned commit ${JSON.stringify(input.sourceCommit)} is not a safe single path segment`,
        )
      }
    }
    const exportDir = resolve(input.sourceExportDir)
    if (!existsSync(exportDir) || !statSync(exportDir).isDirectory()) {
      throw new AtlasError({
        code: ATLAS_CODES.acceptanceSourceUnresolved,
        message: 'The pinned source export folder is missing',
        why: `${exportDir} does not exist or is not a directory`,
        fix: 'Point at a real pinned source export folder, then retry',
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
    return { exportDir: realpathSync.native(exportDir), commit: input.sourceCommit }
  }
  if (input.workspace === undefined) return null
  const workspace = input.workspace
  const source = repositoryByRole(workspace.config, 'source')
  const repoRoot = join(workspace.cacheDir, 'repos', source.name)
  if (!existsSync(repoRoot)) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceSourceUnresolved,
      message: `The pinned source export folder for ${source.name} does not exist`,
      why: `${repoRoot} was not found; the verifier reads only pinned exports, never the live source repository`,
      fix: 'Run atlas build to pin and export the source repository, then retry',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  if (input.sourceCommit !== undefined) {
    return assertExportContained({
      cacheDir: workspace.cacheDir,
      repoRoot,
      commit: input.sourceCommit,
    })
  }
  const dbPath = join(workspace.cacheDir, DB_FILE)
  let pinned: string | undefined
  if (existsSync(dbPath)) {
    let store: GraphStore | undefined
    try {
      store = new GraphStore(dbPath, { readonly: true })
      const build = store.currentBuild()
      pinned = build?.metadata.repos[source.name]?.commit
    } catch {
      // Fall back to the pinned export folders on disk.
    } finally {
      store?.close()
    }
  }
  if (pinned !== undefined) {
    return assertExportContained({
      cacheDir: workspace.cacheDir,
      repoRoot,
      commit: pinned,
    })
  }
  const candidates = readdirSync(repoRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a))
  const fallback = candidates.find((entry) => pinnedCommitSchema.safeParse(entry).success)
  if (fallback === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceSourceUnresolved,
      message: `No pinned source export for ${source.name} is available`,
      why: `${repoRoot} contains no exported commit directory`,
      fix: 'Run atlas build to pin and export the source repository, then retry',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  return assertExportContained({ cacheDir: workspace.cacheDir, repoRoot, commit: fallback })
}

/** One verified pinned source evidence result, read-only. */
export interface VerifiedPinnedSource {
  exportDir: string | null
  commit: string | null
  entries: BehaviourSpecSourceEvidence[]
}

/**
 * Verify every pinned source evidence entry against the pinned export: path
 * containment (realpath inside the export), file existence and exact SHA-256.
 * Every entry commit is validated and normalized; a symlinked commit folder
 * or file escaping `.atlas/repos/<repo>` is refused. The live source
 * repository is never touched, executed or written.
 */
export function verifyPinnedSourceEvidence(input: {
  workspace?: Workspace | undefined
  registryDir?: string | undefined
  sourceExportDir?: string | undefined
  entries: readonly BehaviourSpecSourceEvidence[]
}): VerifiedPinnedSource {
  if (input.entries.length === 0) return { exportDir: null, commit: null, entries: [] }
  const parsedEntries = behaviourSpecSourceEvidenceSchema.array().safeParse(input.entries)
  if (!parsedEntries.success) {
    throw sourceEvidenceInvalid(
      parsedEntries.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
    )
  }
  const entries = parsedEntries.data
  const commits = [
    ...new Set(
      entries
        .map((entry) => entry.commit)
        .filter((commit): commit is string => commit !== undefined),
    ),
  ]
  if (commits.length > 1) {
    throw sourceEvidenceInvalid(
      `source evidence names conflicting pinned commits: ${commits.join(', ')}`,
    )
  }
  const commitHint = commits[0]
  const workspace =
    input.workspace ??
    (input.registryDir === undefined
      ? undefined
      : (() => {
          try {
            const root = resolve(input.registryDir, '..')
            if (!existsSync(join(root, 'atlas.config.json'))) return undefined
            return loadWorkspace(root)
          } catch {
            return undefined
          }
        })())
  const location = verifyPinnedExportLocation({
    ...(workspace === undefined ? {} : { workspace }),
    ...(input.sourceExportDir === undefined ? {} : { sourceExportDir: input.sourceExportDir }),
    ...(commitHint === undefined ? {} : { sourceCommit: commitHint }),
  })
  if (location === null) {
    // Callers without a workspace/source location still get schema-validated
    // entries; CLI and seam paths always supply one and verify every hash.
    return { exportDir: null, commit: commitHint ?? null, entries }
  }
  const exportReal = realpathSync.native(location.exportDir)
  for (const entry of entries) {
    if (
      entry.commit !== undefined &&
      location.commit !== undefined &&
      entry.commit !== location.commit
    ) {
      throw sourceEvidenceInvalid(
        `entry ${entry.pointer} names commit ${entry.commit}, not resolved export commit ${location.commit}`,
      )
    }
    const raw = resolve(location.exportDir, ...entry.path.split('/'))
    if (!isPathInsideOrEqual(raw, resolve(location.exportDir))) {
      throw new AtlasError({
        code: ATLAS_CODES.acceptanceSourceUnresolved,
        message: `Pinned source evidence ${entry.pointer} escapes the pinned export`,
        why: `${entry.path} resolves outside ${location.exportDir}`,
        fix: 'Use a repository-relative path inside the pinned export, then retry',
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
    if (!existsSync(raw)) {
      throw new AtlasError({
        code: ATLAS_CODES.acceptanceSourceUnresolved,
        message: `Pinned source evidence ${entry.pointer} is missing from the pinned export`,
        why: `${entry.path} was not found under ${location.exportDir}`,
        fix: 'Correct the specification pinned source evidence or rebuild the pinned export, then retry',
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
    let real: string
    try {
      real = realpathSync.native(raw)
    } catch (error) {
      throw new AtlasError({
        code: ATLAS_CODES.acceptanceSourceUnresolved,
        message: `Pinned source evidence ${entry.pointer} could not be resolved inside the pinned export`,
        why: error instanceof Error ? error.message : String(error),
        fix: 'Correct the specification pinned source evidence path, then retry',
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
    if (!isPathInsideOrEqual(real, exportReal) || !statSync(real).isFile()) {
      throw new AtlasError({
        code: ATLAS_CODES.acceptanceSourceUnresolved,
        message: `Pinned source evidence ${entry.pointer} escapes the pinned export`,
        why: `${real} resolves outside ${exportReal} or is not a regular file`,
        fix: 'Use a repository-relative path inside the pinned export, then retry',
        preserved: 'nothing was changed: no acceptance evidence was recorded',
      })
    }
    const actual = sha256Hex(readFileSync(real))
    if (actual !== entry.sha256) {
      throw new AtlasError({
        code: ATLAS_CODES.acceptanceSourceMismatch,
        message: `Pinned source evidence ${entry.pointer} does not match its recorded hash`,
        why: `${entry.path} has sha256 ${actual}, recorded ${entry.sha256}`,
        fix: 'The pinned source changed or the specification evidence is stale; author a new specification revision against the current pinned source',
        preserved: 'nothing was changed: the pinned source was only read',
      })
    }
  }
  return {
    exportDir: exportDirForResult(location.exportDir),
    commit: location.commit ?? commitHint ?? null,
    entries,
  }
}

function exportDirForResult(exportDir: string): string {
  return exportDir
}

export interface FreezeBehaviourSpecInput {
  registryDir: string
  itemId: string
  revision: number
  identity: string | ResolvedIdentity
  workspace?: Workspace | undefined
  sourceExportDir?: string | undefined
  now?: (() => Date) | undefined
  eventLog?: EventLog | undefined
}

function loadFreezes(registryDir: string, itemId: string): BehaviourSpecFreezeFile {
  const path = freezesFilePath(registryDir, itemId)
  if (!existsSync(path)) return { schemaVersion: 1, freezes: [] }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecInvalid,
      message: `Freeze history for ${itemId} is not valid JSON`,
      why: error instanceof Error ? error.message : String(error),
      fix: 'Fix registry/acceptance/freezes/<item>.json',
      preserved: 'nothing was changed: the freeze history was only read',
    })
  }
  const parsed = behaviourSpecFreezeFileSchema.safeParse(raw)
  if (!parsed.success) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecInvalid,
      message: `Freeze history for ${itemId} is invalid`,
      why: parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
      fix: 'Fix registry/acceptance/freezes/<item>.json',
      preserved: 'nothing was changed: the freeze history was only read',
    })
  }
  return parsed.data
}

/** Freeze an approved behavioural specification before implementation where possible. */
export function freezeBehaviourSpec(input: FreezeBehaviourSpecInput): BehaviourSpecFreezeRecord {
  const authorization = authorizeSpecAuthor(input)
  const spec = loadBehaviourSpec(input.registryDir, input.itemId, input.revision)
  if (spec === null) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecUnknown,
      message: `No behavioural specification v${input.revision} for ${input.itemId}`,
      why: `registry/acceptance/specs/${input.itemId}/v${input.revision}.json does not exist`,
      fix: 'Author the specification revision first, then freeze it',
      preserved: 'nothing was changed: no freeze was recorded',
    })
  }
  if (spec.approval === undefined || spec.approval.revision !== spec.revision) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecNotApproved,
      message: `Specification v${spec.revision} for ${input.itemId} is not owner-approved`,
      why: 'the owner must approve the behavioural specification and its material business decisions before it can be frozen',
      fix: 'Have the owner approve this specification revision, then freeze it',
      preserved: 'nothing was changed: no freeze was recorded',
    })
  }
  const validation = authorization.validationOnly === true
  const approvalRefusal = gateRecordRefusalReason(
    spec.approval.gateRecord,
    'behavioural specification approval',
    { validation },
  )
  if (approvalRefusal !== undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecNotApproved,
      message: `Specification v${spec.revision} owner approval is not production owner authorization`,
      why: approvalRefusal,
      fix: 'Have the human owner approve the specification revision',
      preserved: 'nothing was changed: no freeze was recorded',
    })
  }
  for (const decision of spec.materialDecisions) {
    if (decision.approval === undefined) {
      throw new AtlasError({
        code: ATLAS_CODES.verificationSpecNotApproved,
        message: `Material business decision ${decision.id} has no owner approval`,
        why: 'material business decisions in the behavioural specification require explicit owner approval',
        fix: 'Have the owner approve the specification revision so its material decisions carry approval',
        preserved: 'nothing was changed: no freeze was recorded',
      })
    }
    const refusal = gateRecordRefusalReason(
      decision.approval.gateRecord,
      `material business decision ${decision.id} approval`,
      { validation },
    )
    if (refusal !== undefined) {
      throw new AtlasError({
        code: ATLAS_CODES.verificationSpecNotApproved,
        message: `Material business decision ${decision.id} approval is not production owner authorization`,
        why: refusal,
        fix: 'Have the human owner approve the specification revision',
        preserved: 'nothing was changed: no freeze was recorded',
      })
    }
  }
  const unresolved = spec.escalations.filter((entry) => entry.status !== 'resolved')
  if (unresolved.length > 0) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecEscalated,
      message: `Specification v${spec.revision} for ${input.itemId} has unresolved escalations`,
      why: unresolved
        .map((entry) => `${entry.id} (${entry.kind}): ${entry.description}`)
        .join('; '),
      fix: 'Resolve ambiguous behaviour, conflicting evidence and intentional deviations with the owner before freezing',
      preserved: 'nothing was changed: no freeze was recorded',
    })
  }
  for (const escalation of spec.escalations) {
    if (escalation.resolvedBy === undefined) continue
    const validResolution = validation
      ? escalation.resolvedBy.workspaceClassification === 'validation' &&
        (escalation.resolvedBy.identityKind === 'owner' ||
          escalation.resolvedBy.identityKind === 'validation')
      : escalation.resolvedBy.identityKind === 'owner' &&
        escalation.resolvedBy.validationOnly !== true
    if (!validResolution) {
      throw new AtlasError({
        code: ATLAS_CODES.verificationSpecEscalated,
        message: validation
          ? `Escalation ${escalation.id} was not resolved by a validation simulation owner decision`
          : `Escalation ${escalation.id} was not resolved by a production owner decision`,
        why: `resolvedBy identity kind ${escalation.resolvedBy.identityKind}`,
        fix: 'Have the human owner resolve the escalation with the owner identity',
        preserved: 'nothing was changed: no freeze was recorded',
      })
    }
  }
  const item = requirePortItem(input.registryDir, spec.itemId)
  const criteria = item.criteria
  if (criteria === undefined || criteria.revision !== spec.criteriaRevision) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecStale,
      message: `Specification v${spec.revision} targets criteria revision ${spec.criteriaRevision}, which is not current for ${input.itemId}`,
      why: `the current criteria revision is ${criteria?.revision ?? '(none)'}`,
      fix: 'Author and approve a new specification revision against the current criteria revision',
      preserved: 'nothing was changed: no freeze was recorded',
    })
  }
  const criteriaIssues = criteriaGate(criteria, { validation }).blockers
  if (criteriaIssues.length > 0) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecNotApproved,
      message: `Criteria revision ${criteria.revision} for ${input.itemId} has not passed its approval gate`,
      why: criteriaIssues.join('; '),
      fix: 'Approve the current criteria revision, then freeze the behavioural specification',
      preserved: 'nothing was changed: no freeze was recorded',
    })
  }
  const expectedIds = new Set(spec.expectedBehaviours.map((entry) => entry.criterionId))
  const missingExpected = criteria.entries
    .map((entry) => entry.id)
    .filter((criterionId) => !expectedIds.has(criterionId))
  if (missingExpected.length > 0) {
    throw specInvalid(
      `expected behaviours do not cover approved criteria: ${missingExpected.join(', ')}`,
      'nothing was changed: no freeze was recorded',
    )
  }
  verifyPinnedSourceEvidence({
    ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
    ...(input.sourceExportDir === undefined ? {} : { sourceExportDir: input.sourceExportDir }),
    entries: spec.sourceEvidence,
  })
  const digest = specDigestOf(spec)
  const freezes = loadFreezes(input.registryDir, spec.itemId)
  const existing = freezes.freezes.find(
    (record) =>
      record.specRevision === spec.revision && record.criteriaRevision === spec.criteriaRevision,
  )
  if (existing !== undefined) {
    if (existing.specDigest !== digest) {
      throw new AtlasError({
        code: ATLAS_CODES.verificationSpecTampered,
        message: `Specification v${spec.revision} for ${spec.itemId} changed after it was frozen`,
        why: `frozen digest ${existing.specDigest} differs from current ${digest}`,
        fix: 'Restore the frozen specification revision or author a new revision',
        preserved: 'the existing freeze record is unchanged',
      })
    }
    return existing
  }
  const at = (input.now ?? (() => new Date()))().toISOString()
  const frozenBy = gateRecordFor(authorization, {
    at,
    decision: 'behavioural specification frozen',
    criteriaRevision: spec.criteriaRevision,
    evidenceRevision: `spec:${spec.revision}:criteria:${spec.criteriaRevision}`,
  })
  const record = behaviourSpecFreezeRecordSchema.parse({
    schemaVersion: 1,
    itemId: spec.itemId,
    specRevision: spec.revision,
    criteriaRevision: spec.criteriaRevision,
    specDigest: digest,
    sourceEvidenceDigest: sourceEvidenceDigestOf(spec.sourceEvidence),
    referenceProvenance: referenceProvenanceOf(spec.referenceFixtures),
    frozenAt: at,
    frozenBy,
    ...(validation ? { validationOnly: true } : {}),
  })
  writeJsonAtomic(
    freezesFilePath(input.registryDir, spec.itemId),
    asJson({
      schemaVersion: 1,
      freezes: [...freezes.freezes, record],
    }),
  )
  const eventLog = input.eventLog ?? new EventLog(join(input.registryDir, 'events.jsonl'))
  try {
    eventLog.append({
      kind: 'acceptance.specFrozen',
      subjectId: spec.itemId,
      ...eventIdentityFields(authorization, {
        actor: authorization.identityId,
        decision: 'behavioural specification frozen',
        criteriaRevision: spec.criteriaRevision,
      }),
      evidenceRevision: `spec:${spec.revision}:criteria:${spec.criteriaRevision}`,
      time: at,
      after: asJson(record),
    })
  } catch {
    // The stored freeze record is the record.
  }
  return record
}

export interface LoadedFrozenSpec {
  freeze: BehaviourSpecFreezeRecord
  spec: BehaviourSpec
}

/** Load the latest frozen specification, optionally for one criteria revision. */
export function loadFrozenSpec(
  registryDir: string,
  itemId: string,
  criteriaRevision?: number,
): LoadedFrozenSpec | null {
  const freezes = loadFreezes(registryDir, itemId)
  const matches = freezes.freezes.filter(
    (record) => criteriaRevision === undefined || record.criteriaRevision === criteriaRevision,
  )
  const freeze = matches.at(-1)
  if (freeze === undefined) return null
  const spec = loadBehaviourSpec(registryDir, itemId, freeze.specRevision)
  if (spec === null) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecTampered,
      message: `Frozen specification v${freeze.specRevision} for ${itemId} is missing`,
      why: `registry/acceptance/specs/${itemId}/v${freeze.specRevision}.json does not exist`,
      fix: 'Restore the frozen specification file or author a new revision and freeze it',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  const digest = specDigestOf(spec)
  if (digest !== freeze.specDigest) {
    throw new AtlasError({
      code: ATLAS_CODES.verificationSpecTampered,
      message: `Frozen specification v${freeze.specRevision} for ${itemId} changed after freezing`,
      why: `frozen digest ${freeze.specDigest} differs from current ${digest}`,
      fix: 'Restore the frozen specification revision or author and freeze a new revision',
      preserved: 'nothing was changed: no acceptance evidence was recorded',
    })
  }
  return { freeze, spec }
}

/** Check one normalized file path stays under a root (helper for suite storage). */
export function assertContainedPath(root: string, candidate: string, label: string): void {
  const rootAbs = resolve(root)
  const resolved = resolve(candidate)
  const rel = relative(rootAbs, resolved)
  if (rel.startsWith('..') || rel === '..' || rel.startsWith(sep) || rel === '') {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceSuiteInvalid,
      message: `${label} leaves its allowed folder`,
      why: `${candidate} resolves outside ${rootAbs}`,
      fix: 'Use repository-relative, non-escaping paths',
      preserved: 'nothing was changed',
    })
  }
  if (!isPathInsideOrEqual(resolved, rootAbs) && !samePath(resolved, rootAbs)) {
    throw new AtlasError({
      code: ATLAS_CODES.acceptanceSuiteInvalid,
      message: `${label} leaves its allowed folder`,
      why: `${candidate} resolves outside ${rootAbs}`,
      fix: 'Use repository-relative, non-escaping paths',
      preserved: 'nothing was changed',
    })
  }
}
