import { z } from 'zod'
import { gateRecordSchema } from './contracts.ts'
import {
  discoveryEvidenceSchema,
  discoveryUnitRoleSchema,
  unresolvedDependencySchema,
} from './discovery.ts'

/**
 * Preview-first capability scope planning (ticket #213, decision D37).
 *
 * A scope plan is derived from a selected capability (D36 selection) or an
 * explicit requested scope, and is stored as immutable revisions with
 * append-only owner approvals and creations. Historical revisions remain
 * readable and are never rewritten; a material change after approval
 * invalidates that approval until the owner approves the changed revision.
 */

export const SCOPE_PLANS_FILE = 'scope-plans.json'

export const scopePlanIdSchema = z
  .string()
  .regex(
    /^plan:[A-Za-z0-9][A-Za-z0-9._-]*:[A-Za-z0-9._+-]+$/,
    'Scope plan ids look like plan:<source repo>:<scope>',
  )
export type ScopePlanId = z.infer<typeof scopePlanIdSchema>

export const scopePlanRequestSchema = z.strictObject({
  capabilityId: z.string().min(1).nullable(),
  unitIds: z.array(z.string().min(1)),
  files: z.array(z.string().min(1)),
  includeUnitIds: z.array(z.string().min(1)),
  exclusions: z.array(
    z.strictObject({
      unitId: z.string().min(1),
      reason: z.string().min(1),
    }),
  ),
  order: z.array(z.string().min(1)).nullable(),
  estimatePoints: z.number().int().nonnegative().nullable(),
  estimateNote: z.string().min(1).nullable(),
  title: z.string().min(1).nullable(),
  notes: z.string().min(1).nullable(),
})
export type ScopePlanRequest = z.infer<typeof scopePlanRequestSchema>

export const scopePlanUnitSchema = z.object({
  id: z.string().min(1),
  file: z.string().min(1),
  title: z.string().min(1),
  role: discoveryUnitRoleSchema,
  tier: z.enum(['tier0', 'tier1']),
  symbols: z.array(z.string().min(1)),
  structuralAnchor: z.string().min(1),
  nodeId: z.string().min(1).optional(),
  dependsOn: z.array(z.string().min(1)),
  origin: z.enum(['selected', 'dependency', 'explicit-include']),
  confidence: z.number().min(0).max(1),
  evidence: z.array(z.string().min(1)),
  uncertainty: z.array(z.string().min(1)),
  /** An existing non-skipped port item that already covers this unit exactly. */
  existingItemId: z.string().min(1).optional(),
})
export type ScopePlanUnit = z.infer<typeof scopePlanUnitSchema>

export const scopePlanExclusionSchema = z.strictObject({
  ref: z.string().min(1),
  reason: z.string().min(1),
  source: z.enum(['discovery', 'owner']),
})
export type ScopePlanExclusion = z.infer<typeof scopePlanExclusionSchema>

export const scopePlanConflictSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.enum([
    'unresolved-dependency',
    'contradiction',
    'discovery-blocker',
    'conflicting-unit',
    'excluded-dependency',
    'existing-item',
  ]),
  summary: z.string().min(1),
  refs: z.array(z.string().min(1)),
})
export type ScopePlanConflict = z.infer<typeof scopePlanConflictSchema>

export const existingTargetFunctionalitySchema = z.strictObject({
  unitId: z.string().min(1),
  file: z.string().min(1),
  kind: z.enum(['port-item', 'target-file']),
  ref: z.string().min(1),
  summary: z.string().min(1),
})
export type ExistingTargetFunctionality = z.infer<typeof existingTargetFunctionalitySchema>

export const scopePlanEffortSchema = z.strictObject({
  basis: z.literal('measured-structural-counts'),
  units: z.number().int().nonnegative(),
  includedUnits: z.number().int().nonnegative(),
  dependencyUnits: z.number().int().nonnegative(),
  files: z.number().int().nonnegative(),
  dependencyEdges: z.number().int().nonnegative(),
  executionWaves: z.number().int().nonnegative(),
  sharedDependencies: z.number().int().nonnegative(),
  transitiveDependencies: z.number().int().nonnegative(),
  existingTargetUnits: z.number().int().nonnegative(),
  /** Owner-adjusted estimate points, null until the owner supplies a value and note. */
  points: z.number().int().nonnegative().nullable(),
  pointsNote: z.string().min(1).nullable(),
  disclaimer: z.string().min(1),
})
export type ScopePlanEffort = z.infer<typeof scopePlanEffortSchema>

export const scopePlanDerivedFromSchema = z.strictObject({
  kind: z.enum(['capability', 'explicit']),
  capabilityId: z.string().min(1).nullable(),
  capabilityName: z.string().min(1).nullable(),
  requestedUnitIds: z.array(z.string().min(1)),
  requestedFiles: z.array(z.string().min(1)),
  discoveryRunId: z.string().min(1).nullable(),
  discoveryInputDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  sourceRepo: z.string().min(1),
  sourceCommit: z.string().min(1).nullable(),
  targetRepo: z.string().min(1).nullable(),
  targetBaseline: z.string().min(1).nullable(),
  evidenceRevision: z.string().min(1),
  criteriaRevisions: z.array(
    z.strictObject({
      itemId: z.string().min(1),
      revision: z.number().int().positive(),
    }),
  ),
  sourceEvidence: z.array(discoveryEvidenceSchema),
})
export type ScopePlanDerivedFrom = z.infer<typeof scopePlanDerivedFromSchema>

export const scopePlanAmendmentSchema = z.strictObject({
  classification: z.enum(['initial', 'material', 'non-material']),
  requestedClassification: z.enum(['non-material']).nullable(),
  summary: z.string().min(1),
  baseRevision: z.number().int().positive().nullable(),
})
export type ScopePlanAmendment = z.infer<typeof scopePlanAmendmentSchema>

