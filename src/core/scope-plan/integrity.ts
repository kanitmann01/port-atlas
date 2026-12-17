import { createHash } from 'node:crypto'
import { asJson, canonicalJson } from '../../shared/json.ts'
import {
  type ScopePlanApproval,
  type ScopePlanContent,
  type ScopePlanCreation,
  type ScopePlanRevision,
  type ScopePlanStore,
  scopePlanContentSchema,
} from '../../shared/scope-plan.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'

/**
 * Scope plan revision integrity (ticket #213 verifier findings 2, 3 and
 * follow-up): every stored revision carries a canonical digest binding its
 * full content, revision number, metadata, request, amendment and
 * provenance, plus a separate material fingerprint. Verification is per
 * plan: a tampered plan is refused/quarantined without poisoning unrelated
 * valid plans in the same store. Approvals and creations bind to the exact
 * revision identity and content digest, and validation-only markers can
 * never count as production owner approval.
 */

export function scopePlanContentOf(revision: ScopePlanRevision): ScopePlanContent {
  return scopePlanContentSchema.parse({
    planId: revision.planId,
    derivedFrom: revision.derivedFrom,
    units: revision.units,
    includedUnitIds: revision.includedUnitIds,
    dependencyUnitIds: revision.dependencyUnitIds,
    directDependencies: revision.directDependencies,
    transitiveDependencies: revision.transitiveDependencies,
    sharedDependencyUnitIds: revision.sharedDependencyUnitIds,
    executionOrder: revision.executionOrder,
    exclusions: revision.exclusions,
    existingTargetFunctionality: revision.existingTargetFunctionality,
    conflicts: revision.conflicts,
    unresolvedDependencies: revision.unresolvedDependencies,
    blockers: revision.blockers,
    effort: revision.effort,
    metadata: revision.metadata,
  })
}

export function scopePlanMaterialSnapshot(content: ScopePlanContent): unknown {
  return {
    planId: content.planId,
    includedUnitIds: content.includedUnitIds,
    dependencyUnitIds: content.dependencyUnitIds,
    units: content.units.map((unit) => ({
      id: unit.id,
      file: unit.file,
      dependsOn: unit.dependsOn,
      origin: unit.origin,
      existingItemId: unit.existingItemId ?? null,
    })),
    exclusions: content.exclusions,
    executionOrder: content.executionOrder,
    conflicts: content.conflicts,
    existingTargetFunctionality: content.existingTargetFunctionality,
    sourceCommit: content.derivedFrom.sourceCommit,
    targetBaseline: content.derivedFrom.targetBaseline,
    targetRepo: content.derivedFrom.targetRepo,
  }
}

export function scopePlanMaterialFingerprint(content: ScopePlanContent): string {
  return createHash('sha256')
    .update(canonicalJson(asJson(scopePlanMaterialSnapshot(content))), 'utf8')
    .digest('hex')
}

/** Canonical digest of the plan content fields alone (preview use). */
export function scopePlanContentDigest(content: ScopePlanContent): string {
  return createHash('sha256')
    .update(canonicalJson(asJson(content)), 'utf8')
    .digest('hex')
}

export type ScopePlanRevisionDigestInput = ScopePlanContent &
  Pick<ScopePlanRevision, 'revision' | 'createdAt' | 'request' | 'amendment' | 'provenance'>

/**
 * Canonical digest of one stored revision: all content fields plus its
 * revision identity, timestamp, request, amendment classification and
 * provenance, so two same-material revisions carry different digests and
 * editing provenance or request is detected.
 */
export function scopePlanRevisionDigest(input: ScopePlanRevisionDigestInput): string {
  return createHash('sha256')
    .update(
      canonicalJson(
        asJson({
          planId: input.planId,
          derivedFrom: input.derivedFrom,
          units: input.units,
          includedUnitIds: input.includedUnitIds,
          dependencyUnitIds: input.dependencyUnitIds,
          directDependencies: input.directDependencies,
          transitiveDependencies: input.transitiveDependencies,
          sharedDependencyUnitIds: input.sharedDependencyUnitIds,
          executionOrder: input.executionOrder,
          exclusions: input.exclusions,
          existingTargetFunctionality: input.existingTargetFunctionality,
          conflicts: input.conflicts,
          unresolvedDependencies: input.unresolvedDependencies,
          blockers: input.blockers,
          effort: input.effort,
          metadata: input.metadata,
          revision: input.revision,
          createdAt: input.createdAt,
          request: input.request,
          amendment: input.amendment,
          provenance: input.provenance,
        }),
      ),
      'utf8',
    )
    .digest('hex')
}

