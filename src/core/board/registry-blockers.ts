import type { PortItem, ProofRecord } from '../../shared/contracts.ts'
import { suiteOnDiskBlockers } from '../acceptance/suites.ts'
import { loadIdentityStore } from '../identity/store.ts'
import { proofQualificationBlockers } from './qualification.ts'

export interface RegistryProofAssessment {
  blockers: string[]
  /** True only when a signed legacy migration entry is valid for this exact proof. */
  trustedLegacyQualification: boolean
}

/** All registry-aware proof blockers plus whether legacy trust is authenticated. */
export function registryProofAssessment(
  registryDir: string,
  item: { id: string; proof?: ProofRecord | undefined },
  options: { validation?: boolean | undefined } = {},
): RegistryProofAssessment {
  if (item.proof === undefined) {
    return { blockers: [], trustedLegacyQualification: false }
  }
  const validation = options.validation === true
  const blockers = [
    ...(validation ? [] : proofQualificationBlockers(registryDir, item.id, item.proof)),
    ...(item.proof.independentAcceptance === undefined
      ? []
      : suiteOnDiskBlockers(registryDir, item.proof.independentAcceptance)),
  ]
  const trustedLegacyQualification =
    blockers.length === 0 &&
    item.proof.qualification?.policy === 'legacy-trusted-migration' &&
    item.proof.qualification.writtenBy === 'migration'
  return { blockers, trustedLegacyQualification }
}

/** All registry-aware proof blockers: qualification journal plus on-disk suite integrity. */
export function registryProofBlockers(
  registryDir: string,
  item: { id: string; proof?: ProofRecord | undefined },
  options: { validation?: boolean | undefined } = {},
): string[] {
  return registryProofAssessment(registryDir, item, options).blockers
}

/** Per-item registry proof blockers and authenticated legacy trust flags for absorption revalidation. */
export function registryProofContextForItems(
  registryDir: string,
  items: readonly PortItem[],
  options: {
    validation?: boolean | undefined
    validationForItem?: ((item: PortItem) => boolean) | undefined
  } = {},
): {
  registryProofBlockersById: Map<string, string[]>
  trustedLegacyQualificationById: Set<string>
  ownerIdentityId: string
} {
  const registryProofBlockersById = new Map<string, string[]>()
  const trustedLegacyQualificationById = new Set<string>()
  for (const item of items) {
    if (item.proof === undefined) continue
    const validation = options.validationForItem?.(item) ?? options.validation
    const assessment = registryProofAssessment(registryDir, item, { validation })
    if (assessment.blockers.length > 0) {
      registryProofBlockersById.set(item.id, assessment.blockers)
    }
    if (assessment.trustedLegacyQualification) trustedLegacyQualificationById.add(item.id)
  }
  const ownerIdentityId = loadIdentityStore(registryDir).ownerIdentityId
  return { registryProofBlockersById, trustedLegacyQualificationById, ownerIdentityId }
}

/** Full registry-backed absorption revalidation context for every derive/skip/coverage surface. */
export function absorptionOptionsForRegistry(
  registryDir: string,
  items: readonly PortItem[],
  options: {
    validation?: boolean | undefined
    validationForItem?: ((item: PortItem) => boolean) | undefined
  } = {},
): {
  absorptionItems: readonly PortItem[]
  registryProofBlockersById: Map<string, string[]>
  trustedLegacyQualificationById: Set<string>
  ownerIdentityId: string
} {
  return {
    absorptionItems: items,
    ...registryProofContextForItems(registryDir, items, options),
  }
}
