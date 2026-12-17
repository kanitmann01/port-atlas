import type { ProofRecord } from '../../shared/contracts.ts'
import { suiteOnDiskBlockers } from '../acceptance/suites.ts'
import { proofQualificationBlockers } from './qualification.ts'

/** All registry-aware proof blockers: qualification journal plus on-disk suite integrity. */
export function registryProofBlockers(
  registryDir: string,
  item: { id: string; proof?: ProofRecord | undefined },
): string[] {
  if (item.proof === undefined) return []
  return [
    ...proofQualificationBlockers(registryDir, item.id, item.proof),
    ...(item.proof.independentAcceptance === undefined
      ? []
      : suiteOnDiskBlockers(registryDir, item.proof.independentAcceptance)),
  ]
}