/** Structural material equality over canonical content (not a joined string). */
export function materiallyEqual(a: ScopePlanContent, b: ScopePlanContent): boolean {
  return (
    canonicalJson(asJson(scopePlanMaterialSnapshot(a))) ===
    canonicalJson(asJson(scopePlanMaterialSnapshot(b)))
  )
}

function tampered(detail: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.scopePlanTampered,
    message: 'The stored scope plan failed its integrity check',
    why: detail,
    fix: 'The stored scope plan was edited outside its revision workflow: restore the valid tracked store revision or remove the corrupted plan entry; approval and creation refuse tampered records',
    preserved: 'nothing was changed: the tampered scope plan record was refused before any write',
  })
}

export function verifyScopePlanRevision(revision: ScopePlanRevision): void {
  const content = scopePlanContentOf(revision)
  const expectedDigest = scopePlanRevisionDigest({
    ...content,
    revision: revision.revision,
    createdAt: revision.createdAt,
    request: revision.request,
    amendment: revision.amendment,
    provenance: revision.provenance,
  })
  if (revision.contentDigest !== expectedDigest) {
    throw tampered(
      `${revision.planId} revision ${revision.revision} content digest does not match its stored record (stored ${revision.contentDigest}, recomputed ${expectedDigest})`,
    )
  }
  const expectedFingerprint = scopePlanMaterialFingerprint(content)
  if (revision.materialFingerprint !== expectedFingerprint) {
    throw tampered(
      `${revision.planId} revision ${revision.revision} material fingerprint does not match its stored content (stored ${revision.materialFingerprint}, recomputed ${expectedFingerprint})`,
    )
  }
}

function verifyApproval(
  approval: ScopePlanApproval,
  revisions: ReadonlyMap<number, ScopePlanRevision>,
): void {
  const revision = revisions.get(approval.revision)
  if (revision === undefined) {
    throw tampered(
      `approval for ${approval.planId} revision ${approval.revision} names no stored revision`,
    )
  }
  if (approval.contentDigest !== revision.contentDigest) {
    throw tampered(
      `approval for ${approval.planId} revision ${approval.revision} is linked to content digest ${approval.contentDigest}, not the stored revision's ${revision.contentDigest}`,
    )
  }
  if (approval.materialFingerprint !== revision.materialFingerprint) {
    throw tampered(
      `approval for ${approval.planId} revision ${approval.revision} is linked to material fingerprint ${approval.materialFingerprint}, not the stored revision's ${revision.materialFingerprint}`,
    )
  }
  if (
    approval.gateRecord.identityId !== approval.identityId ||
    approval.gateRecord.identityKind !== approval.identityKind ||
    approval.gateRecord.at !== approval.at ||
    approval.gateRecord.decision !== 'scope plan approved' ||
    (approval.gateRecord.delegatedAuthority ?? null) !== approval.delegatedAuthority
  ) {
    throw tampered(
      `approval for ${approval.planId} revision ${approval.revision} does not agree with its gate attribution record`,
    )
  }
  const approvalValidation = approval.validationOnly === true
  const gateValidation =
    approval.gateRecord.validationOnly === true || approval.gateRecord.identityKind === 'validation'
  if (approvalValidation !== gateValidation) {
    throw tampered(
      `approval for ${approval.planId} revision ${approval.revision} validation-only marker does not agree with its gate record`,
    )
  }
  if (approvalValidation && approval.gateRecord.workspaceClassification !== 'validation') {
    throw tampered(
      `approval for ${approval.planId} revision ${approval.revision} is marked validation-only outside a validation classification`,
    )
  }
}

