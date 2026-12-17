import type { ProofRecord } from '../../shared/contracts.ts'
import { suiteOnDiskBlockers } from '../acceptance/suites.ts'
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
): RegistryProofAssessment {
  if (item.proof === undefined) {
    return { blockers: [], trustedLegacyQualification: false }
  }
  const blockers = [
    ...proofQualificationBlockers(registryDir, item.id, item.proof),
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
): string[] {
  return registryProofAssessment(registryDir, item).blockers
}
