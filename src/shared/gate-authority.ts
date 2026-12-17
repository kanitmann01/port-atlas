import type { GateRecord } from './contracts.ts'

/** D38 gate-record action scope for genuine-inapplicability approval (ticket #211). */
export const INAPPLICABILITY_APPROVAL_ACTION = 'inapplicability.approve'

/** True when an approval record came from a validation-only simulation or validation identity. */
export function gateRecordIsValidationOnly(record: GateRecord | undefined): boolean {
  return record?.validationOnly === true || record?.identityKind === 'validation'
}

/**
 * Why a stored gate approval does not qualify a record for production owner
 * authorization, or undefined when it does. Legacy records without gateRecord
 * return undefined and stay valid.
 */
export function gateRecordRefusalReason(
  record: GateRecord | undefined,
  subject: string,
): string | undefined {
  if (record === undefined) return undefined
  if (gateRecordIsValidationOnly(record)) {
    return `${subject} is validation-only and is not production owner authorization`
  }
  if (record.identityKind !== 'owner') {
    return `${subject} was recorded by ${record.identityKind} identity ${record.identityId}, not the human owner`
  }
  return undefined
}

/**
 * Why a genuine-inapplicability approval is not a valid production owner
 * decision, or undefined when it is. Unlike legacy exceptions, this approval
 * was introduced with ticket #211 and has no pre-gateRecord historical shape:
 * every approver must carry a D38 gate record with the
 * `inapplicability.approve` action, direct owner identity and no delegated or
 * validation-only status.
 */
export function inapplicabilityApprovalRefusal(entry: {
  approver?: string | undefined
  gateRecord?: GateRecord | undefined
}): string | undefined {
  if (entry.approver === undefined) return 'inapplicability approval has no approver'
  const record = entry.gateRecord
  if (record === undefined) {
    return 'inapplicability approval has no D38 gate record'
  }
  const refusal = gateRecordRefusalReason(record, 'inapplicability approval')
  if (refusal !== undefined) return refusal
  if (record.action !== INAPPLICABILITY_APPROVAL_ACTION) {
    return `inapplicability approval gate record action is ${record.action ?? '(missing)'}, not ${INAPPLICABILITY_APPROVAL_ACTION}`
  }
  if (record.delegatedAuthority !== undefined && record.delegatedAuthority !== null) {
    return 'inapplicability approval was recorded under delegated authority, not direct owner authority'
  }
  return undefined
}

/** Whether a record carries a validation-only marker directly or in gateRecord. */
export function isValidationOnlyAttribution(
  record: { validationOnly?: boolean | undefined; gateRecord?: GateRecord | undefined } | undefined,
): boolean {
  if (record === undefined) return false
  return record.validationOnly === true || gateRecordIsValidationOnly(record.gateRecord)
}

/** D38 gate-record action scopes for absorption provenance and disposal (ticket #201). */
export const ABSORPTION_RECORD_ACTION = 'absorption.record'
export const ABSORPTION_DISPOSE_ACTION = 'absorption.dispose'

export function absorptionDelegatedAuthority(
  record: import('./contracts.ts').GateRecord | undefined,
): string | undefined {
  if (record === undefined) return undefined
  if (record.delegatedAuthority !== undefined && record.delegatedAuthority !== null) {
    return record.delegatedAuthority
  }
  return undefined
}

export function absorptionGateRefusalReason(
  record: import('./contracts.ts').GateRecord | undefined,
  action: string,
  subject: string,
): string | undefined {
  if (record === undefined) return `${subject} has no D38 gate record`
  const refusal = gateRecordRefusalReason(record, subject)
  if (refusal !== undefined) return refusal
  if (record.workspaceClassification === 'validation') {
    return `${subject} was recorded in a validation-classified workspace, not production owner authority`
  }
  if (absorptionDelegatedAuthority(record) !== undefined) {
    return `${subject} was recorded under delegated authority, not direct owner authority`
  }
  if (record.action !== action) {
    return `${subject} gate record action is ${record.action ?? '(missing)'}, not ${action}`
  }
  return undefined
}
