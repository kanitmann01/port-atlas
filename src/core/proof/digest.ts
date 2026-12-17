import { createHash } from 'node:crypto'
import type { ProofRecord } from '../../shared/contracts.ts'

/**
 * The proof digest (decision D30, ticket #95): a SHA-256 hex digest over the
 * canonical JSON of a proof record. Canonical JSON is deterministic: object
 * keys sorted lexicographically at every depth, array order preserved (order
 * is part of the record), no whitespace, undefined object fields omitted,
 * primitives encoded as JSON.stringify encodes them. The digest is computed
 * server side from the stored proof by the item read route, its only issuer;
 * it is never accepted from a client in this ticket.
 *
 * Excluded from the hashed record are the owner approval fields, because
 * they are outputs of the gate actions themselves: `ownerConfirmation` (the
 * owner's final confirmation), `approver` on each exception, and
 * `breachApprover` on leanness. Excluding them keeps a just-read digest
 * valid across the owner's own approvals, while any changed behaviour
 * check, tier outcome, exception content or leanness figure changes it.
 */
const OWNER_APPROVAL_FIELDS: ReadonlySet<string> = new Set([
  'ownerConfirmation',
  'approver',
  'breachApprover',
  'gateRecord',
])

function withoutOwnerApprovals(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => withoutOwnerApprovals(entry))
  if (typeof value === 'object' && value !== null) {
    const stripped: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (OWNER_APPROVAL_FIELDS.has(key)) continue
      stripped[key] = withoutOwnerApprovals(entry)
    }
    return stripped
  }
  return value
}

/** Canonical JSON: sorted object keys, array order preserved, no whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`
  if (typeof value === 'object') {
    const parts: string[] = []
    for (const key of Object.keys(value).sort()) {
      const entry = (value as Record<string, unknown>)[key]
      if (entry === undefined) continue
      parts.push(`${JSON.stringify(key)}:${canonicalJson(entry)}`)
    }
    return `{${parts.join(',')}}`
  }
  return JSON.stringify(value)
}

/** The canonical JSON of a proof record with the owner approval fields removed. */
export function canonicalProofJson(proof: ProofRecord): string {
  return canonicalJson(withoutOwnerApprovals(proof))
}

/** SHA-256 hex over {@link canonicalProofJson}. */
export function proofDigest(proof: ProofRecord): string {
  return createHash('sha256').update(canonicalProofJson(proof), 'utf8').digest('hex')
}
