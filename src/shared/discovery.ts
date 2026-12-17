import { z } from 'zod'
import { nodeIdSchema } from './ids.ts'
import { isGenuineInapplicabilityRationale } from './vocab.ts'

/**
 * Hybrid capability discovery contracts (ticket #212, decision D36).
 *
 * Discovery is separate from the graph contracts: a discovery record is a
 * reproducible proposal of business capabilities assembled from deterministic
 * structural candidates plus optional AI-assisted grouping. It never mutates
 * the graph, items or pinned source. Stable ids derive from structural
 * anchors and file paths, never from AI-chosen names, and every capability
 * and proposed unit carries provenance, confidence, uncertainty, unresolved
 * dependencies and contradictory evidence.
 */

export const DISCOVERY_FILE = 'discovery.json'

export const DISCOVERY_METHODS = ['structural', 'hybrid'] as const
export const discoveryMethodSchema = z.enum(DISCOVERY_METHODS)
export type DiscoveryMethod = z.infer<typeof discoveryMethodSchema>

export const DISCOVERY_TIER_OUTCOMES = [
  'discovered',
  'genuinely-not-applicable',
  'extraction-unavailable',
] as const
export const discoveryTierOutcomeSchema = z.enum(DISCOVERY_TIER_OUTCOMES)
export type DiscoveryTierOutcome = z.infer<typeof discoveryTierOutcomeSchema>

export const DISCOVERY_TIER_LABELS = {
  discovered: 'Discovered',
  'genuinely-not-applicable': 'Genuinely not applicable',
  'extraction-unavailable': 'Extraction unavailable',
} as const satisfies Record<DiscoveryTierOutcome, string>

export const DISCOVERY_EVIDENCE_KINDS = [
  'route',
  'screen',
  'component',
  'command',
  'entry',
  'navigation',
  'use-case',
  'service',
  'handler',
  'data',
  'module',
  'import',
] as const
export const discoveryEvidenceKindSchema = z.enum(DISCOVERY_EVIDENCE_KINDS)
export type DiscoveryEvidenceKind = z.infer<typeof discoveryEvidenceKindSchema>

/** One source pointer backing a discovery fact. */
export const discoveryEvidenceSchema = z.object({
  kind: discoveryEvidenceKindSchema,
  file: z.string().min(1),
  line: z.number().int().positive().optional(),
  symbol: z.string().min(1).optional(),
  nodeId: nodeIdSchema.optional(),
  pointer: z.string().min(1),
})
export type DiscoveryEvidence = z.infer<typeof discoveryEvidenceSchema>

export const discoveryUnitRoles = [
  'route',
  'screen',
  'command',
  'entry',
  'component',
  'service',
  'handler',
  'data',
  'module',
] as const
export const discoveryUnitRoleSchema = z.enum(discoveryUnitRoles)
export type DiscoveryUnitRole = z.infer<typeof discoveryUnitRoleSchema>

export const unresolvedDependencySchema = z.object({
  ref: z.string().min(1),
  kind: z.enum(['file', 'symbol', 'module', 'package', 'unknown']),
  reason: z.string().min(1),
  evidence: z.array(z.string().min(1)),
})
export type UnresolvedDependency = z.infer<typeof unresolvedDependencySchema>

export const contradictionClaimSchema = z.object({
  source: z.enum(['structural', 'ai-grouping']),
  statement: z.string().min(1),
  evidence: z.array(z.string().min(1)),
})
export type ContradictionClaim = z.infer<typeof contradictionClaimSchema>

/**
 * Contradictory evidence is always recorded unresolved: discovery surfaces
 * the conflict and never silently picks a winner.
 */
export const contradictionSchema = z.object({
  id: z.string().min(1),
  summary: z.string().min(1),
  claims: z.array(contradictionClaimSchema).min(1),
  unresolved: z.literal(true),
})
export type Contradiction = z.infer<typeof contradictionSchema>

