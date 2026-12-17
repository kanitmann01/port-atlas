import {
  type CapabilitySelection,
  type Contradiction,
  capabilitySelectionSchema,
  type DiscoveryExclusion,
  type DiscoveryRecord,
  type DiscoveryUnit,
  discoveryConformanceBlockers,
  type UnresolvedDependency,
} from '../../shared/discovery.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { loadDiscoveryRecords } from './store.ts'

/**
 * Capability selection (ticket #212, decision D36): selecting one stable
 * capability id returns its proposed required units and files, direct,
 * transitive and shared dependencies, explicit exclusions and a dependency-
 * ordered execution list, ready for D3 scope planning. Selection is read-only
 * and writes nothing; unresolved dependencies, contradictions and
 * extraction-unavailable tiers are surfaced as blockers and never silently
 * resolved.
 */

function uniqueDependencies(values: readonly UnresolvedDependency[]): UnresolvedDependency[] {
  const seen = new Map<string, UnresolvedDependency>()
  for (const dependency of values) {
    const key = `${dependency.ref}|${dependency.kind}|${dependency.reason}`
    if (!seen.has(key)) seen.set(key, dependency)
  }
  return [...seen.values()].sort((a, b) => a.ref.localeCompare(b.ref))
}

function uniqueContradictions(values: readonly Contradiction[]): Contradiction[] {
  const seen = new Map<string, Contradiction>()
  for (const contradiction of values) {
    if (!seen.has(contradiction.id)) seen.set(contradiction.id, contradiction)
  }
  return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id))
}

function topologicalOrder(
  nodes: ReadonlySet<string>,
  dependenciesOf: (id: string) => readonly string[],
): { order: string[]; cycle: string[] } {
  const sorted = [...nodes].sort()
  const incoming = new Map<string, Set<string>>()
  const outgoing = new Map<string, Set<string>>()
  for (const id of sorted) {
    incoming.set(id, new Set())
    outgoing.set(id, new Set())
  }
  for (const id of sorted) {
    for (const dependency of dependenciesOf(id)) {
      if (!nodes.has(dependency) || dependency === id) continue
      incoming.get(id)?.add(dependency)
      outgoing.get(dependency)?.add(id)
    }
  }
  const ready = sorted.filter((id) => (incoming.get(id)?.size ?? 0) === 0)
  const order: string[] = []
  while (ready.length > 0) {
    ready.sort()
    const next = ready.shift() as string
    order.push(next)
    for (const dependent of [...(outgoing.get(next) ?? [])].sort()) {
      const set = incoming.get(dependent)
      if (set === undefined) continue
      set.delete(next)
      if (set.size === 0) ready.push(dependent)
    }
  }
  const cycle = sorted.filter((id) => !order.includes(id))
  return { order: [...order, ...cycle], cycle }
}

export interface SelectCapabilityInput {
  registryDir: string
  capabilityId: string
  /** The configured source repository name expected to own the capability. */
  sourceRepo?: string | undefined
  /** The current build's pinned source commit, when a build exists. */
  pinnedSourceCommit?: string | undefined
}

function staleRefusal(message: string, why: string, fix: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.discoveryStale,
    message,
    why,
    fix,
    preserved: 'nothing was changed: selection is read-only',
  })
}

function sourceMismatchRefusal(message: string, why: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.discoverySourceMismatch,
    message,
    why,
    fix: 'Select a capability from the configured source repository, or run atlas discover in this workspace',
    preserved: 'nothing was changed: selection is read-only',
  })
}

