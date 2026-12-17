import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PortItem } from '../../shared/contracts.ts'
import { isProofVerifiedDone } from '../board/derive.ts'
import {
  registryProofAssessment,
  registryProofContextForItems,
} from '../board/registry-blockers.ts'
import { criteriaGate } from '../criteria/gate.ts'
import { isValidationSimulationItem } from '../registry/items.ts'
import { deriveStatus, isSkippedByEngineRules } from '../status/engine.ts'

/**
 * Queue order and readiness (ticket #71), as pure rules over the registry
 * items. Order: dependencies first, then the Tier 0 capability section
 * (the item `area`), then the item id. Readiness: the criteria gate
 * passes and every dependency is done or absent. The two blocker kinds
 * stay distinct in every answer, so a reader can tell a gate refusal from
 * a dependency refusal without guessing.
 */

export type QueueBlockerKind = 'criteria-gate' | 'dependency'

export interface QueueBlocker {
  kind: QueueBlockerKind
  message: string
  /** The blocking dependency item id, for dependency blockers only. */
  dependencyId?: string | undefined
}

function compareItems(a: PortItem, b: PortItem): number {
  if (a.area !== b.area) return a.area < b.area ? -1 : 1
  if (a.id !== b.id) return a.id < b.id ? -1 : 1
  return 0
}

/**
 * The queued item ids in queue order. Kahn's algorithm over the
 * dependencies that are themselves queued, always taking the ready root
 * with the smallest (area, id). A dependency cycle cannot stall the
 * queue: its remaining items follow in (area, id) order, and readiness
 * still names each cyclic dependency as not done.
 */
export function orderQueuedItems(items: readonly PortItem[]): string[] {
  const queued = new Map(items.map((item) => [item.id, item]))
  const pendingDeps = new Map<string, Set<string>>()
  for (const item of items) {
    const deps = new Set((item.dependsOn ?? []).filter((dep) => dep !== item.id && queued.has(dep)))
    pendingDeps.set(item.id, deps)
  }
  const order: string[] = []
  const remaining = new Set(queued.keys())
  while (remaining.size > 0) {
    const ready = [...remaining]
      .map((id) => queued.get(id) as PortItem)
      .filter((item) => pendingDeps.get(item.id)?.size === 0)
      .sort(compareItems)
    if (ready.length === 0) {
      // Cycle: emit the rest in (area, id) order so nothing is dropped.
      const rest = [...remaining].map((id) => queued.get(id) as PortItem).sort(compareItems)
      for (const item of rest) order.push(item.id)
      break
    }
    const next = ready[0] as PortItem
    order.push(next.id)
    remaining.delete(next.id)
    for (const deps of pendingDeps.values()) deps.delete(next.id)
  }
  return order
}

/**
 * Satisfied for queue purposes: board-Done by complete proof and owner
 * confirmation (a bare verified override does not count), or skipped by the
 * engine rules (replaced parity, decision references, or a not-planned
 * issue, respecting full-link precedence), which never holds a queue back.
 */
function absorptionOptions(
  items: readonly PortItem[],
  registryDir?: string,
): {
  absorptionItems: readonly PortItem[]
  registryProofBlockersById?: Map<string, string[]>
  trustedLegacyQualificationById?: Set<string>
  ownerIdentityId?: string
} {
  if (registryDir === undefined) return { absorptionItems: items }
  const context = registryProofContextForItems(registryDir, items, {
    validationForItem: (entry) => isValidationSimulationItem(registryDir, entry),
  })
  return {
    absorptionItems: items,
    registryProofBlockersById: context.registryProofBlockersById,
    trustedLegacyQualificationById: context.trustedLegacyQualificationById,
    ownerIdentityId: context.ownerIdentityId,
  }
}

/**
 * True when the validation simulation recorded a successful promotion for
 * the item, meaning its promotion commit is in the accumulated validation
 * tree pointer before any dependent item ports on top of it.
 */
