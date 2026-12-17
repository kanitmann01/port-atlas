import { createHash } from 'node:crypto'
import type {
  StructuralCandidate,
  StructuralExtractionResult,
} from '../../extract/discovery/structural.ts'
import type { GateRecord } from '../../shared/contracts.ts'
import {
  type Contradiction,
  type DiscoveryCapability,
  type DiscoveryEvidence,
  type DiscoveryGroupingAnswer,
  type DiscoveryRecord,
  type DiscoveryTierStatus,
  type DiscoveryUnit,
  discoveryCapabilityId,
  discoveryRecordSchema,
  discoverySlug,
} from '../../shared/discovery.ts'
import { canonicalJson, type Json } from '../../shared/json.ts'

export interface CombineDiscoveryInput {
  structural: StructuralExtractionResult
  /** Validated AI grouping answer, absent for deterministic structural-only discovery. */
  grouping?: DiscoveryGroupingAnswer | undefined
  runId: string
  generatedAt: string
  /** True when a validation-classified workspace simulation wrote this record. */
  validationOnly?: boolean | undefined
  /** Gate attribution for the validation simulation that wrote this record. */
  gateRecord?: GateRecord | undefined
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000
}

function clampConfidence(value: number): number {
  return Math.max(0.05, Math.min(0.95, round(value)))
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function uniqueEvidence(values: readonly DiscoveryEvidence[]): DiscoveryEvidence[] {
  const seen = new Map<string, DiscoveryEvidence>()
  for (const evidence of values) {
    const key = `${evidence.pointer}|${evidence.kind}|${evidence.symbol ?? ''}|${evidence.nodeId ?? ''}`
    if (!seen.has(key)) seen.set(key, evidence)
  }
  return [...seen.values()].sort((a, b) => {
    const byFile = a.file.localeCompare(b.file)
    if (byFile !== 0) return byFile
    return (a.line ?? 0) - (b.line ?? 0) || a.kind.localeCompare(b.kind)
  })
}

function uniqueContradictions(values: readonly Contradiction[]): Contradiction[] {
  const seen = new Map<string, Contradiction>()
  for (const contradiction of values) {
    if (!seen.has(contradiction.id)) seen.set(contradiction.id, contradiction)
  }
  return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id))
}

function uniqueUnresolved<T extends { ref: string; kind: string; reason: string }>(
  values: readonly T[],
): T[] {
  const seen = new Map<string, T>()
  for (const dependency of values) {
    const key = `${dependency.ref}|${dependency.kind}|${dependency.reason}`
    if (!seen.has(key)) seen.set(key, dependency)
  }
  return [...seen.values()].sort((a, b) => a.ref.localeCompare(b.ref))
}

function uniqueExclusions(
  values: readonly { ref: string; reason: string }[],
): { ref: string; reason: string }[] {
  const seen = new Map<string, { ref: string; reason: string }>()
  for (const entry of values) if (!seen.has(entry.ref)) seen.set(entry.ref, entry)
  return [...seen.values()].sort((a, b) => a.ref.localeCompare(b.ref))
}

function structuralCapability(
  candidate: StructuralCandidate,
  sourceRepo: string,
): DiscoveryCapability {
  return {
    id: discoveryCapabilityId(sourceRepo, [candidate.anchor]),
    sourceRepo,
    name: candidate.name,
    description: candidate.description,
    structuralKeys: [candidate.anchor],
    entryPoints: [...candidate.entryPoints],
    provenance: {
      methods: ['structural'],
      structuralKeys: [candidate.anchor],
      evidence: candidate.evidence,
    },
    confidence: candidate.confidence,
    uncertainty: uniqueStrings([
      ...candidate.uncertainty,
      'AI grouping was not run; business name and description come from structural extraction only',
    ]),
    unresolvedDependencies: candidate.unresolvedDependencies,
    contradictions: candidate.contradictions,
    units: candidate.units,
    exclusions: candidate.exclusions,
  }
}