const methodsSchema = z.array(z.enum(['structural', 'ai-grouping'])).min(1)

export const discoveryUnitProvenanceSchema = z.object({
  methods: methodsSchema,
  evidence: z.array(discoveryEvidenceSchema).min(1),
})
export type DiscoveryUnitProvenance = z.infer<typeof discoveryUnitProvenanceSchema>

/** One proposed migration unit: a source file with its symbols and dependencies. */
export const discoveryUnitSchema = z.object({
  id: z.string().min(1),
  tier: z.enum(['tier0', 'tier1']),
  role: discoveryUnitRoleSchema,
  title: z.string().min(1),
  file: z.string().min(1),
  line: z.number().int().positive().optional(),
  symbols: z.array(z.string().min(1)),
  nodeId: nodeIdSchema.optional(),
  structuralAnchor: z.string().min(1),
  provenance: discoveryUnitProvenanceSchema,
  confidence: z.number().min(0).max(1),
  uncertainty: z.array(z.string().min(1)),
  dependsOn: z.array(z.string().min(1)),
  unresolvedDependencies: z.array(unresolvedDependencySchema),
  contradictions: z.array(contradictionSchema),
})
export type DiscoveryUnit = z.infer<typeof discoveryUnitSchema>

export const discoveryExclusionSchema = z.object({
  ref: z.string().min(1),
  reason: z.string().min(1),
})
export type DiscoveryExclusion = z.infer<typeof discoveryExclusionSchema>

export const discoveryCapabilityProvenanceSchema = z.object({
  methods: methodsSchema,
  structuralKeys: z.array(z.string().min(1)).min(1),
  evidence: z.array(discoveryEvidenceSchema).min(1),
})
export type DiscoveryCapabilityProvenance = z.infer<typeof discoveryCapabilityProvenanceSchema>