export const scopePlanProvenanceSchema = z.strictObject({
  author: gateRecordSchema,
  evidenceRevision: z.string().min(1),
  discoveryRunId: z.string().min(1).nullable(),
  discoveryInputDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  capabilityId: z.string().min(1).nullable(),
  sourceRepo: z.string().min(1),
  sourceCommit: z.string().min(1).nullable(),
  targetRepo: z.string().min(1).nullable(),
  targetBaseline: z.string().min(1).nullable(),
  sourceEvidence: z.array(z.string().min(1)),
  criteriaRevisions: z.array(
    z.strictObject({
      itemId: z.string().min(1),
      revision: z.number().int().positive(),
    }),
  ),
})
export type ScopePlanProvenance = z.infer<typeof scopePlanProvenanceSchema>

export const scopePlanContentSchema = z.object({
  planId: scopePlanIdSchema,
  derivedFrom: scopePlanDerivedFromSchema,
  units: z.array(scopePlanUnitSchema),
  includedUnitIds: z.array(z.string().min(1)),
  dependencyUnitIds: z.array(z.string().min(1)),
  directDependencies: z.array(z.string().min(1)),
  transitiveDependencies: z.array(z.string().min(1)),
  sharedDependencyUnitIds: z.array(z.string().min(1)),
  executionOrder: z.array(z.string().min(1)),
  exclusions: z.array(scopePlanExclusionSchema),
  existingTargetFunctionality: z.array(existingTargetFunctionalitySchema),
  conflicts: z.array(scopePlanConflictSchema),
  unresolvedDependencies: z.array(unresolvedDependencySchema),
  blockers: z.array(z.string().min(1)),
  effort: scopePlanEffortSchema,
  metadata: z.strictObject({
    title: z.string().min(1),
    notes: z.string().min(1).nullable(),
  }),
})
export type ScopePlanContent = z.infer<typeof scopePlanContentSchema>

export const scopePlanRevisionSchema = scopePlanContentSchema.extend({
  revision: z.number().int().positive(),
  createdAt: z.iso.datetime({ offset: true }),
  request: scopePlanRequestSchema,
  amendment: scopePlanAmendmentSchema,
  provenance: scopePlanProvenanceSchema,
  materialFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  contentDigest: z.string().regex(/^[0-9a-f]{64}$/),
})
export type ScopePlanRevision = z.infer<typeof scopePlanRevisionSchema>

export const scopePlanPreviewSchema = scopePlanContentSchema.extend({
  revision: z.number().int().positive(),
  preview: z.literal(true),
  materialFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  contentDigest: z.string().regex(/^[0-9a-f]{64}$/),
})
export type ScopePlanPreview = z.infer<typeof scopePlanPreviewSchema>

export const scopePlanApprovalSchema = z.strictObject({
  planId: scopePlanIdSchema,
  revision: z.number().int().positive(),
  materialFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  decision: z.literal('approved'),
  identityId: z.string().min(1),
  identityKind: z.enum(['owner', 'delegated-operator', 'agent', 'validation']),
  delegatedAuthority: z.string().min(1).nullable(),
  validationOnly: z.boolean().optional(),
  at: z.iso.datetime({ offset: true }),
  gateRecord: gateRecordSchema,
})
export type ScopePlanApproval = z.infer<typeof scopePlanApprovalSchema>

export const scopePlanCreationItemSchema = z.strictObject({
  unitId: z.string().min(1),
  itemId: z.string().min(1),
  file: z.string().min(1),
  existing: z.boolean(),
})
export type ScopePlanCreationItem = z.infer<typeof scopePlanCreationItemSchema>

export const scopePlanCreationSchema = z.strictObject({
  planId: scopePlanIdSchema,
  revision: z.number().int().positive(),
  approvedRevision: z.number().int().positive(),
  materialFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: z.iso.datetime({ offset: true }),
  createdBy: gateRecordSchema,
  createdItemIds: z.array(z.string().min(1)),
  reusedItemIds: z.array(z.string().min(1)),
  items: z.array(scopePlanCreationItemSchema),
  itemIdsByUnit: z.record(z.string(), z.string().min(1)),
  executionOrder: z.array(z.string().min(1)),
  exclusions: z.array(scopePlanExclusionSchema),
  dependsOn: z.record(z.string(), z.array(z.string().min(1))),
})
export type ScopePlanCreation = z.infer<typeof scopePlanCreationSchema>

export const scopePlanStoreSchema = z
  .object({
    schemaVersion: z.literal(1),
    revisions: z.array(scopePlanRevisionSchema),
    approvals: z.array(scopePlanApprovalSchema),
    creations: z.array(scopePlanCreationSchema),
  })
  .superRefine((store, ctx) => {
    const revisions = new Set<string>()
    store.revisions.forEach((revision, index) => {
      const key = `${revision.planId}@${revision.revision}`
      if (revisions.has(key)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate scope plan revision ${key}`,
          path: ['revisions', index],
        })
      }
      revisions.add(key)
    })
    const approvals = new Set<string>()
    store.approvals.forEach((approval, index) => {
      const key = `${approval.planId}@${approval.revision}`
      if (approvals.has(key)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate scope plan approval for ${key}`,
          path: ['approvals', index],
        })
      }
      approvals.add(key)
    })
    const creations = new Set<string>()
    store.creations.forEach((creation, index) => {
      const key = `${creation.planId}@${creation.revision}`
      if (creations.has(key)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate scope plan creation for ${key}`,
          path: ['creations', index],
        })
      }
      creations.add(key)
    })
  })
export type ScopePlanStore = z.infer<typeof scopePlanStoreSchema>
