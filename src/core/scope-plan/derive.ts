import type { PortItem } from '../../shared/contracts.ts'
import type {
  Contradiction,
  DiscoveryEvidence,
  DiscoveryRecord,
  DiscoveryUnit,
  UnresolvedDependency,
} from '../../shared/discovery.ts'
import { fileNodeId } from '../../shared/ids.ts'
import { moduleArea } from '../../shared/module-area.ts'
import {
  type ExistingTargetFunctionality,
  type ScopePlanConflict,
  type ScopePlanContent,
  type ScopePlanExclusion,
  type ScopePlanRequest,
  type ScopePlanUnit,
  scopePlanContentSchema,
} from '../../shared/scope-plan.ts'
import { absorptionOptionsForRegistry } from '../board/registry-blockers.ts'
import { selectCapability } from '../discovery/select.ts'
import { loadDiscoveryRecords } from '../discovery/store.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import { isSkippedByEngineRules } from '../status/engine.ts'
import { scopePlanContentDigest, scopePlanMaterialFingerprint } from './integrity.ts'
import { scopePlanIdForCapability, scopePlanIdForExplicit } from './store.ts'

/**
 * Scope plan derivation (ticket #213, decision D37).
 *
 * A preview scope plan is a pure derivation over the tracked discovery
 * record, the current registry items and the pinned target file list. It
 * never writes anything. Dependencies are closed transitively, exclusions
 * keep their reasons, unresolved dependencies and contradictions become
 * conflicts, cycles and empty scopes refuse coded, and the effort estimate
 * reports only measured structural counts (plus an owner-supplied points
 * value with its note, when one exists).
 */

export interface DeriveScopePlanInput {
  registryDir: string
  sourceRepo: string
  targetRepo?: string | null
  pinnedSourceCommit?: string | null
  targetBaseline?: string | null
  existingItems: readonly PortItem[]
  targetFiles: readonly string[]
  request: ScopePlanRequest
  /** Existing plan id when amending a stored plan; otherwise derived. */
  planId?: string | undefined
}

export interface DerivedScopePlan {
  planId: string
  content: ScopePlanContent
  request: ScopePlanRequest
  materialFingerprint: string
  contentDigest: string
}

function refusal(
  code: string,
  message: string,
  why: string,
  fix: string,
  preserved = 'nothing was changed: scope planning was read-only',
): AtlasError {
  return new AtlasError({ code, message, why, fix, preserved })
}

function mapDiscoveryError(error: unknown): never {
  if (error instanceof AtlasError) {
    if (error.code === ATLAS_CODES.discoveryStale || error.code === ATLAS_CODES.discoveryUnknown) {
      throw new AtlasError({
        code:
          error.code === ATLAS_CODES.discoveryStale
            ? ATLAS_CODES.scopePlanStale
            : ATLAS_CODES.scopePlanUnknown,
        message: error.message,
        ...(error.why === undefined ? {} : { why: error.why }),
        ...(error.fix === undefined ? {} : { fix: error.fix }),
        ...(error.preserved === undefined ? {} : { preserved: error.preserved }),
      })
    }
  }
  throw error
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
  return [...seen.values()].sort((a, b) => a.pointer.localeCompare(b.pointer))
}

function uniqueDependencies(values: readonly UnresolvedDependency[]): UnresolvedDependency[] {
  const seen = new Map<string, UnresolvedDependency>()
  for (const dependency of values) {
    const key = `${dependency.ref}|${dependency.kind}|${dependency.reason}`
    if (!seen.has(key)) seen.set(key, dependency)
  }
  return [...seen.values()].sort(
    (a, b) => a.ref.localeCompare(b.ref) || a.kind.localeCompare(b.kind),
  )
}

function uniqueContradictions(values: readonly Contradiction[]): Contradiction[] {
  const seen = new Map<string, Contradiction>()
  for (const contradiction of values) {
    if (!seen.has(contradiction.id)) seen.set(contradiction.id, contradiction)
  }
  return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id))
}

function allUnitsOfRecord(record: DiscoveryRecord): Map<string, DiscoveryUnit> {
  const allUnits = new Map<string, DiscoveryUnit>()
  for (const entry of [
    ...record.capabilities.flatMap((capability) => capability.units),
    ...record.supportUnits,
  ]) {
    if (!allUnits.has(entry.id)) allUnits.set(entry.id, entry)
  }
  for (const capability of record.capabilities) {
    for (const unit of capability.units) allUnits.set(unit.id, unit)
  }
  return allUnits
}

