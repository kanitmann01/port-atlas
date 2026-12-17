import type { GateRecord } from '../shared/contracts.ts'

/** A valid D38 production owner gate record for genuine-inapplicability approval tests. */
export function ownerInapplicabilityGateRecord(overrides: Partial<GateRecord> = {}): GateRecord {
  return {
    identityId: 'owner',
    identityKind: 'owner',
    at: '2026-12-13T00:00:00.000Z',
    action: 'inapplicability.approve',
    decision: 'inapplicability approved',
    workspaceClassification: 'production',
    ...overrides,
  }
}