/** One business capability candidate with its proposed required units. */
export const discoveryCapabilitySchema = z
  .object({
    id: z.string().regex(/^cap:[A-Za-z0-9._-]+:[A-Za-z0-9._+-]+$/),
    sourceRepo: z.string().min(1),
    name: z.string().min(1),
    description: z.string().min(1),
    structuralKeys: z.array(z.string().min(1)).min(1),
    entryPoints: z.array(z.string().min(1)),
    provenance: discoveryCapabilityProvenanceSchema,
    confidence: z.number().min(0).max(1),
    uncertainty: z.array(z.string().min(1)),
    unresolvedDependencies: z.array(unresolvedDependencySchema),
    contradictions: z.array(contradictionSchema),
    units: z.array(discoveryUnitSchema).min(1),
    exclusions: z.array(discoveryExclusionSchema),
  })
  .superRefine((capability, ctx) => {
    const seen = new Set<string>()
    capability.units.forEach((unit, index) => {
      if (seen.has(unit.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate unit ${unit.id} in capability ${capability.id}`,
          path: ['units', index, 'id'],
        })
      }
      seen.add(unit.id)
    })
  })
export type DiscoveryCapability = z.infer<typeof discoveryCapabilitySchema>

/** One tier's honest discovery outcome: never a fabricated tier. */
export const discoveryTierStatusSchema = z
  .object({
    tier: z.enum(['tier0', 'tier1']),
    outcome: discoveryTierOutcomeSchema,
    rationale: z.string().min(1).optional(),
    evidence: z.array(z.string().min(1)),
  })
  .superRefine((entry, ctx) => {
    if (entry.outcome === 'discovered') return
    if (entry.rationale === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: `A ${entry.tier} ${entry.outcome} outcome needs a rationale`,
        path: ['rationale'],
      })
      return
    }
    if (
      entry.outcome === 'genuinely-not-applicable' &&
      !isGenuineInapplicabilityRationale(entry.rationale)
    ) {
      ctx.addIssue({
        code: 'custom',
        message:
          'A genuinely-not-applicable tier outcome needs a structural rationale that is not an extraction failure',
        path: ['rationale'],
      })
    }
  })
export type DiscoveryTierStatus = z.infer<typeof discoveryTierStatusSchema>

/** One reproducible capability discovery record. */
export const discoveryRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    runId: z.string().min(1),
    method: discoveryMethodSchema,
    sourceRepo: z.string().min(1),
    sourceCommit: z.string().min(1),
    inputDigest: z.string().regex(/^[0-9a-f]{64}$/, 'A digest is 64 lowercase hex characters'),
    generatedAt: z.iso.datetime({ offset: true }),
    builderVersion: z.literal(1),
    tierOutcomes: z.array(discoveryTierStatusSchema).length(2),
    capabilities: z.array(discoveryCapabilitySchema),
    supportUnits: z.array(discoveryUnitSchema),
    unassignedFiles: z.array(discoveryExclusionSchema),
    /** Record-level unresolved contradictions (for example dangling AI groups). */
    contradictions: z.array(contradictionSchema).optional(),
    /** Source files the structural extractor could not parse (extraction gaps). */
    extractionGaps: z.array(discoveryExclusionSchema).optional(),
  })
  .superRefine((record, ctx) => {
    const tiers = new Set(record.tierOutcomes.map((entry) => entry.tier))
    if (!tiers.has('tier0') || !tiers.has('tier1')) {
      ctx.addIssue({
        code: 'custom',
        message: 'Discovery tier outcomes must name tier0 and tier1 exactly once each',
        path: ['tierOutcomes'],
      })
    }
    const capabilityIds = new Set<string>()
    record.capabilities.forEach((capability, index) => {
      if (capabilityIds.has(capability.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate capability id ${capability.id}`,
          path: ['capabilities', index, 'id'],
        })
      }
      capabilityIds.add(capability.id)
    })
    const tier0 = record.tierOutcomes.find((entry) => entry.tier === 'tier0')
    if (tier0 !== undefined && tier0.outcome !== 'discovered' && record.capabilities.length > 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'A non-discovered tier0 outcome claims no capabilities',
        path: ['capabilities'],
      })
    }
    if (tier0?.outcome === 'discovered' && record.capabilities.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'A discovered tier0 outcome needs at least one capability candidate',
        path: ['capabilities'],
      })
    }
  })
export type DiscoveryRecord = z.infer<typeof discoveryRecordSchema>

