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
 * Scope plan revision integrity (ticket #213 verifier finding 3): every
 * stored revision carries its canonical content digest and material
 * fingerprint. Loading a store recomputes both from the stored content and
 * verifies approval and creation records against their revision's digest,
 * so direct store edits cannot bypass owner approval or inject tampered
 * order, exclusions, units or target baseline. Historical valid records
 * verify with the same canonical rules they were written with.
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

export function scopePlanContentDigest(content: ScopePlanContent): string {
  return createHash('sha256')
    .update(canonicalJson(asJson(content)), 'utf8')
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
    fix: 'The stored scope plan was edited outside its revision workflow: restore the valid tracked store revision or remove the corrupted plan entry; creation and approval refuse tampered records',
    preserved: 'nothing was changed: the tampered scope plan store was refused before any write',
  })
}

export function verifyScopePlanRevision(revision: ScopePlanRevision): void {
  const content = scopePlanContentOf(revision)
  const expectedDigest = scopePlanContentDigest(content)
  if (revision.contentDigest !== expectedDigest) {
    throw tampered(
      `${revision.planId} revision ${revision.revision} content digest does not match its stored content (stored ${revision.contentDigest}, recomputed ${expectedDigest})`,
    )
  }
  const expectedFingerprint = scopePlanMaterialFingerprint(content)
  if (revision.materialFingerprint !== expectedFingerprint) {
    throw tampered(
      `${revision.planId} revision ${revision.revision} material fingerprint does not match its stored content (stored ${revision.materialFingerprint}, recomputed ${expectedFingerprint})`,
    )
  }
}

function revisionKey(planId: string, revision: number): string {
  return `${planId}@${revision}`
}

function verifyApproval(
  approval: ScopePlanApproval,
  revisions: ReadonlyMap<string, ScopePlanRevision>,
): void {
  const revision = revisions.get(revisionKey(approval.planId, approval.revision))
  if (revision === undefined) {
    throw tampered(
      `approval for ${approval.planId} revision ${approval.revision} names no stored revision`,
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
}

function verifyCreation(
  creation: ScopePlanCreation,
  revisions: ReadonlyMap<string, ScopePlanRevision>,
): void {
  const revision = revisions.get(revisionKey(creation.planId, creation.revision))
  if (revision === undefined) {
    throw tampered(
      `creation for ${creation.planId} revision ${creation.revision} names no stored revision`,
    )
  }
  if (creation.materialFingerprint !== revision.materialFingerprint) {
    throw tampered(
      `creation for ${creation.planId} revision ${creation.revision} is linked to material fingerprint ${creation.materialFingerprint}, not the stored revision's ${revision.materialFingerprint}`,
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

/** Verify every stored revision, approval and creation record on load. */
export function verifyScopePlanStore(store: ScopePlanStore): void {
  const revisions = new Map<string, ScopePlanRevision>()
  for (const revision of store.revisions) {
    verifyScopePlanRevision(revision)
    revisions.set(revisionKey(revision.planId, revision.revision), revision)
  }
  for (const approval of store.approvals) verifyApproval(approval, revisions)
  for (const creation of store.creations) verifyCreation(creation, revisions)
}
