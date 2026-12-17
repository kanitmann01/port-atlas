import type { GateRecord } from './contracts.ts'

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

/** True when a record carries a validation-only marker directly or in gateRecord. */
export function isValidationOnlyAttribution(
  record: { validationOnly?: boolean | undefined; gateRecord?: GateRecord | undefined } | undefined,
): boolean {
  if (record === undefined) return false
  return record.validationOnly === true || gateRecordIsValidationOnly(record.gateRecord)
}