function cloneUnitWithContradictions(
  unit: DiscoveryUnit,
  extra: readonly Contradiction[],
  uncertainty: readonly string[] = [],
): DiscoveryUnit {
  if (extra.length === 0 && uncertainty.length === 0) return unit
  return {
    ...unit,
    uncertainty: uniqueStrings([...unit.uncertainty, ...uncertainty]),
    contradictions: uniqueContradictions([...unit.contradictions, ...extra]),
  }
}

/**
 * Merge deterministic structural candidates with an optional validated
 * AI grouping answer into one reproducible discovery record.
 *
 * Structural evidence grounds every unit, entry point and dependency; AI
 * grouping may name, describe and group structural anchors only. Unknown
 * anchors, entry points the structure does not support, overlapping groups,
 * duplicate capability ids and dangling groups are recorded as unresolved
 * contradictions and never silently resolved or discarded: contradictions
 * that cannot attach to a structural capability live on the record. A
 * structural candidate omitted by the AI grouping stays as a deterministic
 * capability with an uncertainty note, and every capability id derives from
 * its sorted structural anchors, so re-running with the same inputs
 * produces the same ids and digest.
 */
export function combineDiscovery(input: CombineDiscoveryInput): DiscoveryRecord {
  const { structural, grouping, runId, generatedAt } = input
  const sourceRepo = structural.sourceRepo
  const structuralByAnchor = new Map(
    structural.candidates.map((candidate) => [candidate.anchor, candidate]),
  )
  const method = grouping === undefined ? 'structural' : 'hybrid'
  const capabilities: DiscoveryCapability[] = []
  const recordContradictions: Contradiction[] = []

  if (grouping === undefined) {
    for (const candidate of structural.candidates) {
      capabilities.push(structuralCapability(candidate, sourceRepo))
    }
  } else {
    interface GroupOwner {
      index: number
      name: string
      label: string
    }
    const anchorOwners = new Map<string, GroupOwner[]>()
    grouping.capabilities.forEach((group, index) => {
      const owner: GroupOwner = {
        index,
        name: group.name,
        label: `group #${index + 1} "${group.name}"`,
      }
      const seenForGroup = new Set<string>()
      for (const rawAnchor of group.anchors) {
        const anchor = discoverySlug(rawAnchor)
        if (seenForGroup.has(anchor)) continue
        seenForGroup.add(anchor)
        const list = anchorOwners.get(anchor) ?? []
        list.push(owner)
        anchorOwners.set(anchor, list)
      }
    })
    const assignedAnchors = new Set<string>()
    const builtById = new Map<string, DiscoveryCapability>()

    for (const [groupIndex, group] of grouping.capabilities.entries()) {
      const identity = `group #${groupIndex + 1} "${group.name}"`
      const aiContradictions: Contradiction[] = []
      const validAnchors: string[] = []
      for (const rawAnchor of group.anchors) {
        const anchor = discoverySlug(rawAnchor)
        const candidate = structuralByAnchor.get(anchor)
        if (candidate === undefined) {
          aiContradictions.push({
            id: `contradiction:ai-anchor:${groupIndex}:${anchor}`,
            summary: `AI grouping ${identity} named structural anchor "${rawAnchor}", which no structural candidate supports`,
            claims: [
              {
                source: 'ai-grouping',
                statement: `${identity} lists anchor ${rawAnchor}`,
                evidence: [],
              },
            ],
            unresolved: true,
          })
          continue
        }
        if (!validAnchors.includes(anchor)) validAnchors.push(anchor)
      }
      if (validAnchors.length === 0) {
        // A dangling group is not invented as a capability, but its contradictions survive.
        if (aiContradictions.length === 0) {
          aiContradictions.push({
            id: `contradiction:ai-dropped:${groupIndex}`,
            summary: `AI grouping ${identity} had no structurally supported anchors and was not turned into a capability`,
            claims: [
              {
                source: 'ai-grouping',
                statement: `${identity} lists anchors ${group.anchors.join(', ')}`,
                evidence: [],
              },
            ],
            unresolved: true,
          })
        }
        recordContradictions.push(...aiContradictions)
        continue
      }
      const sortedAnchors = [...validAnchors].sort()
      for (const anchor of sortedAnchors) assignedAnchors.add(anchor)
      const candidates = sortedAnchors
        .map((anchor) => structuralByAnchor.get(anchor))
        .filter((candidate): candidate is StructuralCandidate => candidate !== undefined)
      const overlapping = sortedAnchors.filter(
        (anchor) => (anchorOwners.get(anchor)?.length ?? 0) > 1,
      )
      for (const anchor of overlapping) {
        const owners = anchorOwners.get(anchor) ?? []
        const candidate = structuralByAnchor.get(anchor)
        aiContradictions.push({
          id: `contradiction:ai-overlap:${anchor}`,
          summary: `AI grouping places structural anchor "${anchor}" in more than one capability (${owners.map((owner) => owner.label).join(', ')})`,
          claims: owners.map((owner) => ({
            source: 'ai-grouping' as const,
            statement: `${owner.label} lists anchor ${anchor}`,
            evidence: candidate?.evidence.map((entry) => entry.pointer) ?? [],
          })),
          unresolved: true,
        })
      }
      const structuralEntryPoints = uniqueStrings(
        candidates.flatMap((candidate) => candidate.entryPoints),
      ).sort()
      const claimedEntryPoints = group.entryPoints ?? []
      const invalidEntryPoints = claimedEntryPoints.filter(
        (entryPoint) => !structuralEntryPoints.includes(entryPoint),
      )
      for (const entryPoint of invalidEntryPoints) {
        aiContradictions.push({
          id: `contradiction:ai-entry:${groupIndex}:${discoverySlug(entryPoint)}`,
          summary: `AI grouping ${identity} names entry point "${entryPoint}", which structural evidence does not support`,
          claims: [
            {
              source: 'ai-grouping',
              statement: `${identity} lists entry point ${entryPoint}`,
              evidence: [],
            },
          ],
          unresolved: true,
        })
      }
      const validClaimed = claimedEntryPoints.filter((entryPoint) =>
        structuralEntryPoints.includes(entryPoint),
      )
      const entryPoints =
        claimedEntryPoints.length === 0
          ? structuralEntryPoints
          : validClaimed.length > 0
            ? uniqueStrings(validClaimed).sort()
            : structuralEntryPoints
      const entryUncertainty =
        claimedEntryPoints.length === 0 && structuralEntryPoints.length > 0
          ? ['AI grouping omitted entry points; structural entry points are kept']
          : invalidEntryPoints.length > 0 && validClaimed.length === 0
            ? ['every AI-named entry point was unsupported; structural entry points are kept']
            : []
      const unitsById = new Map<string, DiscoveryUnit>()
      for (const candidate of candidates) {
        for (const unit of candidate.units) {
          if (!unitsById.has(unit.id)) unitsById.set(unit.id, unit)
        }
      }
      const baseUnits = [...unitsById.values()].sort((a, b) => a.id.localeCompare(b.id))
      const affectedAnchors = new Set(overlapping)
      const units = baseUnits.map((unit) => {
        if (!affectedAnchors.has(unit.structuralAnchor)) return unit
        const unitContradictions = aiContradictions.filter((entry) =>
          entry.id.startsWith('contradiction:ai-overlap:'),
        )
        return cloneUnitWithContradictions(unit, unitContradictions)
      })
      const unitContradictions = uniqueContradictions(units.flatMap((unit) => unit.contradictions))
      const baseContradictions = uniqueContradictions([
        ...candidates.flatMap((candidate) => candidate.contradictions),
        ...unitContradictions,
        ...aiContradictions,
      ])
      const unresolvedDependencies = uniqueUnresolved([
        ...candidates.flatMap((candidate) => candidate.unresolvedDependencies),
        ...units.flatMap((unit) => unit.unresolvedDependencies),
      ])
      const structuralConfidence =
        candidates.reduce((sum, candidate) => sum + candidate.confidence, 0) / candidates.length
      const confidence = clampConfidence(
        group.confidence === undefined
          ? structuralConfidence - baseContradictions.length * 0.02
          : (structuralConfidence + group.confidence) / 2 - baseContradictions.length * 0.02,
      )
      const uncertainty = uniqueStrings([
        ...candidates.flatMap((candidate) => candidate.uncertainty),
        ...(group.uncertainty ?? []),
        ...entryUncertainty,
        'business name, description and grouping come from AI-assisted mining; units and entry points remain structurally anchored',
        ...(baseContradictions.length > 0
          ? ['contradictory evidence is recorded and unresolved']
          : []),
        ...(unresolvedDependencies.length > 0
          ? ['some dependencies are unresolved in the pinned export']
          : []),
      ])
      const evidence = uniqueEvidence(candidates.flatMap((candidate) => candidate.evidence))
      const exclusions = uniqueExclusions(candidates.flatMap((candidate) => candidate.exclusions))
      const capabilityId = discoveryCapabilityId(sourceRepo, sortedAnchors)
      const existing = builtById.get(capabilityId)
      if (existing !== undefined) {
        const duplicateContradiction: Contradiction = {
          id: `contradiction:ai-duplicate:${capabilityId}`,
          summary: `AI grouping defines capability ${capabilityId} more than once ("${existing.name}" and "${group.name}")`,
          claims: [
            {
              source: 'ai-grouping',
              statement: `"${existing.name}" defines anchors ${existing.structuralKeys.join(', ')}`,
              evidence: existing.provenance.evidence.map((entry) => entry.pointer),
            },
            {
              source: 'ai-grouping',
              statement: `"${group.name}" defines anchors ${sortedAnchors.join(', ')}`,
              evidence: candidates.flatMap((candidate) =>
                candidate.evidence.map((entry) => entry.pointer),
              ),
            },
          ],
          unresolved: true,
        }
        const combinedAi = uniqueContradictions([...aiContradictions, duplicateContradiction])
        existing.contradictions = uniqueContradictions([...existing.contradictions, ...combinedAi])
        existing.units = existing.units.map((unit) => cloneUnitWithContradictions(unit, combinedAi))
        existing.uncertainty = uniqueStrings([
          ...existing.uncertainty,
          `AI grouping defined capability ${capabilityId} more than once; names "${existing.name}" and "${group.name}" are unresolved`,
        ])
        existing.entryPoints = uniqueStrings([...existing.entryPoints, ...entryPoints]).sort()
        existing.exclusions = uniqueExclusions([...existing.exclusions, ...exclusions])
        continue
      }
      const capability: DiscoveryCapability = {
        id: capabilityId,
        sourceRepo,
        name: group.name,
        description: group.description,
        structuralKeys: sortedAnchors,
        entryPoints,
        provenance: {
          methods: ['structural', 'ai-grouping'],
          structuralKeys: sortedAnchors,
          evidence,
        },
        confidence,
        uncertainty,
        unresolvedDependencies,
        contradictions: baseContradictions,
        units,
        exclusions,
      }
      capabilities.push(capability)
      builtById.set(capabilityId, capability)
    }
    // Every structural candidate is preserved; an omitted anchor stays deterministic.
    for (const candidate of structural.candidates) {
      if (assignedAnchors.has(candidate.anchor)) continue
      const fallback = structuralCapability(candidate, sourceRepo)
      const enriched = {
        ...fallback,
        uncertainty: uniqueStrings([
          ...fallback.uncertainty.filter(
            (entry) =>
              entry !==
              'AI grouping was not run; business name and description come from structural extraction only',
          ),
          `AI grouping omitted structural anchor "${candidate.anchor}"; deterministic structural grouping kept`,
        ]),
      }
      const existing = builtById.get(enriched.id)
      if (existing === undefined) {
        capabilities.push(enriched)
        builtById.set(enriched.id, enriched)
      }
    }
    const globalAiContradictions = grouping.contradictions ?? []
    for (const [index, entry] of globalAiContradictions.entries()) {
      const contradiction: Contradiction = {
        id: `contradiction:ai:${index}:${discoverySlug(entry.summary).slice(0, 60)}`,
        summary: entry.summary,
        claims: [
          {
            source: 'ai-grouping',
            statement: entry.summary,
            evidence: entry.evidence ?? [],
          },
        ],
        unresolved: true,
      }
      const anchors = (entry.anchors ?? []).map(discoverySlug)
      let matchedAny = false
      for (const capability of capabilities) {
        const matches =
          anchors.length === 0 ||
          anchors.some((anchor) => capability.structuralKeys.includes(anchor))
        if (!matches) continue
        matchedAny = true
        capability.contradictions = uniqueContradictions([
          ...capability.contradictions,
          contradiction,
        ])
        capability.units = capability.units.map((unit) =>
          cloneUnitWithContradictions(unit, [contradiction]),
        )
        capability.uncertainty = uniqueStrings([
          ...capability.uncertainty,
          'AI-reported contradictory evidence is recorded and unresolved',
        ])
      }
      if (!matchedAny) recordContradictions.push(contradiction)
    }
  }

  capabilities.sort((a, b) => a.id.localeCompare(b.id))
  const sortedStructural = sortStructuralForDigest(structural)
  const digest = createHash('sha256')
    .update(
      canonicalJson({
        builderVersion: 1,
        grouping: (grouping ?? null) as unknown as Json,
        method,
        sourceCommit: structural.sourceCommit,
        sourceRepo,
        structural: sortedStructural as unknown as Json,
      }),
      'utf8',
    )
    .digest('hex')

  const tierOutcomes: DiscoveryTierStatus[] = [...structural.tierOutcomes].sort((a, b) =>
    a.tier.localeCompare(b.tier),
  )
  const record = {
    schemaVersion: 1 as const,
    runId,
    method,
    sourceRepo,
    sourceCommit: structural.sourceCommit,
    inputDigest: digest,
    generatedAt,
    builderVersion: 1 as const,
    tierOutcomes,
    capabilities,
    supportUnits: structural.supportUnits,
    unassignedFiles: uniqueExclusions(structural.unassignedFiles),
    contradictions: uniqueContradictions(recordContradictions),
    extractionGaps: uniqueExclusions(structural.extractionGaps),
    ...(input.validationOnly === true ? { validationOnly: true } : {}),
    ...(input.gateRecord === undefined ? {} : { gateRecord: input.gateRecord }),
  }
  return discoveryRecordSchema.parse(record)
}

function sortExclusions(
  values: readonly { ref: string; reason: string }[],
): { ref: string; reason: string }[] {
  return uniqueExclusions(values)
}

function sortStructuralForDigest(structural: StructuralExtractionResult): Json {
  const sorted = {
    ...structural,
    tierOutcomes: [...structural.tierOutcomes].sort((a, b) => a.tier.localeCompare(b.tier)),
    candidates: [...structural.candidates].sort((a, b) => a.anchor.localeCompare(b.anchor)),
    contradictions: [...structural.contradictions].sort((a, b) => a.id.localeCompare(b.id)),
    supportUnits: [...structural.supportUnits].sort((a, b) => a.id.localeCompare(b.id)),
    unassignedFiles: sortExclusions(structural.unassignedFiles),
    extractionGaps: sortExclusions(structural.extractionGaps),
  }
  return sorted as unknown as Json
}