function validationPromotionRecorded(registryDir: string, itemId: string): boolean {
  const path = join(registryDir, 'events.jsonl')
  if (!existsSync(path)) return false
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return false
  }
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const parsed = JSON.parse(line) as {
        kind?: unknown
        subjectId?: unknown
        validationOnly?: unknown
      }
      if (
        parsed.kind === 'porting.promoted' &&
        parsed.subjectId === itemId &&
        parsed.validationOnly === true
      ) {
        return true
      }
    } catch {
      // Ignore malformed history lines; the proof and event log remain authoritative.
    }
  }
  return false
}

/**
 * Validation simulation dependency readiness (ticket #214): an isolated
 * validation workspace ports a capability's items one at a time while
 * independent acceptance evidence is authored later. A dependency is
 * satisfied for queue ordering only when its validation-only machine proof
 * passed every behaviour check and its validation promotion has been
 * recorded, so the accumulated validation tree pointer includes its code
 * before any dependent item ports. Production workspaces ignore
 * validation-only items and keep the full done-or-skipped rule unchanged.
 */
function validationImplementationProved(item: PortItem, registryDir?: string): boolean {
  if (registryDir === undefined || !isValidationSimulationItem(registryDir, item)) return false
  const proof = item.proof
  return (
    proof?.validationOnly === true &&
    proof.behaviourChecks.length > 0 &&
    proof.behaviourChecks.every((check) => check.result === 'passed') &&
    validationPromotionRecorded(registryDir, item.id)
  )
}

function isDependencySatisfied(
  item: PortItem,
  registryDir?: string,
  items: readonly PortItem[] = [item],
): boolean {
  const validation = registryDir !== undefined && isValidationSimulationItem(registryDir, item)
  return (
    isProofVerifiedDone(item, registryDir) ||
    validationImplementationProved(item, registryDir) ||
    isSkippedByEngineRules(item, [], {
      ...absorptionOptions(items, registryDir),
      validation,
    })
  )
}

/**
 * Every reason an item is not ready, gate blockers first, then dependency
 * blockers in the order the item names them. A dependency absent from the
 * registry counts as satisfied (done-or-absent); a dependency present but
 * not done blocks, naming the item and its derived status.
 */
export function queueBlockers(
  item: PortItem,
  itemsById: ReadonlyMap<string, PortItem>,
  registryDir?: string,
): QueueBlocker[] {
  const blockers: QueueBlocker[] = []
  const allItems = [...itemsById.values()]
  const validation = registryDir !== undefined && isValidationSimulationItem(registryDir, item)
  for (const message of criteriaGate(item.criteria, { validation }).blockers) {
    blockers.push({ kind: 'criteria-gate', message })
  }
  for (const dependencyId of item.dependsOn ?? []) {
    const dependency = itemsById.get(dependencyId)
    if (dependency === undefined) continue
    if (isDependencySatisfied(dependency, registryDir, allItems)) continue
    const dependencyValidation =
      registryDir !== undefined && isValidationSimulationItem(registryDir, dependency)
    const assessment =
      registryDir === undefined
        ? {
            blockers:
              dependency.proof === undefined
                ? []
                : ['proof qualification requires the workspace qualification record'],
            trustedLegacyQualification: false,
          }
        : registryProofAssessment(registryDir, dependency, { validation: dependencyValidation })
    const { status } = deriveStatus(dependency, [], assessment.blockers, {
      trustedLegacyQualification: assessment.trustedLegacyQualification,
      validation: dependencyValidation,
      ...absorptionOptions(allItems, registryDir),
    })
    const proofBlockersText =
      dependency.proof === undefined
        ? ''
        : ` (${assessment.blockers.join('; ') || 'proof incomplete'})`
    blockers.push({
      kind: 'dependency',
      dependencyId,
      message:
        status === 'verified'
          ? `dependency ${dependencyId} is not done (verified override without complete proof)`
          : `dependency ${dependencyId} is not done (${status})${proofBlockersText}`,
    })
  }
  return blockers
}

export function isQueueReady(
  item: PortItem,
  itemsById: ReadonlyMap<string, PortItem>,
  registryDir?: string,
): boolean {
  return queueBlockers(item, itemsById, registryDir).length === 0
}