function topological(
  ids: ReadonlySet<string>,
  dependsOnOf: (id: string) => readonly string[],
): { order: string[]; cycle: string[] } {
  const sorted = [...ids].sort()
  const incoming = new Map<string, Set<string>>()
  const outgoing = new Map<string, Set<string>>()
  for (const id of sorted) {
    incoming.set(id, new Set())
    outgoing.set(id, new Set())
  }
  for (const id of sorted) {
    for (const dependency of dependsOnOf(id)) {
      if (!ids.has(dependency) || dependency === id) continue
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
  return { order, cycle }
}

function resolveRequestedUnits(
  record: DiscoveryRecord,
  allUnits: ReadonlyMap<string, DiscoveryUnit>,
  request: ScopePlanRequest,
): DiscoveryUnit[] {
  const resolved: DiscoveryUnit[] = []
  const seen = new Set<string>()
  const add = (unit: DiscoveryUnit): void => {
    if (!seen.has(unit.id)) {
      seen.add(unit.id)
      resolved.push(unit)
    }
  }
  const unknownIds: string[] = []
  for (const unitId of request.unitIds) {
    const unit = allUnits.get(unitId)
    if (unit === undefined) unknownIds.push(unitId)
    else add(unit)
  }
  const unknownFiles: string[] = []
  for (const file of request.files) {
    const matches = [...allUnits.values()].filter((unit) => unit.file === file)
    if (matches.length === 0) unknownFiles.push(file)
    for (const unit of matches.sort((a, b) => a.id.localeCompare(b.id))) add(unit)
  }
  if (unknownIds.length > 0 || unknownFiles.length > 0) {
    const missing = [...unknownIds, ...unknownFiles.map((file) => `file:${file}`)]
    throw refusal(
      ATLAS_CODES.scopePlanUnknownUnit,
      `Unknown scope unit or file: ${missing.join(', ')}`,
      `the discovery record ${record.runId} holds no unit matching ${missing.join(', ')}`,
      'Preview a capability from the discovery record, or pass unit ids or files the record proposes',
    )
  }
  return resolved
}

function capabilityUnitIdsFor(
  record: DiscoveryRecord,
  allUnits: ReadonlyMap<string, DiscoveryUnit>,
  excludeCapabilityId: string | null,
): Set<string> {
  const set = new Set<string>()
  for (const capability of record.capabilities) {
    if (capability.id === excludeCapabilityId) continue
    const seen = new Set<string>()
    const queue = capability.units.map((unit) => unit.id)
    while (queue.length > 0) {
      const id = queue.shift() as string
      if (seen.has(id)) continue
      seen.add(id)
      set.add(id)
      const unit = allUnits.get(id)
      if (unit === undefined) continue
      for (const dependency of unit.dependsOn) {
        if (!seen.has(dependency)) queue.push(dependency)
      }
    }
  }
  return set
}

interface ClosureResult {
  unitIds: Set<string>
  directDependencies: string[]
  transitiveDependencies: string[]
  unresolved: UnresolvedDependency[]
  excludedConflicts: Array<{ includedId: string; excludedId: string }>
}

function closeDependencies(
  requiredIds: ReadonlySet<string>,
  excludedIds: ReadonlySet<string>,
  allUnits: ReadonlyMap<string, DiscoveryUnit>,
): ClosureResult {
  const unresolved: UnresolvedDependency[] = []
  const excludedConflicts: Array<{ includedId: string; excludedId: string }> = []
  const reportMissing = (unit: DiscoveryUnit, dependencyId: string): void => {
    unresolved.push({
      ref: dependencyId,
      kind: 'unknown',
      reason: 'dependency unit is referenced but not present in the discovery record',
      evidence: unit.provenance.evidence.map((entry) => entry.pointer),
    })
  }
  const direct = new Set<string>()
  for (const unitId of [...requiredIds].sort()) {
    const unit = allUnits.get(unitId)
    if (unit === undefined) continue
    for (const dependencyId of unit.dependsOn) {
      if (dependencyId === unitId) continue
      if (requiredIds.has(dependencyId)) continue
      if (excludedIds.has(dependencyId)) {
        excludedConflicts.push({ includedId: unitId, excludedId: dependencyId })
        continue
      }
      direct.add(dependencyId)
      if (!allUnits.has(dependencyId)) reportMissing(unit, dependencyId)
    }
  }
  const transitive = new Set(direct)
  const queue = [...direct]
  while (queue.length > 0) {
    const id = queue.shift() as string
    if (excludedIds.has(id)) continue
    const unit = allUnits.get(id)
    if (unit === undefined) continue
    for (const dependencyId of unit.dependsOn) {
      if (dependencyId === id) continue
      if (excludedIds.has(dependencyId)) {
        excludedConflicts.push({ includedId: id, excludedId: dependencyId })
        continue
      }
      if (requiredIds.has(dependencyId)) continue
      if (!allUnits.has(dependencyId)) reportMissing(unit, dependencyId)
      if (!transitive.has(dependencyId)) {
        transitive.add(dependencyId)
        queue.push(dependencyId)
      }
    }
  }
  const dependencyIds = [...transitive].filter((id) => allUnits.has(id)).sort()
  const unitIds = new Set<string>([...requiredIds, ...dependencyIds])
  for (const id of [...requiredIds, ...dependencyIds].sort()) {
    const unit = allUnits.get(id)
    if (unit === undefined) continue
    unresolved.push(...unit.unresolvedDependencies)
  }
  return {
    unitIds,
    directDependencies: [...direct].sort(),
    transitiveDependencies: dependencyIds,
    unresolved,
    excludedConflicts,
  }
}

function unitToPlanUnit(
  unit: DiscoveryUnit,
  origin: ScopePlanUnit['origin'],
  existingItemId?: string,
): ScopePlanUnit {
  return {
    id: unit.id,
    file: unit.file,
    title: unit.title,
    role: unit.role,
    tier: unit.tier,
    symbols: [...unit.symbols],
    structuralAnchor: unit.structuralAnchor,
    ...(unit.nodeId === undefined ? {} : { nodeId: unit.nodeId }),
    dependsOn: [...unit.dependsOn].sort(),
    origin,
    confidence: unit.confidence,
    evidence: unit.provenance.evidence.map((entry) => entry.pointer),
    uncertainty: [...unit.uncertainty],
    ...(existingItemId === undefined ? {} : { existingItemId }),
  }
}

export function deriveScopePlan(input: DeriveScopePlanInput): DerivedScopePlan {
  const { request, sourceRepo, registryDir } = input
  const records = loadDiscoveryRecords(registryDir)
  const latestForSource = [...records].reverse().find((record) => record.sourceRepo === sourceRepo)
  if (latestForSource === undefined) {
    throw refusal(
      ATLAS_CODES.scopePlanStale,
      `No capability discovery record for ${sourceRepo}`,
      `registry/discovery.json holds no record for source repository ${sourceRepo}`,
      'Run atlas discover first, then preview a scope plan from a discovered capability',
      'nothing was changed: no scope plan was written',
    )
  }
  if (
    input.pinnedSourceCommit !== undefined &&
    input.pinnedSourceCommit !== null &&
    latestForSource.sourceCommit !== input.pinnedSourceCommit
  ) {
    throw refusal(
      ATLAS_CODES.scopePlanStale,
      `Discovery record ${latestForSource.runId} does not match the current pinned source commit`,
      `the record was made at commit ${latestForSource.sourceCommit}, but the current build pins ${input.pinnedSourceCommit}`,
      'Run atlas discover again on the current build, then preview the scope plan',
      'nothing was changed: no scope plan was written',
    )
  }

  let record: DiscoveryRecord
  let selection: ReturnType<typeof selectCapability> | null = null
  if (request.capabilityId !== null) {
    try {
      selection = selectCapability({
        registryDir,
        capabilityId: request.capabilityId,
        sourceRepo,
        ...(input.pinnedSourceCommit === undefined || input.pinnedSourceCommit === null
          ? {}
          : { pinnedSourceCommit: input.pinnedSourceCommit }),
      })
    } catch (error) {
      mapDiscoveryError(error)
    }
    const selected = selection as NonNullable<typeof selection>
    const found = records.find((candidate) => candidate.runId === selected.runId)
    if (found === undefined) {
      throw refusal(
        ATLAS_CODES.scopePlanStale,
        `Discovery record ${selected.runId} is no longer stored`,
        'the selected capability names a discovery record that is absent from the store',
        'Run atlas discover again and preview from the newest record',
      )
    }
    record = found
  } else {
    record = latestForSource
  }
  const allUnits = allUnitsOfRecord(record)
  const capability =
    request.capabilityId === null
      ? null
      : (record.capabilities.find((entry) => entry.id === request.capabilityId) ?? null)
  const capabilityRecord =
    selection !== null
      ? (record.capabilities.find((entry) => entry.id === selection?.capabilityId) ?? null)
      : null

  const baseRequired = new Map<string, DiscoveryUnit>()
  if (selection !== null) {
    for (const unit of selection.units) baseRequired.set(unit.id, unit)
  }
  const explicitRequested = resolveRequestedUnits(record, allUnits, {
    ...request,
    // Capability selection already supplies its required units; explicit
    // unitIds/files add to them.
    unitIds: request.unitIds,
    files: request.files,
  })
  for (const unit of explicitRequested) baseRequired.set(unit.id, unit)
  if (baseRequired.size === 0) {
    throw refusal(
      ATLAS_CODES.scopePlanEmpty,
      'The requested scope includes no units',
      'neither a capability selection nor explicit units or files named any unit',
      'Select a discovered capability or name at least one unit or file, then retry',
      'nothing was changed: no scope plan was written',
    )
  }

  const ownerExclusions = new Map<string, string>()
  for (const exclusion of request.exclusions) {
    const directUnit = allUnits.get(exclusion.unitId)
    const fileUnits = [...allUnits.values()].filter(
      (candidate) => candidate.file === exclusion.unitId,
    )
    const matched = directUnit === undefined ? fileUnits : [directUnit]
    if (matched.length === 0) {
      throw refusal(
        ATLAS_CODES.scopePlanUnknownUnit,
        `Unknown unit to exclude: ${exclusion.unitId}`,
        `the discovery record ${record.runId} holds no unit ${exclusion.unitId}`,
        'Exclude a unit id that appears in the preview plan',
        'nothing was changed: no scope plan was written',
      )
    }
    for (const unit of matched) ownerExclusions.set(unit.id, exclusion.reason)
  }
  for (const included of request.includeUnitIds) {
    if (!allUnits.has(included)) {
      throw refusal(
        ATLAS_CODES.scopePlanUnknownUnit,
        `Unknown unit to include: ${included}`,
        `the discovery record ${record.runId} holds no unit ${included}`,
        'Name a unit id the discovery record proposes in its exclusions or another capability',
        'nothing was changed: no scope plan was written',
      )
    }
    baseRequired.set(included, allUnits.get(included) as DiscoveryUnit)
    // An explicit include overrides an earlier owner exclusion of the same unit.
    ownerExclusions.delete(included)
    ownerExclusions.delete(allUnits.get(included)?.file ?? included)
  }
  const excludedIds = new Set(ownerExclusions.keys())
  const requestedIds = new Set([...baseRequired.keys()].filter((id) => !excludedIds.has(id)))
  if (requestedIds.size === 0) {
    throw refusal(
      ATLAS_CODES.scopePlanEmpty,
      'The scope is empty after exclusions',
      `every requested unit was excluded: ${[...excludedIds].sort().join(', ')}`,
      'Include at least one unit, or adjust the exclusions',
      'nothing was changed: no scope plan was written',
    )
  }
  const closure = closeDependencies(requestedIds, excludedIds, allUnits)
  if (closure.unitIds.size === 0) {
    throw refusal(
      ATLAS_CODES.scopePlanEmpty,
      'The scope includes no resolvable units',
      'the dependency closure of the requested units is empty',
      'Include a unit present in the discovery record',
      'nothing was changed: no scope plan was written',
    )
  }
  const cycleCheck = topological(closure.unitIds, (id) => allUnits.get(id)?.dependsOn ?? [])
  if (cycleCheck.cycle.length > 0) {
    throw refusal(
      ATLAS_CODES.scopePlanCycle,
      `Dependency cycle among: ${cycleCheck.cycle.join(', ')}`,
      'the selected units and their dependencies contain a cycle, so no dependency-resolved order exists',
      'Exclude or replace the cyclic units, or fix the discovery record dependencies, then retry',
      'nothing was changed: no scope plan was written',
    )
  }
  let executionOrder = cycleCheck.order
  if (request.order !== null) {
    const order = request.order
    const closureSet = new Set(closure.unitIds)
    const orderSet = new Set(order)
    const missing = [...closureSet].filter((id) => !orderSet.has(id)).sort()
    const unknown = [...orderSet].filter((id) => !closureSet.has(id)).sort()
    if (
      order.length !== orderSet.size ||
      missing.length > 0 ||
      unknown.length > 0 ||
      order.length !== closureSet.size
    ) {
      throw refusal(
        ATLAS_CODES.scopePlanOrderInvalid,
        'The requested execution order must list every scope unit exactly once',
        `${missing.length > 0 ? `missing ${missing.join(', ')}` : ''}${missing.length > 0 && unknown.length > 0 ? '; ' : ''}${unknown.length > 0 ? `unknown ${unknown.join(', ')}` : ''}${order.length !== orderSet.size ? 'duplicate unit ids' : ''}`,
        'Pass an order containing each unit id in the plan once',
        'nothing was changed: no scope plan was written',
      )
    }
    const position = new Map(order.map((id, index) => [id, index]))
    for (const id of order) {
      for (const dependency of allUnits.get(id)?.dependsOn ?? []) {
        if (!closureSet.has(dependency) || dependency === id) continue
        if ((position.get(dependency) ?? -1) > (position.get(id) ?? -1)) {
          throw refusal(
            ATLAS_CODES.scopePlanOrderInvalid,
            `The requested order puts ${id} before its dependency ${dependency}`,
            `dependency ${dependency} must execute before ${id}`,
            'Reorder the units so every dependency precedes its dependents, or omit the order override',
            'nothing was changed: no scope plan was written',
          )
        }
      }
    }
    executionOrder = [...order]
  }

  // Shared dependency closure: referenced more than once, owned or needed by
  // another capability, or already named shared by the D2 selection.
  const referenceCount = new Map<string, number>()
  for (const id of closure.unitIds) {
    const unit = allUnits.get(id)
    if (unit === undefined) continue
    for (const dependencyId of unit.dependsOn) {
      if (dependencyId === id || requestedIds.has(dependencyId)) continue
      referenceCount.set(dependencyId, (referenceCount.get(dependencyId) ?? 0) + 1)
    }
  }
  const otherCapabilityUnits = capabilityUnitIdsFor(record, allUnits, capability?.id ?? null)
  const selectionShared = new Set(selection?.sharedDependencies ?? [])
  const sharedDependencyUnitIds = closure.transitiveDependencies
    .filter(
      (id) =>
        (referenceCount.get(id) ?? 0) >= 2 ||
        otherCapabilityUnits.has(id) ||
        selectionShared.has(id),
    )
    .sort()

  // Exclusions: base discovery exclusions plus owner exclusions; an included
  // unit's file leaves the exclusion list, and owner exclusions stay named.
  const exclusions = new Map<string, ScopePlanExclusion>()
  const baseExclusions: ScopePlanExclusion[] =
    selection !== null
      ? selection.exclusions.map((entry) => ({ ...entry, source: 'discovery' as const }))
      : []
  if (selection === null) {
    for (const entry of record.unassignedFiles) {
      baseExclusions.push({ ...entry, source: 'discovery' })
    }
    for (const other of record.capabilities) {
      for (const unit of other.units) {
        if (closure.unitIds.has(unit.id)) continue
        baseExclusions.push({
          ref: unit.file,
          reason: `not required by the requested scope and not a dependency (belongs to capability "${other.id}")`,
          source: 'discovery',
        })
      }
    }
    for (const unit of record.supportUnits) {
      if (closure.unitIds.has(unit.id)) continue
      baseExclusions.push({
        ref: unit.file,
        reason: 'support unit not reachable from this scope',
        source: 'discovery',
      })
    }
    for (const capabilityUni of record.capabilities) {
      if (!capabilityUni.units.some((unit) => requestedIds.has(unit.id))) continue
      for (const entry of capabilityUni.exclusions) {
        baseExclusions.push({ ...entry, source: 'discovery' })
      }
    }
  }
  const includedFiles = new Set(
    [...closure.unitIds]
      .map((id) => allUnits.get(id)?.file)
      .filter((file): file is string => file !== undefined),
  )
  const closureFileOrIds = new Set<string>([...includedFiles, ...closure.unitIds])
  for (const entry of baseExclusions) {
    if (closureFileOrIds.has(entry.ref)) continue
    if (!exclusions.has(entry.ref)) exclusions.set(entry.ref, entry)
  }
  for (const [unitId, reason] of [...ownerExclusions.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const unit = allUnits.get(unitId)
    const ref = unit?.file ?? unitId
    if (unit !== undefined) {
      for (const [existingRef, entry] of [...exclusions.entries()]) {
        if (entry.source === 'discovery' && (existingRef === unitId || existingRef === ref)) {
          exclusions.delete(existingRef)
        }
      }
    }
    exclusions.set(ref, { ref, reason, source: 'owner' })
  }
  const exclusionList = [...exclusions.values()].sort(
    (a, b) => a.ref.localeCompare(b.ref) || a.reason.localeCompare(b.reason),
  )

  // Errors and conflicts: unresolved internal dependencies and contradictions
  // block approval and creation. External package dependencies (a package
  // outside the source export, such as a standard library or third-party
  // module) stay listed in unresolvedDependencies for the target-equivalent
  // work but are not a scope conflict: no scope edit can include them.
  // Unsupported-language package imports (for example a Go package generated
  // from .templ files the extractor cannot parse) are the same case and stay
  // visible as extraction gaps on the discovery record. Extraction gaps block
  // complete conformance and Done, not scope approval.
  const unresolvedDependencies = uniqueDependencies([
    ...(selection?.unresolvedDependencies ?? []),
    ...closure.unresolved,
  ])
  const blocksScopeApproval = (dependency: UnresolvedDependency): boolean => {
    if (dependency.kind === 'package') return false
    if (
      dependency.kind === 'module' &&
      dependency.reason.includes('resolves to no source file in the pinned source export')
    ) {
      return false
    }
    return true
  }
  // Every unit the request selected directly (capability selection, explicit
  // unitIds/files and explicit includes) is in baseRequired before
  // exclusions; dependency closure additions are filtered to contradictions
  // that actually name the dependency file.
  const selectedUnitIds = new Set(baseRequired.keys())
  const referencesFile = (contradiction: Contradiction, file: string): boolean =>
    contradiction.claims.some((claim) =>
      claim.evidence.some((pointer) => pointer === file || pointer.startsWith(`${file}:`)),
    )
  const contradictions = uniqueContradictions([
    ...(record.contradictions ?? []),
    ...(capabilityRecord?.contradictions ?? []),
    ...[...closure.unitIds].flatMap((id) => {
      const unit = allUnits.get(id)
      if (unit === undefined) return []
      return selectedUnitIds.has(id)
        ? unit.contradictions
        : unit.contradictions.filter((contradiction) => referencesFile(contradiction, unit.file))
    }),
  ])
  const conflictsById = new Map<string, ScopePlanConflict>()
  const addConflict = (conflict: ScopePlanConflict): void => {
    if (!conflictsById.has(conflict.id)) conflictsById.set(conflict.id, conflict)
  }
  for (const dependency of unresolvedDependencies) {
    if (!blocksScopeApproval(dependency)) continue
    addConflict({
      id: `unresolved:${dependency.kind}:${dependency.ref}`,
      kind: 'unresolved-dependency',
      summary: `unresolved ${dependency.kind} dependency ${dependency.ref}: ${dependency.reason}`,
      refs: [dependency.ref],
    })
  }
  for (const contradiction of contradictions) {
    addConflict({
      id: contradiction.id,
      kind: 'contradiction',
      summary: contradiction.summary,
      refs: uniqueStrings(contradiction.claims.flatMap((claim) => claim.evidence)),
    })
  }
  const excludedDependencyGroups = new Map<string, Set<string>>()
  for (const pair of closure.excludedConflicts) {
    const dependents = excludedDependencyGroups.get(pair.excludedId) ?? new Set<string>()
    dependents.add(pair.includedId)
    excludedDependencyGroups.set(pair.excludedId, dependents)
  }
  for (const [excludedId, dependents] of [...excludedDependencyGroups.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const included = [...dependents].sort()
    addConflict({
      id: `excluded-dependency:${excludedId}`,
      kind: 'excluded-dependency',
      summary: `included unit ${included.join(', ')} depends on excluded unit ${excludedId}`,
      refs: [...included, excludedId],
    })
  }
  const unitsByFile = new Map<string, string[]>()
  for (const id of [...closure.unitIds].sort()) {
    const file = allUnits.get(id)?.file
    if (file === undefined) continue
    const list = unitsByFile.get(file) ?? []
    list.push(id)
    unitsByFile.set(file, list)
  }
  for (const [file, ids] of [...unitsByFile.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (ids.length <= 1) continue
    addConflict({
      id: `conflicting-unit:${file}`,
      kind: 'conflicting-unit',
      summary: `multiple units claim file ${file}: ${ids.join(', ')}`,
      refs: ids,
    })
  }

  // Existing target functionality: exact existing port items (reused on
  // creation) and exact target file paths in the pinned target build.
  const absorptionOptions = absorptionOptionsForRegistry(input.registryDir, input.existingItems)
  const nonSkippedItems = input.existingItems.filter(
    (item) => !isSkippedByEngineRules(item, [], absorptionOptions),
  )
  const targetFileSet = new Set(input.targetFiles.map((file) => file.replace(/\\/g, '/')))
  const existingTargetFunctionality: ExistingTargetFunctionality[] = []
  const existingItemForUnit = new Map<string, PortItem>()
  for (const id of [...closure.unitIds].sort()) {
    const unit = allUnits.get(id)
    if (unit === undefined) continue
    const unitKey = `file:${sourceRepo}:${unit.file}`
    const nodeKey = unit.nodeId !== undefined ? `node:${unit.nodeId}` : null
    const fileNode = fileNodeId(sourceRepo, unit.file)
    const exact = nonSkippedItems
      .filter((item) => item.unitKey === unitKey || (nodeKey !== null && item.unitKey === nodeKey))
      .map((item) => ({
        item,
        matchedKey: item.unitKey === unitKey ? unitKey : (nodeKey as string),
      }))
      .sort((a, b) => a.item.id.localeCompare(b.item.id))
    const exactIds = new Set(exact.map((entry) => entry.item.id))
    if (exact.length > 0) {
      const first = exact[0] as { item: PortItem; matchedKey: string }
      existingItemForUnit.set(id, first.item)
      for (const entry of exact) {
        const functionality: ExistingTargetFunctionality = {
          unitId: id,
          file: unit.file,
          kind: 'port-item',
          ref: entry.item.id,
          summary: `existing item ${entry.item.id} already covers ${entry.matchedKey}`,
        }
        if (
          !existingTargetFunctionality.some(
            (candidate) =>
              candidate.unitId === functionality.unitId &&
              candidate.kind === functionality.kind &&
              candidate.ref === functionality.ref,
          )
        ) {
          existingTargetFunctionality.push(functionality)
        }
      }
      if (exact.length > 1) {
        addConflict({
          id: `existing-item:${id}`,
          kind: 'existing-item',
          summary: `multiple existing items cover unit ${unit.file}: ${exact.map((entry) => entry.item.id).join(', ')}`,
          refs: exact.map((entry) => entry.item.id),
        })
      }
    }
    const overlapping = nonSkippedItems
      .filter(
        (item) =>
          !exactIds.has(item.id) &&
          (item.sourceNodeIds.includes(fileNode) ||
            (unit.nodeId !== undefined && item.sourceNodeIds.includes(unit.nodeId))),
      )
      .sort((a, b) => a.id.localeCompare(b.id))
    for (const item of overlapping) {
      if (
        existingTargetFunctionality.some(
          (candidate) =>
            candidate.unitId === id && candidate.kind === 'port-item' && candidate.ref === item.id,
        )
      ) {
        continue
      }
      existingTargetFunctionality.push({
        unitId: id,
        file: unit.file,
        kind: 'port-item',
        ref: item.id,
        summary: `existing item ${item.id} already traces to ${unit.file}`,
      })
    }
    if (overlapping.length > 0) {
      addConflict({
        id: `existing-item-overlap:${id}`,
        kind: 'existing-item',
        summary: `existing item${overlapping.length === 1 ? '' : 's'} ${overlapping.map((item) => item.id).join(', ')} already overlap unit ${unit.file}`,
        refs: overlapping.map((item) => item.id),
      })
    }
    if (targetFileSet.has(unit.file)) {
      existingTargetFunctionality.push({
        unitId: id,
        file: unit.file,
        kind: 'target-file',
        ref: unit.file,
        summary: `target repository already has a file at ${unit.file}`,
      })
    }
  }
  existingTargetFunctionality.sort(
    (a, b) =>
      a.unitId.localeCompare(b.unitId) ||
      a.kind.localeCompare(b.kind) ||
      a.ref.localeCompare(b.ref),
  )

  const conflicts = [...conflictsById.values()].sort(
    (a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id),
  )
  const blockers = conflicts.map((conflict) => conflict.summary)

  const includedUnitIds = [...requestedIds].sort()
  const dependencyUnitIds = closure.transitiveDependencies
  const units: ScopePlanUnit[] = closure.transitiveDependencies
    .concat(includedUnitIds)
    .filter((id, index, list) => list.indexOf(id) === index)
    .sort()
    .map((id) => {
      const unit = allUnits.get(id) as DiscoveryUnit
      const origin: ScopePlanUnit['origin'] = requestedIds.has(id)
        ? selection?.units.some((entry) => entry.id === id) === true ||
          request.unitIds.includes(id) ||
          request.files.includes(unit.file)
          ? 'selected'
          : 'explicit-include'
        : 'dependency'
      return unitToPlanUnit(unit, origin, existingItemForUnit.get(id)?.id)
    })

  const dependencyEdges = units.reduce((total, unit) => {
    return total + unit.dependsOn.filter((dependency) => closure.unitIds.has(dependency)).length
  }, 0)
  // Topological waves: each unit's wave is one more than its deepest dependency.
  const waveOf = new Map<string, number>()
  for (const id of executionOrder) {
    const dependencies = (allUnits.get(id)?.dependsOn ?? []).filter(
      (dependency) => closure.unitIds.has(dependency) && dependency !== id,
    )
    const wave =
      dependencies.length === 0
        ? 0
        : Math.max(...dependencies.map((dependency) => waveOf.get(dependency) ?? 0)) + 1
    waveOf.set(id, wave)
  }
  const executionWaves = waveOf.size === 0 ? 0 : Math.max(...waveOf.values()) + 1
  const effort = {
    basis: 'measured-structural-counts' as const,
    units: units.length,
    includedUnits: includedUnitIds.length,
    dependencyUnits: dependencyUnitIds.length,
    files: new Set(units.map((unit) => unit.file)).size,
    dependencyEdges,
    executionWaves,
    sharedDependencies: sharedDependencyUnitIds.length,
    transitiveDependencies: closure.transitiveDependencies.length,
    existingTargetUnits: new Set(existingTargetFunctionality.map((entry) => entry.unitId)).size,
    points: request.estimatePoints,
    pointsNote: request.estimateNote,
    disclaimer:
      'Measured from the dependency closure only; no duration, velocity or precision is invented.',
  }

  const firstSourceUnit = units.find((unit) => requestedIds.has(unit.id)) ?? units[0]
  const fallbackTitle =
    capability?.name ??
    (firstSourceUnit === undefined ? 'Requested scope' : `Scope for ${firstSourceUnit.file}`)
  const title = request.title ?? fallbackTitle
  const criteriaRevisions = [...new Set([...existingItemForUnit.values()])]
    .filter((item) => item.criteria !== undefined)
    .map((item) => ({ itemId: item.id, revision: item.criteria?.revision as number }))
    .sort((a, b) => a.itemId.localeCompare(b.itemId))
  const sourceEvidence = uniqueEvidence([
    ...(selection?.sourceEvidence ?? []),
    ...units.flatMap((unit) => allUnits.get(unit.id)?.provenance.evidence ?? []),
    ...(capabilityRecord?.provenance.evidence ?? []),
  ])
  const evidenceRevision = [
    `source:${sourceRepo}@${record.sourceCommit}`,
    `discovery:${record.runId}:${record.inputDigest}`,
    `target:${input.targetRepo ?? '(none)'}@${input.targetBaseline ?? '(unpinned)'}`,
  ].join(';')
  const derivedFrom = {
    kind: capability !== null ? ('capability' as const) : ('explicit' as const),
    capabilityId: capability?.id ?? null,
    capabilityName: capability?.name ?? null,
    requestedUnitIds: [...request.unitIds],
    requestedFiles: [...request.files],
    discoveryRunId: record.runId,
    discoveryInputDigest: record.inputDigest,
    sourceRepo,
    sourceCommit: record.sourceCommit,
    targetRepo: input.targetRepo ?? null,
    targetBaseline: input.targetBaseline ?? null,
    evidenceRevision,
    criteriaRevisions,
    sourceEvidence,
  }
  const planId =
    input.planId ??
    (capability !== null
      ? scopePlanIdForCapability(sourceRepo, capability.id)
      : scopePlanIdForExplicit(sourceRepo, request.unitIds, request.files))
  const contentRaw: ScopePlanContent = {
    planId,
    derivedFrom,
    units,
    includedUnitIds,
    dependencyUnitIds,
    directDependencies: closure.directDependencies,
    transitiveDependencies: closure.transitiveDependencies,
    sharedDependencyUnitIds,
    executionOrder,
    exclusions: exclusionList,
    existingTargetFunctionality,
    conflicts,
    unresolvedDependencies,
    blockers,
    effort,
    metadata: { title, notes: request.notes },
  }
  const content = scopePlanContentSchema.parse(contentRaw)
  const materialFingerprint = scopePlanMaterialFingerprint(content)
  const contentDigest = scopePlanContentDigest(content)
  return { planId, content, request, materialFingerprint, contentDigest }
}

export function defaultAreaForPlan(content: ScopePlanContent): string {
  const first = content.units[0]
  if (first === undefined) return 'scope'
  return content.derivedFrom.capabilityName ?? moduleArea(first.file)
}