function verifyCreation(
  creation: ScopePlanCreation,
  revisions: ReadonlyMap<number, ScopePlanRevision>,
  approvals: ReadonlyMap<number, ScopePlanApproval>,
  options: { validationOnly?: boolean | undefined } = {},
): void {
  const revision = revisions.get(creation.revision)
  if (revision === undefined) {
    throw tampered(
      `creation for ${creation.planId} revision ${creation.revision} names no stored revision`,
    )
  }
  if (creation.contentDigest !== revision.contentDigest) {
    throw tampered(
      `creation for ${creation.planId} revision ${creation.revision} is linked to content digest ${creation.contentDigest}, not the stored revision's ${revision.contentDigest}`,
    )
  }
  if (creation.materialFingerprint !== revision.materialFingerprint) {
    throw tampered(
      `creation for ${creation.planId} revision ${creation.revision} is linked to material fingerprint ${creation.materialFingerprint}, not the stored revision's ${revision.materialFingerprint}`,
    )
  }
  if (creation.approvedRevision !== creation.revision) {
    throw tampered(
      `creation for ${creation.planId} revision ${creation.revision} names approvedRevision ${creation.approvedRevision}, but approval must cover the exact created revision`,
    )
  }
  const approval = approvals.get(creation.approvedRevision)
  if (approval === undefined) {
    throw tampered(
      `creation for ${creation.planId} revision ${creation.revision} names no stored approval for approvedRevision ${creation.approvedRevision}`,
    )
  }
  if (
    approval.contentDigest !== creation.contentDigest ||
    approval.materialFingerprint !== creation.materialFingerprint
  ) {
    throw tampered(
      `creation for ${creation.planId} revision ${creation.revision} does not match the approval linked to approvedRevision ${creation.approvedRevision}`,
    )
  }
  if (options.validationOnly === true) {
    if (
      approval.validationOnly !== true ||
      approval.gateRecord.validationOnly !== true ||
      (approval.gateRecord.identityKind !== 'owner' &&
        approval.gateRecord.identityKind !== 'validation') ||
      approval.gateRecord.workspaceClassification !== 'validation'
    ) {
      throw tampered(
        `creation for ${creation.planId} revision ${creation.revision} is linked to an approval that is not validation-only simulation`,
      )
    }
  } else if (
    approval.validationOnly === true ||
    approval.gateRecord.validationOnly === true ||
    approval.gateRecord.identityKind !== 'owner' ||
    approval.gateRecord.workspaceClassification === 'validation'
  ) {
    throw tampered(
      `creation for ${creation.planId} revision ${creation.revision} is linked to a non-production approval`,
    )
  }
  if (
    creation.createdBy.decision !== 'scope plan created' ||
    canonicalJson(asJson(creation.exclusions)) !== canonicalJson(asJson(revision.exclusions)) ||
    canonicalJson(asJson(creation.executionOrder)) !==
      canonicalJson(asJson(revision.executionOrder)) ||
    canonicalJson(asJson(creation.items.map((entry) => entry.unitId))) !==
      canonicalJson(asJson(revision.executionOrder))
  ) {
    throw tampered(
      `creation for ${creation.planId} revision ${creation.revision} does not match its stored revision content`,
    )
  }
}

/**
 * Verify one plan's revisions, approvals and creations. Unrelated plans in
 * the same store are not inspected, so a tampered plan quarantines only
 * itself.
 */
export function verifyScopePlan(
  store: ScopePlanStore & {
    quarantine?:
      | readonly { planId: string; kind: string; index: number; reason: string }[]
      | undefined
  },
  planId: string,
  options: { validationOnly?: boolean | undefined } = {},
): void {
  const quarantined = (store.quarantine ?? []).filter((entry) => entry.planId === planId)
  if (quarantined.length > 0) {
    throw tampered(
      quarantined
        .map(
          (entry) =>
            `${entry.kind} at index ${entry.index} is not a valid stored record (${entry.reason})`,
        )
        .join('; '),
    )
  }
  const revisions = new Map<number, ScopePlanRevision>()
  for (const revision of store.revisions) {
    if (revision.planId !== planId) continue
    if (revisions.has(revision.revision)) {
      throw tampered(`${planId} carries duplicate revision ${revision.revision}`)
    }
    verifyScopePlanRevision(revision)
    revisions.set(revision.revision, revision)
  }
  const approvals = new Map<number, ScopePlanApproval>()
  for (const approval of store.approvals) {
    if (approval.planId !== planId) continue
    if (approvals.has(approval.revision)) {
      throw tampered(`${planId} carries duplicate approval for revision ${approval.revision}`)
    }
    verifyApproval(approval, revisions)
    approvals.set(approval.revision, approval)
  }
  const createdRevisions = new Set<number>()
  for (const creation of store.creations) {
    if (creation.planId !== planId) continue
    if (createdRevisions.has(creation.revision)) {
      throw tampered(`${planId} carries duplicate creation for revision ${creation.revision}`)
    }
    createdRevisions.add(creation.revision)
    verifyCreation(creation, revisions, approvals, options)
  }
}

/** Verify every plan in a store (for explicit whole-store audits). */
export function verifyScopePlanStore(
  store: ScopePlanStore & {
    quarantine?:
      | readonly { planId: string; kind: string; index: number; reason: string }[]
      | undefined
  },
): void {
  const planIds = new Set<string>([
    ...store.revisions.map((revision) => revision.planId),
    ...store.approvals.map((approval) => approval.planId),
    ...store.creations.map((creation) => creation.planId),
    ...(store.quarantine ?? []).map((entry) => entry.planId),
  ])
  for (const planId of [...planIds].sort()) verifyScopePlan(store, planId)
}