/** Select one capability from the current record naming it, read-only. */
export function selectCapability(input: SelectCapabilityInput): CapabilitySelection {
  const records = loadDiscoveryRecords(input.registryDir)
  let record: DiscoveryRecord | null = null
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const candidate = records[index]
    if (candidate?.capabilities.some((entry) => entry.id === input.capabilityId)) {
      record = candidate
      break
    }
  }
  if (record === null) {
    throw new AtlasError({
      code: ATLAS_CODES.discoveryUnknown,
      message: `No discovered capability ${input.capabilityId}`,
      why: `No stored discovery record holds capability id ${input.capabilityId}`,
      fix: 'Run atlas discover first, then select a capability id printed by the command',
      preserved: 'nothing was changed: selection is read-only',
    })
  }
  const capability = record.capabilities.find((entry) => entry.id === input.capabilityId)
  if (capability === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.discoveryUnknown,
      message: `No discovered capability ${input.capabilityId}`,
      why: 'The capability disappeared between reads',
      fix: 'Read the latest discovery record and retry with a known capability id',
      preserved: 'nothing was changed: selection is read-only',
    })
  }
  const expectedRepo = input.sourceRepo ?? capability.sourceRepo
  const idRepo = capability.id.startsWith('cap:')
    ? capability.id.slice('cap:'.length, capability.id.indexOf(':', 'cap:'.length))
    : ''
  if (
    capability.sourceRepo !== expectedRepo ||
    record.sourceRepo !== expectedRepo ||
    idRepo !== expectedRepo
  ) {
    throw sourceMismatchRefusal(
      `Capability ${capability.id} belongs to source repository ${capability.sourceRepo}, not ${expectedRepo}`,
      `the capability id, capability record and discovery record name ${capability.sourceRepo}/${record.sourceRepo}/${idRepo || '(none)'} while the workspace source repository is ${expectedRepo}`,
    )
  }
  let latestForSource: DiscoveryRecord | null = null
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const candidate = records[index]
    if (candidate?.sourceRepo === expectedRepo) {
      latestForSource = candidate
      break
    }
  }
  if (latestForSource !== null && latestForSource.runId !== record.runId) {
    if (!latestForSource.capabilities.some((entry) => entry.id === input.capabilityId)) {
      throw staleRefusal(
        `Capability ${input.capabilityId} comes from stale discovery record ${record.runId}`,
        `newer discovery record ${latestForSource.runId} at commit ${latestForSource.sourceCommit} no longer names ${input.capabilityId}`,
        'Run atlas discover again and select a capability id from the newest record',
      )
    }
  }
  if (input.pinnedSourceCommit !== undefined && record.sourceCommit !== input.pinnedSourceCommit) {
    throw staleRefusal(
      `Discovery record ${record.runId} does not match the current pinned source commit`,
      `the record was made at commit ${record.sourceCommit}, but the current build pins ${input.pinnedSourceCommit}`,
      'Run atlas discover again on the current build, then select a capability id from the new record',
    )
  }
  const allUnits = new Map<string, DiscoveryUnit>()
  for (const entry of [
    ...record.capabilities.flatMap((item) => item.units),
    ...record.supportUnits,
  ]) {
    if (!allUnits.has(entry.id)) allUnits.set(entry.id, entry)
  }
  for (const unit of capability.units) allUnits.set(unit.id, unit)

  const requiredUnits = [...capability.units].sort((a, b) => a.id.localeCompare(b.id))
  const requiredIds = new Set(requiredUnits.map((unit) => unit.id))
  const requiredFiles = [...new Set(requiredUnits.map((unit) => unit.file))].sort()

  const unresolved: UnresolvedDependency[] = [
    ...capability.unresolvedDependencies,
    ...requiredUnits.flatMap((unit) => unit.unresolvedDependencies),
  ]
  const missingDependency = (unit: DiscoveryUnit, dependencyId: string): void => {
    unresolved.push({
      ref: dependencyId,
      kind: 'unknown',
      reason: 'dependency unit is referenced but not present in the discovery record',
      evidence: unit.provenance.evidence.map((entry) => entry.pointer),
    })
  }

  // Direct and transitive external dependencies.
  const direct = new Set<string>()
  for (const unit of requiredUnits) {
    for (const dependencyId of unit.dependsOn) {
      if (requiredIds.has(dependencyId)) continue
      direct.add(dependencyId)
      if (!allUnits.has(dependencyId)) missingDependency(unit, dependencyId)
    }
  }
  const transitive = new Set(direct)
  const queue = [...direct]
  while (queue.length > 0) {
    const id = queue.shift() as string
    const unit = allUnits.get(id)
    if (unit === undefined) continue
    for (const dependencyId of unit.dependsOn) {
      if (dependencyId === id) continue
      if (!requiredIds.has(dependencyId)) {
        if (!allUnits.has(dependencyId)) missingDependency(unit, dependencyId)
        if (!transitive.has(dependencyId)) {
          transitive.add(dependencyId)
          queue.push(dependencyId)
        }
      }
    }
  }
  const dependencyUnits = [...transitive]
    .map((id) => allUnits.get(id))
    .filter((unit): unit is DiscoveryUnit => unit !== undefined)
    .sort((a, b) => a.id.localeCompare(b.id))
  for (const unit of dependencyUnits) {
    unresolved.push(...unit.unresolvedDependencies)
  }

  // Shared dependencies: referenced more than once inside the closure, or owned by another capability.
  const referenceCount = new Map<string, number>()
  const closureIds = new Set([...requiredIds, ...transitive])
  for (const id of closureIds) {
    const unit = allUnits.get(id)
    if (unit === undefined) continue
    for (const dependencyId of unit.dependsOn) {
      if (dependencyId === id || requiredIds.has(dependencyId)) continue
      referenceCount.set(dependencyId, (referenceCount.get(dependencyId) ?? 0) + 1)
    }
  }
  const otherCapabilityUnits = new Set<string>()
  const otherCapabilityDependencies = new Set<string>()
  for (const other of record.capabilities) {
    if (other.id === capability.id) continue
    const otherRequired = new Set(other.units.map((unit) => unit.id))
    for (const unit of other.units) otherCapabilityUnits.add(unit.id)
    const seen = new Set<string>()
    const otherQueue = [...otherRequired]
    while (otherQueue.length > 0) {
      const id = otherQueue.shift() as string
      if (seen.has(id)) continue
      seen.add(id)
      const unit = allUnits.get(id)
      if (unit === undefined) continue
      for (const dependencyId of unit.dependsOn) {
        if (!otherRequired.has(dependencyId)) otherCapabilityDependencies.add(dependencyId)
        if (!seen.has(dependencyId)) otherQueue.push(dependencyId)
      }
    }
  }
  const sharedDependencies = [...transitive]
    .filter(
      (id) =>
        (referenceCount.get(id) ?? 0) >= 2 ||
        otherCapabilityUnits.has(id) ||
        otherCapabilityDependencies.has(id),
    )
    .sort()

  // Dependency-ordered execution list: dependencies before dependents.
  const execution = topologicalOrder(
    new Set([...closureIds]),
    (id) => allUnits.get(id)?.dependsOn ?? [],
  )
  const executionOrder = execution.order.filter((id) => allUnits.has(id))

  // Explicit exclusions: capability-declared, unassigned files, other capabilities' units, unreachable support.
  const exclusions: DiscoveryExclusion[] = []
  const addExclusion = (ref: string, reason: string): void => {
    if (!exclusions.some((entry) => entry.ref === ref)) exclusions.push({ ref, reason })
  }
  for (const entry of capability.exclusions) addExclusion(entry.ref, entry.reason)
  for (const entry of record.unassignedFiles) addExclusion(entry.ref, entry.reason)
  for (const other of record.capabilities) {
    if (other.id === capability.id) continue
    for (const unit of other.units) {
      if (closureIds.has(unit.id)) continue
      addExclusion(
        unit.file,
        `not required by capability "${capability.name}" and not a dependency (belongs to capability "${other.id}")`,
      )
    }
  }
  for (const unit of record.supportUnits) {
    if (closureIds.has(unit.id)) continue
    addExclusion(unit.file, 'support unit not reachable from this capability')
  }
  exclusions.sort((a, b) => a.ref.localeCompare(b.ref) || a.reason.localeCompare(b.reason))

  const contradictions = uniqueContradictions([
    ...(record.contradictions ?? []),
    ...capability.contradictions,
    ...requiredUnits.flatMap((unit) => unit.contradictions),
    ...dependencyUnits.flatMap((unit) => unit.contradictions),
  ])
  const unresolvedDependencies = uniqueDependencies(unresolved)
  const conformanceBlockers = discoveryConformanceBlockers(record)
  const extractionGaps = record.extractionGaps ?? []
  const blockers: string[] = []
  for (const dependency of unresolvedDependencies) {
    blockers.push(
      `unresolved ${dependency.kind} dependency ${dependency.ref}: ${dependency.reason}`,
    )
  }
  for (const contradiction of contradictions) {
    blockers.push(`unresolved contradiction ${contradiction.id}: ${contradiction.summary}`)
  }
  for (const blocker of conformanceBlockers) blockers.push(blocker)
  if (execution.cycle.length > 0) {
    blockers.push(`dependency cycle among: ${execution.cycle.join(', ')}`)
  }
  const blocksCompleteConformance = conformanceBlockers.length > 0
  const blocksCompleteScope =
    blocksCompleteConformance ||
    unresolvedDependencies.length > 0 ||
    contradictions.length > 0 ||
    execution.cycle.length > 0

  const uncertainty = [
    ...capability.uncertainty,
    ...(extractionGaps.length === 0
      ? []
      : [
          `extraction gaps: ${extractionGaps
            .slice(0, 5)
            .map((gap) => gap.ref)
            .join(', ')}${extractionGaps.length > 5 ? ', ...' : ''}`,
        ]),
  ]
  return capabilitySelectionSchema.parse({
    capabilityId: capability.id,
    capabilityName: capability.name,
    description: capability.description,
    runId: record.runId,
    method: record.method,
    sourceRepo: record.sourceRepo,
    sourceCommit: record.sourceCommit,
    inputDigest: record.inputDigest,
    recordGeneratedAt: record.generatedAt,
    sourceEvidence: capability.provenance.evidence,
    extractionGaps,
    units: requiredUnits,
    requiredFiles,
    dependencyUnits,
    directDependencies: [...direct].sort(),
    transitiveDependencies: [...transitive].sort(),
    sharedDependencies,
    exclusions,
    executionOrder,
    provenance: capability.provenance,
    confidence: capability.confidence,
    uncertainty: [...new Set(uncertainty)],
    unresolvedDependencies,
    contradictions,
    blockers,
    conformanceBlockers,
    blocksCompleteScope,
    blocksCompleteConformance,
  })
}
