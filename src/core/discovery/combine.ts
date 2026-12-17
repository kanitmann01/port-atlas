import { createHash } from 'node:crypto'
import type {
  StructuralCandidate,
  StructuralExtractionResult,
} from '../../extract/discovery/structural.ts'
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
 * anchors, entry points the structure does not support, and an anchor placed
 * in more than one capability are recorded as unresolved contradictions and
 * never silently resolved. A structural candidate omitted by the AI grouping
 * stays as a deterministic capability with an uncertainty note, and every
 * capability id derives from its sorted structural anchors, so re-running
 * with the same inputs produces the same ids and digest.
 */
export function combineDiscovery(input: CombineDiscoveryInput): DiscoveryRecord {
  const { structural, grouping, runId, generatedAt } = input
  const sourceRepo = structural.sourceRepo
  const structuralByAnchor = new Map(
    structural.candidates.map((candidate) => [candidate.anchor, candidate]),
  )
  const method = grouping === undefined ? 'structural' : 'hybrid'
  const capabilities: DiscoveryCapability[] = []

  if (grouping === undefined) {
    for (const candidate of structural.candidates) {
      capabilities.push(structuralCapability(candidate, sourceRepo))
    }
  } else {
    const anchorOwners = new Map<string, string[]>()
    for (const group of grouping.capabilities) {
      for (const rawAnchor of group.anchors) {
        const anchor = discoverySlug(rawAnchor)
        const list = anchorOwners.get(anchor) ?? []
        if (!list.includes(group.name)) list.push(group.name)
        anchorOwners.set(anchor, list)
      }
    }
    const assignedAnchors = new Set<string>()
    for (const group of grouping.capabilities) {
      const aiContradictions: Contradiction[] = []
      const validAnchors: string[] = []
      for (const rawAnchor of group.anchors) {
        const anchor = discoverySlug(rawAnchor)
        const candidate = structuralByAnchor.get(anchor)
        if (candidate === undefined) {
          aiContradictions.push({
            id: `contradiction:ai-anchor:${discoverySlug(group.name)}:${anchor}`,
            summary: `AI grouping named structural anchor "${rawAnchor}" in "${group.name}", which no structural candidate supports`,
            claims: [
              {
                source: 'ai-grouping',
                statement: `capability "${group.name}" lists anchor ${rawAnchor}`,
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
        // An AI group with no structurally backed anchor is dropped, never invented.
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
          summary: `AI grouping places structural anchor "${anchor}" in more than one capability (${owners.join(', ')})`,
          claims: [
            {
              source: 'ai-grouping',
              statement: `anchor ${anchor} is listed under ${owners.join(', ')}`,
              evidence: candidate?.evidence.map((entry) => entry.pointer) ?? [],
            },
          ],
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
          id: `contradiction:ai-entry:${discoverySlug(group.name)}:${discoverySlug(entryPoint)}`,
          summary: `AI grouping names entry point "${entryPoint}" for "${group.name}", which structural evidence does not support`,
          claims: [
            {
              source: 'ai-grouping',
              statement: `entry point ${entryPoint}`,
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
      // AI grouping can conflict with itself; record contradictions on units of affected anchors.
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
      capabilities.push({
        id: discoveryCapabilityId(sourceRepo, sortedAnchors),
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
        exclusions: uniqueExclusions(candidates.flatMap((candidate) => candidate.exclusions)),
      })
    }
    // Every structural candidate is preserved; an omitted anchor stays deterministic.
    for (const candidate of structural.candidates) {
      if (assignedAnchors.has(candidate.anchor)) continue
      const fallback = structuralCapability(candidate, sourceRepo)
      capabilities.push({
        ...fallback,
        uncertainty: uniqueStrings([
          ...fallback.uncertainty.filter(
            (entry) =>
              entry !==
              'AI grouping was not run; business name and description come from structural extraction only',
          ),
          `AI grouping omitted structural anchor "${candidate.anchor}"; deterministic structural grouping kept`,
        ]),
      })
    }
    const globalAiContradictions = grouping.contradictions ?? []
    if (globalAiContradictions.length > 0 && capabilities.length > 0) {
      const mapped = globalAiContradictions.map((entry) => ({
        id: `contradiction:ai:${discoverySlug(entry.summary).slice(0, 80)}`,
        summary: entry.summary,
        claims: [
          {
            source: 'ai-grouping' as const,
            statement: entry.summary,
            evidence: entry.evidence ?? [],
          },
        ],
        unresolved: true as const,
      }))
      for (const capability of capabilities) {
        const relevant = mapped.filter((contradiction) =>
          globalAiContradictions.some(
            (entry) =>
              `contradiction:ai:${discoverySlug(entry.summary).slice(0, 80)}` ===
                contradiction.id &&
              ((entry.anchors ?? []).length === 0 ||
                entry.anchors?.some((anchor) =>
                  capability.structuralKeys.includes(discoverySlug(anchor)),
                )),
          ),
        )
        if (relevant.length === 0) continue
        capability.contradictions = uniqueContradictions([
          ...capability.contradictions,
          ...relevant,
        ])
        capability.units = capability.units.map((unit) =>
          cloneUnitWithContradictions(unit, relevant),
        )
        capability.uncertainty = uniqueStrings([
          ...capability.uncertainty,
          'AI-reported contradictory evidence is recorded and unresolved',
        ])
      }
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
    unassignedFiles: sortExclusions(structural.unassignedFiles),
  }
  return discoveryRecordSchema.parse(record)
}

function uniqueExclusions(
  values: readonly { ref: string; reason: string }[],
): { ref: string; reason: string }[] {
  const seen = new Map<string, { ref: string; reason: string }>()
  for (const entry of values) if (!seen.has(entry.ref)) seen.set(entry.ref, entry)
  return [...seen.values()].sort((a, b) => a.ref.localeCompare(b.ref))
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
  }
  return sorted as unknown as Json
}