/** The tracked discovery store: every record kept for historical reads. */
export const discoveryStoreSchema = z
  .object({
    schemaVersion: z.literal(1),
    records: z.array(discoveryRecordSchema),
  })
  .superRefine((store, ctx) => {
    const runIds = new Set<string>()
    store.records.forEach((record, index) => {
      if (runIds.has(record.runId)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate discovery run id ${record.runId}`,
          path: ['records', index, 'runId'],
        })
      }
      runIds.add(record.runId)
    })
  })
export type DiscoveryStore = z.infer<typeof discoveryStoreSchema>

/** The AI grouping answer schema: anchors must be copied from structural candidates. */
export const discoveryGroupingCapabilitySchema = z.strictObject({
  name: z.string().min(1),
  description: z.string().min(1),
  anchors: z.array(z.string().min(1)).min(1),
  entryPoints: z.array(z.string().min(1)).optional(),
  confidence: z.number().min(0).max(1).optional(),
  uncertainty: z.array(z.string().min(1)).optional(),
  rationale: z.string().optional(),
})
export type DiscoveryGroupingCapability = z.infer<typeof discoveryGroupingCapabilitySchema>

export const discoveryGroupingAnswerSchema = z.strictObject({
  capabilities: z.array(discoveryGroupingCapabilitySchema).min(1),
  contradictions: z
    .array(
      z.strictObject({
        summary: z.string().min(1),
        anchors: z.array(z.string().min(1)).optional(),
        evidence: z.array(z.string().min(1)).optional(),
      }),
    )
    .optional(),
})
export type DiscoveryGroupingAnswer = z.infer<typeof discoveryGroupingAnswerSchema>

/** One proposed dependency unit in a capability selection. */
export const capabilitySelectionSchema = z.object({
  capabilityId: z.string().min(1),
  capabilityName: z.string().min(1),
  description: z.string().min(1),
  runId: z.string().min(1),
  method: discoveryMethodSchema,
  sourceRepo: z.string().min(1),
  sourceCommit: z.string().min(1),
  inputDigest: z.string().regex(/^[0-9a-f]{64}$/),
  recordGeneratedAt: z.iso.datetime({ offset: true }),
  sourceEvidence: z.array(discoveryEvidenceSchema).min(1),
  extractionGaps: z.array(discoveryExclusionSchema),
  units: z.array(discoveryUnitSchema).min(1),
  requiredFiles: z.array(z.string().min(1)),
  dependencyUnits: z.array(discoveryUnitSchema),
  directDependencies: z.array(z.string().min(1)),
  transitiveDependencies: z.array(z.string().min(1)),
  sharedDependencies: z.array(z.string().min(1)),
  exclusions: z.array(discoveryExclusionSchema),
  executionOrder: z.array(z.string().min(1)),
  provenance: discoveryCapabilityProvenanceSchema,
  confidence: z.number().min(0).max(1),
  uncertainty: z.array(z.string().min(1)),
  unresolvedDependencies: z.array(unresolvedDependencySchema),
  contradictions: z.array(contradictionSchema),
  blockers: z.array(z.string().min(1)),
  conformanceBlockers: z.array(z.string().min(1)),
  blocksCompleteScope: z.boolean(),
  blocksCompleteConformance: z.boolean(),
})
export type CapabilitySelection = z.infer<typeof capabilitySelectionSchema>

/** Lowercase slug used in stable capability and anchor ids. */
export function discoverySlug(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug === '' ? 'unnamed' : slug
}

/** A stable capability id from the repository and sorted structural anchors. */
export function discoveryCapabilityId(sourceRepo: string, anchors: readonly string[]): string {
  const keys = [...new Set(anchors.map(discoverySlug))].sort()
  return `cap:${sourceRepo}:${keys.join('+')}`
}

/** A stable unit id from the repository and repo-relative path. */
export function discoveryUnitId(sourceRepo: string, file: string): string {
  return `unit:${sourceRepo}:file:${file.replace(/\\/g, '/')}`
}

/** Whether a tier outcome blocks complete conformance under D35. */
export function discoveryTierBlocksConformance(outcome: DiscoveryTierOutcome): boolean {
  return outcome === 'extraction-unavailable'
}

/** The blockers a discovery record exposes for complete conformance. */
export function discoveryConformanceBlockers(record: DiscoveryRecord): string[] {
  const blockers: string[] = []
  let hasUnavailableTier = false
  for (const entry of record.tierOutcomes) {
    if (discoveryTierBlocksConformance(entry.outcome)) {
      hasUnavailableTier = true
      const label = entry.tier === 'tier0' ? 'Tier 0 capability' : 'Tier 1 component'
      blockers.push(
        `${label} (${entry.tier}) is extraction-unavailable${entry.rationale === undefined ? '' : `: ${entry.rationale}`}; unresolved extraction gaps block complete capability conformance and Done`,
      )
    }
  }
  const gaps = record.extractionGaps ?? []
  const hasDiscoveredTier = record.tierOutcomes.some((entry) => entry.outcome === 'discovered')
  if (gaps.length > 0 && (hasDiscoveredTier || !hasUnavailableTier)) {
    const named = gaps.slice(0, 5).map((gap) => gap.ref)
    const more = gaps.length > named.length ? ` and ${gaps.length - named.length} more` : ''
    blockers.push(
      `extraction gap: ${gaps.length} source file${gaps.length === 1 ? '' : 's'} could not be parsed (${named.join(', ')}${more}); unresolved extraction gaps block complete capability conformance and Done`,
    )
  }
  return blockers
}
