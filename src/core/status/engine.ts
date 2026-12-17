import {
  type PortItem,
  type ProofRecord,
  proofQualificationSchema,
  type TicketFacts,
  type TicketKind,
} from '../../shared/contracts.ts'
import {
  gateRecordIsValidationOnly,
  gateRecordRefusalReason,
  inapplicabilityApprovalRefusal,
  isValidationOnlyAttribution,
} from '../../shared/gate-authority.ts'
import { canonicalJson, type Json } from '../../shared/json.ts'
import { sha256Hex } from '../../shared/sha256.ts'
import type { ProofTier, Status } from '../../shared/vocab.ts'
import {
  inapplicabilitySupportIssue,
  isLegacyExtractionGapException,
  PROOF_TIER_LABELS,
  PROOF_TIERS,
  STATUSES,
} from '../../shared/vocab.ts'
import { absorptionStateFor } from '../absorption/rules.ts'

/*
 * Status rules, first match wins. Later agents should cite these numbers.
 * A stored legacy status override (ticket #16) derives nothing: it is shown
 * labelled only and never creates Done or moves a board column.
 *
 *  1. Skipped: item parity is `replaced` (always), or decisionRefs is non-empty,
 *     or a linked issue was closed as `not_planned`. The last two apply only
 *     when no link has parity `full`.
 *  2. Typed proof record present (see proofBlockers): with no blockers the
 *     item is verified, the only proof-driven Done state; with blockers it
 *     stays in review and the reason names them. Free-text verification no
 *     longer exists, and North Star evidence never satisfies proof.
 *  3. Any linked pull request open: inreview.
 *  4. Any linked issue open: inport when at least one open linked issue carries
 *     a start signal (`ready-for-agent` or `ready-for-human`), else planned.
 *  5. At least one linked ticket and none open: ported when some link has parity
 *     `full`, otherwise missing. Ported is progress, not done.
 *  6. No linked ticket: ported when some link has parity `full`; otherwise
 *     unassessed when reviewedAt is absent and links is empty; otherwise missing.
 */

/** Labels that say an open issue is ready to be worked on. */
export const START_SIGNAL_LABELS = ['ready-for-agent', 'ready-for-human'] as const

export interface StatusResult {
  status: Status
  reason: string
}

interface LinkedTicket {
  number: number
  kind: TicketKind
  state: 'open' | 'closed' | 'merged'
  stateReason?: 'completed' | 'not_planned'
  labels: readonly string[]
}

function ticketName(ticket: LinkedTicket): string {
  return `${ticket.kind === 'pr' ? 'Pull request' : 'Issue'} #${ticket.number}`
}

function startSignal(ticket: LinkedTicket): string | undefined {
  return ticket.labels.find((label) => (START_SIGNAL_LABELS as readonly string[]).includes(label))
}

/**
 * Evidence pointers into the target's North Star documents measure the
 * target's future goals, not fidelity to the source, so they never count
 * as proof (decision D12).
 */
function isNorthStarEvidence(evidence: string): boolean {
  return evidence
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .includes('north-star')
}

function acceptanceSha256(value: unknown): string {
  return sha256Hex(canonicalJson(value as Json))
}

function sameCanonical(left: unknown, right: unknown): boolean {
  return canonicalJson(left as Json) === canonicalJson(right as Json)
}

/**
 * Independent acceptance blockers (D46): implementation behaviour checks and
 * verifier-owned acceptance evidence are distinct and both must pass. New
 * proofs carrying the authoritative implementation binding block when
 * independent acceptance evidence is missing; historical proofs without that
 * binding stay readable and unchanged. When evidence exists it must be
 * attributed to a verifier identity, pass every bound case, match its own
 * suite manifest and hashes, target the proof-bound implementation revision
 * and validation configuration, cover approved criteria explicitly, and
 * disclose inferred reference provenance honestly.
 */
export interface ProofTrustOptions {
  /** Set only after registryProofAssessment authenticated a signed legacy migration. */
  trustedLegacyQualification?: boolean | undefined
  /** All registry items, so absorption provenance can be revalidated. */
  absorptionItems?: readonly PortItem[] | undefined
  /** Registry proof blockers keyed by item id for absorbing-item proof validation. */
  registryProofBlockersById?: ReadonlyMap<string, readonly string[]> | undefined
  /** Item ids whose signed legacy migration qualification was authenticated. */
  trustedLegacyQualificationById?: ReadonlySet<string> | undefined
  /** Current owner identity id, cross-checked against stored absorption gate records. */
  ownerIdentityId?: string | undefined
  /**
   * Evaluate an isolated validation-only item in a validation-classified
   * workspace. Validation-only proof, approvals and evidence are accepted for
   * simulation; production views never set this flag and keep blocking them.
   */
  validation?: boolean | undefined
}

function independentAcceptanceBlockers(
  proof: ProofRecord,
  item?: PortItem,
  options?: ProofTrustOptions,
): string[] {
  const blockers: string[] = []
  const validation = options?.validation === true
  const qualification = proof.qualification
  if (!validation) {
    if (qualification === undefined) {
      blockers.push('proof record has no product-written qualification and cannot qualify for Done')
      return blockers
    }
    const parsedQualification = proofQualificationSchema.safeParse(qualification)
    if (!parsedQualification.success) {
      blockers.push('proof qualification marker is not valid')
      return blockers
    }
    if (parsedQualification.data.policy === 'legacy-trusted-migration') {
      if (options?.trustedLegacyQualification === true) return blockers
      blockers.push(
        'legacy-trusted-migration qualification is not verified against the workspace proof qualification record',
      )
      return blockers
    }
  }
  const evidence = proof.independentAcceptance
  if (proof.authoritativeValidation === undefined) {
    blockers.push('implementation validation binding is missing')
  }
  if (evidence === undefined) {
    blockers.push('independent acceptance evidence is missing')
    return blockers
  }
  if (evidence.validationOnly === true && !validation) {
    blockers.push(
      'independent acceptance evidence is validation-only and is not production evidence',
    )
  }
  if (
    evidence.verifier.identityKind !== 'verifier' ||
    evidence.verifier.gateRecord.identityKind !== 'verifier' ||
    evidence.verifier.gateRecord.identityId !== evidence.verifier.identityId ||
    (evidence.verifier.gateRecord.validationOnly === true && !validation)
  ) {
    blockers.push(
      `independent acceptance evidence is not attributed to a verifier identity (recorded ${evidence.verifier.identityId})`,
    )
  }
  const manifest = evidence.suite.manifest
  if (manifest.authoredBy.identityKind !== 'verifier') {
    blockers.push(
      `acceptance suite ${manifest.suiteId} v${manifest.version} was not authored by a verifier identity`,
    )
  }
  if (evidence.suite.suiteId !== manifest.suiteId || evidence.suite.version !== manifest.version) {
    blockers.push(
      `independent acceptance suite binding does not match its manifest (${evidence.suite.suiteId} v${evidence.suite.version})`,
    )
  }
  if (acceptanceSha256(manifest) !== evidence.suite.manifestDigest) {
    blockers.push(
      `acceptance suite ${manifest.suiteId} v${manifest.version} manifest hash does not match its contents`,
    )
  }
  const manifestCases = new Map(manifest.cases.map((entry) => [entry.id, entry]))
  const resultCases = new Map(evidence.results.cases.map((entry) => [entry.caseId, entry]))
  for (const testCase of manifest.cases) {
    const result = resultCases.get(testCase.id)
    if (result === undefined) {
      blockers.push(
        `acceptance suite ${manifest.suiteId} v${manifest.version} case ${testCase.id} was not executed`,
      )
      continue
    }
    if (
      result.kind !== testCase.kind ||
      !sameCanonical(result.criterionRefs, testCase.criterionRefs) ||
      !sameCanonical(result.command, testCase.command) ||
      result.expectedExitCode !== (testCase.expectedExitCode ?? 0) ||
      !sameCanonical(result.reference, testCase.reference)
    ) {
      blockers.push(
        `independent acceptance case ${testCase.id} result does not match suite ${manifest.suiteId} v${manifest.version}`,
      )
    }
  }
  for (const result of evidence.results.cases) {
    if (!manifestCases.has(result.caseId)) {
      blockers.push(
        `independent acceptance result names case ${result.caseId}, which is not in suite ${manifest.suiteId} v${manifest.version}`,
      )
    }
  }
  if (evidence.results.outcome !== 'passed') {
    const detail =
      evidence.results.failureReasons.length > 0
        ? evidence.results.failureReasons.join('; ')
        : 'one or more cases failed'
    blockers.push(`independent acceptance evidence failed: ${detail}`)
  }
  for (const result of evidence.results.cases) {
    if (result.outcome === 'failed') {
      blockers.push(
        `independent acceptance case "${result.caseId}" failed${result.failReasons.length === 0 ? '' : `: ${result.failReasons.join('; ')}`}`,
      )
    }
    if (result.exitCode !== result.expectedExitCode) {
      blockers.push(
        `independent acceptance case "${result.caseId}" exited ${result.exitCode}, expected ${result.expectedExitCode}`,
      )
    }
    if (result.reference !== undefined && result.outputMatchedReference !== true) {
      blockers.push(
        `independent acceptance case "${result.caseId}" output did not match its reference fixture`,
      )
    }
  }
  if (
    evidence.results.outcome === 'passed' &&
    (evidence.results.failureReasons.length > 0 ||
      evidence.results.cases.some((entry) => entry.outcome !== 'passed'))
  ) {
    blockers.push('independent acceptance evidence claims passed with failing results')
  }

  const allReferences = [
    ...evidence.referenceProvenance,
    ...evidence.results.cases.flatMap((entry) =>
      entry.reference === undefined
        ? []
        : [
            {
              id: entry.caseId,
              provenance: entry.reference.provenance,
              equivalenceClaim: entry.reference.equivalenceClaim,
            },
          ],
    ),
  ]
  const inferredReferences = allReferences.filter(
    (entry) => entry.provenance === 'inferred-from-specification',
  )
  if (inferredReferences.length > 0 && evidence.sourceEquivalence === 'observed-from-source') {
    blockers.push(
      'independent acceptance evidence claims observed source equivalence while reference outputs were inferred from the specification',
    )
  }
  if (
    inferredReferences.some(
      (entry) => entry.equivalenceClaim === 'independently-observed-from-source',
    )
  ) {
    blockers.push('an inferred reference fixture claims independently observed source equivalence')
  }
  const pinnedPointers = new Set(evidence.sourceEvidence.map((entry) => entry.pointer))
  const sourceBoundReferences = [
    ...evidence.referenceProvenance,
    ...evidence.results.cases.flatMap((entry) =>
      entry.reference === undefined
        ? []
        : [
            {
              id: entry.caseId,
              provenance: entry.reference.provenance,
              equivalenceClaim: entry.reference.equivalenceClaim,
              sourceEvidence: entry.reference.sourceEvidence,
            },
          ],
    ),
  ]
  for (const reference of sourceBoundReferences) {
    if (reference.sourceEvidence !== undefined && !pinnedPointers.has(reference.sourceEvidence)) {
      blockers.push(
        `independent acceptance reference ${reference.id} names unbound source evidence ${reference.sourceEvidence}`,
      )
    }
    if (
      (reference.provenance === 'observed-from-source' ||
        reference.equivalenceClaim === 'independently-observed-from-source') &&
      (reference.sourceEvidence === undefined || !pinnedPointers.has(reference.sourceEvidence))
    ) {
      blockers.push(
        `independent acceptance reference ${reference.id} claims observed source evidence without a verified pinned binding`,
      )
    }
  }

  const configuredDigest = acceptanceSha256(evidence.validationConfig.config)
  if (configuredDigest !== evidence.validationConfig.digest) {
    blockers.push(
      'independent acceptance validation configuration digest does not match its contents',
    )
  }
  const sourceDigest = acceptanceSha256(evidence.sourceEvidence)
  if (
    sourceDigest !== evidence.sourceEvidenceDigest ||
    sourceDigest !== evidence.specification.sourceEvidenceDigest
  ) {
    blockers.push('independent acceptance pinned source evidence digest does not match its entries')
  }

  if (proof.authoritativeValidation !== undefined) {
    const authoritative = proof.authoritativeValidation
    const implementation = authoritative.implementationRevision
    if (
      evidence.target.portingRunId !== implementation.portingRunId ||
      evidence.target.branch !== implementation.branch ||
      evidence.target.baseCommit !== implementation.baseCommit ||
      evidence.target.headCommit !== implementation.headCommit ||
      evidence.target.treeHash !== implementation.treeHash
    ) {
      blockers.push(
        'independent acceptance evidence is not bound to the proof-bound target implementation revision',
      )
    }
    if (
      evidence.validationConfig.digest !== authoritative.configDigest ||
      !sameCanonical(evidence.validationConfig.config, authoritative.config)
    ) {
      blockers.push(
        'independent acceptance evidence is bound to a different validation configuration than the proof',
      )
    }
  }

  for (const coverage of evidence.criterionCoverage) {
    const scopeItem = evidence.scope.items.find((entry) => entry.itemId === coverage.itemId)
    if (scopeItem === undefined) {
      blockers.push(
        `independent acceptance coverage names ${coverage.itemId}, which is outside the approved scope`,
      )
      continue
    }
    if (coverage.criteriaRevision !== scopeItem.criteriaRevision) {
      blockers.push(
        `independent acceptance coverage for ${coverage.itemId}:${coverage.criterionId} targets criteria revision ${coverage.criteriaRevision}, not approved revision ${scopeItem.criteriaRevision}`,
      )
    }
    if (!coverage.covered || coverage.caseIds.length === 0) {
      blockers.push(
        `independent acceptance evidence does not cover criterion "${coverage.criterionId}" on ${coverage.itemId}`,
      )
    }
    for (const caseId of coverage.caseIds) {
      const resultCase = resultCases.get(caseId)
      if (resultCase === undefined) {
        blockers.push(
          `independent acceptance coverage for ${coverage.itemId}:${coverage.criterionId} names unexecuted case ${caseId}`,
        )
      } else if (
        !resultCase.criterionRefs.some(
          (ref) => ref.itemId === coverage.itemId && ref.criterionId === coverage.criterionId,
        )
      ) {
        blockers.push(
          `independent acceptance coverage for ${coverage.itemId}:${coverage.criterionId} names case ${caseId}, which does not trace that criterion`,
        )
      }
    }
  }

  if (item !== undefined) {
    const currentRevision = item.criteria?.revision ?? 0
    if (evidence.criteriaRevision !== currentRevision) {
      blockers.push(
        `independent acceptance evidence is stale: bound to criteria revision ${evidence.criteriaRevision}, current revision is ${currentRevision}`,
      )
    }
    if (evidence.specification.criteriaRevision !== currentRevision) {
      blockers.push(
        `independent acceptance evidence is stale: frozen specification targets criteria revision ${evidence.specification.criteriaRevision}, current revision is ${currentRevision}`,
      )
    }
    const scopeItem = evidence.scope.items.find((entry) => entry.itemId === item.id)
    if (scopeItem === undefined) {
      blockers.push(
        `independent acceptance evidence scope does not include ${item.id} (approved scope: ${evidence.scope.items.map((entry) => entry.itemId).join(', ')})`,
      )
    } else if (scopeItem.criteriaRevision !== currentRevision) {
      blockers.push(
        `independent acceptance evidence scope targets criteria revision ${scopeItem.criteriaRevision} for ${item.id}, current revision is ${currentRevision}`,
      )
    }
    const approvedCriteria = item.criteria?.entries ?? []
    for (const criterion of approvedCriteria) {
      const coverage = evidence.criterionCoverage.find(
        (entry) => entry.itemId === item.id && entry.criterionId === criterion.id,
      )
      if (coverage === undefined || !coverage.covered || coverage.caseIds.length === 0) {
        blockers.push(
          `independent acceptance evidence does not cover approved criterion "${criterion.id}" on ${item.id}`,
        )
      } else if (coverage.criteriaRevision !== currentRevision) {
        blockers.push(
          `independent acceptance coverage for approved criterion "${criterion.id}" is stale (revision ${coverage.criteriaRevision}, current ${currentRevision})`,
        )
      }
    }
    const approvedIds = new Set(approvedCriteria.map((entry) => entry.id))
    for (const coverage of evidence.criterionCoverage.filter((entry) => entry.itemId === item.id)) {
      if (!approvedIds.has(coverage.criterionId)) {
        blockers.push(
          `independent acceptance evidence names criterion "${coverage.criterionId}", which is not in the current approved criteria revision ${currentRevision}`,
        )
      }
    }
  }
  return blockers
}

/**
 * Every reason a proof record is not yet done, in the order a reader meets
 * them: behaviour checks, tier conformance, exceptions, leanness, then the
 * owner's separate confirmation. An empty list means the record proves done.
 */
function productionTiers(proof: ProofRecord): ProofRecord['tiers'] {
  return proof.tiers.filter((entry) => !isValidationOnlyAttribution(entry))
}

function productionExceptions(proof: ProofRecord): ProofRecord['exceptions'] {
  return proof.exceptions.filter((exception) => !isValidationOnlyAttribution(exception))
}

function productionDecisionRefs(item: PortItem, validation = false): string[] {
  if (validation) return [...(item.decisionRefs ?? [])]
  const records = item.decisionRefRecords ?? []
  return (item.decisionRefs ?? []).filter((ref) => {
    const matching = records.filter((record) => record.decisionRef === ref)
    if (matching.length === 0) return true
    return matching.some(
      (record) =>
        !isValidationOnlyAttribution(record) &&
        gateRecordRefusalReason(record.gateRecord, 'decision reference') === undefined,
    )
  })
}

function productionTickets(item: PortItem, validation = false): PortItem['tickets'] {
  return validation
    ? [...item.tickets]
    : item.tickets.filter((ticket) => !isValidationOnlyAttribution(ticket))
}

function productionLinks(item: PortItem, validation = false): PortItem['links'] {
  return validation
    ? [...item.links]
    : item.links.filter((link) => !isValidationOnlyAttribution(link))
}

export function proofBlockers(
  proof: ProofRecord,
  item?: PortItem,
  options?: ProofTrustOptions,
): string[] {
  const blockers: string[] = []
  const validation = options?.validation === true
  if (proof.validationOnly === true && !validation) {
    blockers.push('proof record is validation-only and is not production evidence')
  }
  const tiers = validation ? proof.tiers : productionTiers(proof)
  const exceptions = validation ? proof.exceptions : productionExceptions(proof)
  if (proof.behaviourChecks.length === 0) {
    blockers.push('no behaviour checks recorded')
  }
  for (const check of proof.behaviourChecks) {
    if (isNorthStarEvidence(check.evidence)) {
      blockers.push(`behaviour check "${check.name}" cites North Star evidence, which is not proof`)
    } else if (check.result === 'failed') {
      blockers.push(`behaviour check "${check.name}" failed`)
    }
  }
  const byTier = new Map<ProofTier, ProofRecord['tiers'][number]>()
  for (const entry of tiers) byTier.set(entry.tier, entry)
  for (const tier of PROOF_TIERS) {
    const entry = byTier.get(tier)
    const label = PROOF_TIER_LABELS[tier]
    if (entry === undefined) {
      blockers.push(`${label} has no conformance entry`)
    } else if (entry.outcome === 'matched') {
      // Conformance demonstrated: passes.
    } else if (entry.outcome === 'mismatched') {
      blockers.push(`${label} (${tier}) is mismatched: conformance contradicts the source`)
    } else if (entry.outcome === 'genuinely-not-applicable') {
      const issue = inapplicabilitySupportIssue(entry)
      if (issue !== undefined) {
        blockers.push(
          `${label} (${tier}) is genuinely-not-applicable without a supporting rationale backed by structured inapplicability support (structured support required: ${issue})`,
        )
      } else if (entry.approver === undefined) {
        blockers.push(
          `${label} (${tier}) is genuinely-not-applicable without owner approval of its structured support`,
        )
      } else {
        const refusal = inapplicabilityApprovalRefusal(entry, { validation })
        if (refusal !== undefined) blockers.push(`${label} (${tier}) ${refusal}`)
      }
    } else if (entry.outcome === 'extraction-unavailable') {
      const why = entry.rationale === undefined ? '' : `: ${entry.rationale}`
      blockers.push(
        `${label} (${tier}) is extraction-unavailable${why}; unresolved extraction gaps block complete capability conformance and Done`,
      )
    } else if (entry.outcome === 'missing') {
      blockers.push(`${label} is missing expected functionality`)
    } else if (entry.outcome === 'excepted') {
      const tierExceptions = exceptions.filter((exception) => exception.tier === tier)
      const legacy = tierExceptions.find((exception) => isLegacyExtractionGapException(exception))
      if (legacy !== undefined) {
        blockers.push(
          `${label} (${tier}) is legacy excepted for an extraction gap (${legacy.reason}); legacy extraction gaps block complete conformance and Done`,
        )
      } else {
        const approved = tierExceptions.some(
          (exception) =>
            exception.approver !== undefined &&
            gateRecordRefusalReason(
              exception.gateRecord,
              `exception "${exception.targetDifference}" approval`,
              { validation },
            ) === undefined,
        )
        if (!approved) {
          const validationOnly = tierExceptions.some(
            (exception) =>
              exception.approver !== undefined && gateRecordIsValidationOnly(exception.gateRecord),
          )
          blockers.push(
            validationOnly && !validation
              ? `${label} (${tier}) approval is validation-only and is not production owner authorization`
              : `${label} (${tier}) is excepted without an approved exception for ${tier}`,
          )
        }
      }
    }
  }
  for (const exception of exceptions) {
    if (exception.approver === undefined) {
      blockers.push(`exception "${exception.targetDifference}" is not approved by the owner`)
    } else {
      const refusal = gateRecordRefusalReason(
        exception.gateRecord,
        `exception "${exception.targetDifference}" approval`,
        { validation },
      )
      if (refusal !== undefined) blockers.push(refusal)
    }
  }
  if (proof.leanness === undefined) {
    blockers.push('leanness is not recorded')
  } else if (proof.leanness.singleUseHelpers.length > 0) {
    if (proof.leanness.breachApprover === undefined) {
      blockers.push(
        `unapproved leanness breach: single-use helper(s) ${proof.leanness.singleUseHelpers.join(', ')}`,
      )
    } else {
      const refusal = gateRecordRefusalReason(
        proof.leanness.gateRecord,
        'leanness breach approval',
        { validation },
      )
      if (refusal !== undefined) blockers.push(refusal)
    }
  }
  for (const blocker of independentAcceptanceBlockers(proof, item, options)) {
    blockers.push(blocker)
  }
  if (proof.ownerConfirmation === undefined) {
    blockers.push('owner confirmation is missing')
  } else {
    const refusal = gateRecordRefusalReason(
      proof.ownerConfirmation.gateRecord,
      'owner confirmation',
      { validation },
    )
    if (refusal !== undefined) blockers.push(refusal)
  }
  return blockers
}

/**
 * Whether a proof record carries a visible exception: an excepted tier, a
 * recorded exception, or an owner-approved leanness breach. Done keeps these
 * visible instead of hiding them.
 */
export function isExceptedProof(proof: ProofRecord | undefined): boolean {
  if (proof === undefined) return false
  if (productionTiers(proof).some((entry) => entry.outcome === 'excepted')) return true
  if (productionExceptions(proof).length > 0) return true
  return (
    proof.leanness !== undefined &&
    proof.leanness.singleUseHelpers.length > 0 &&
    proof.leanness.breachApprover !== undefined
  )
}

/**
 * Whether the engine skipped rules (rule 1) claim this item: replaced parity
 * always skips, and decision references or a linked issue closed as not
 * planned skip unless a link has parity `full`. A stored legacy status
 * override is ignored here too (ticket #16). Queue readiness uses this so
 * skipped work never holds a queue back.
 */
export function isSkippedByEngineRules(
  item: PortItem,
  tickets: readonly TicketFacts[] = [],
  options?: ProofTrustOptions | undefined,
): boolean {
  const validation = options?.validation === true
  if (item.parity === 'replaced') return true
  if (item.absorbedBy !== undefined) return absorptionStateFor(item, options)?.disposed === true
  if (productionLinks(item, validation).some((link) => link.parity === 'full')) return false
  if (productionDecisionRefs(item, validation).length > 0) return true
  const facts = new Map(tickets.map((ticket) => [ticket.number, ticket]))
  return productionTickets(item, validation).some((ref) => {
    const fact = facts.get(ref.number)
    return (
      ref.kind === 'issue' &&
      fact?.kind === 'issue' &&
      fact.state === 'closed' &&
      fact.stateReason === 'not_planned'
    )
  })
}

/**
 * Derive an item's status from its own fields and the GitHub facts for the
 * tickets it references. Facts missing for a referenced ticket are treated as
 * open, so an incomplete sync never reports an item as ported.
 */
export function deriveStatus(
  item: PortItem,
  tickets: readonly TicketFacts[],
  extraProofBlockers: readonly string[] = [],
  options?: ProofTrustOptions,
): StatusResult {
  const validation = options?.validation === true
  const facts = new Map<number, TicketFacts>()
  for (const ticket of tickets) facts.set(ticket.number, ticket)
  const linked: LinkedTicket[] = productionTickets(item, validation).map((ref) => {
    const fact = facts.get(ref.number)
    if (fact === undefined) {
      return { number: ref.number, kind: ref.kind, state: 'open', labels: [] }
    }
    const ticket: LinkedTicket = {
      number: fact.number,
      kind: fact.kind,
      state: fact.state,
      labels: fact.labels,
    }
    if (fact.stateReason !== undefined) ticket.stateReason = fact.stateReason
    return ticket
  })
  const links = productionLinks(item, validation)
  const hasFullLink = links.some((link) => link.parity === 'full')

  // A stored legacy status override derives nothing (ticket #16): it is
  // display data only, shown labelled by the surfaces that carry it.

  // 1. Skipped, unless a full port link makes the skip moot.
  if (item.parity === 'replaced') {
    return { status: 'skipped', reason: 'Parity is replaced.' }
  }
  const absorption = absorptionStateFor(item, options)
  if (absorption?.disposed === true) {
    return {
      status: 'skipped',
      reason: `Absorbed by ${absorption.absorbingItemId}: all criteria are explicitly covered and validated, disposed by owner decision ${absorption.disposition?.decisionRef ?? '(recorded)'}.`,
    }
  }
  const absorptionBlockers = absorption?.blockers ?? []
  if (absorption !== null && item.proof === undefined && absorptionBlockers.length > 0) {
    return { status: 'inreview', reason: `Not done: ${absorptionBlockers.join('; ')}.` }
  }
  const decisions = productionDecisionRefs(item, validation)
  const notPlanned = linked.find(
    (ticket) =>
      ticket.kind === 'issue' && ticket.state === 'closed' && ticket.stateReason === 'not_planned',
  )
  if (!hasFullLink && absorption === null) {
    if (decisions.length > 0) {
      return { status: 'skipped', reason: `Skipped by decision ${decisions[0]}.` }
    }
    if (notPlanned !== undefined) {
      return { status: 'skipped', reason: `${ticketName(notPlanned)} was closed as not planned.` }
    }
  }

  // 2. The typed proof record: done only when nothing blocks it.
  if (item.proof !== undefined) {
    const blockers = [
      ...new Set([
        ...proofBlockers(item.proof, item, options),
        ...extraProofBlockers,
        ...absorptionBlockers,
      ]),
    ]
    if (blockers.length > 0) {
      return { status: 'inreview', reason: `Not done: ${blockers.join('; ')}.` }
    }
    const confirmation = item.proof.ownerConfirmation
    const exceptedNote = isExceptedProof(item.proof)
      ? ', with approved exceptions kept visible'
      : ''
    return {
      status: 'verified',
      reason: `Verified by ${confirmation?.by}: behaviour checks passed, every tier matched, genuinely not applicable, or covered by an approved exception${exceptedNote}, owner confirmed.`,
    }
  }

  // 3. Work is under review.
  const openPr = linked.find((ticket) => ticket.kind === 'pr' && ticket.state === 'open')
  if (openPr !== undefined) {
    return { status: 'inreview', reason: `${ticketName(openPr)} is open.` }
  }

  // 4. Work is in the port or still planned.
  const openIssue = linked.find((ticket) => ticket.kind === 'issue' && ticket.state === 'open')
  if (openIssue !== undefined) {
    const ready = linked.find(
      (ticket) =>
        ticket.kind === 'issue' && ticket.state === 'open' && startSignal(ticket) !== undefined,
    )
    if (ready !== undefined) {
      const audience = startSignal(ready) === 'ready-for-human' ? 'a human' : 'an agent'
      return { status: 'inport', reason: `${ticketName(ready)} is open and ready for ${audience}.` }
    }
    return { status: 'planned', reason: `${ticketName(openIssue)} is open.` }
  }

  // 5. Tickets exist but none is open.
  if (linked.length > 0) {
    if (hasFullLink) {
      return { status: 'ported', reason: 'All linked tickets are closed and the port is full.' }
    }
    return {
      status: 'missing',
      reason: 'All linked tickets are closed but the port is not full.',
    }
  }

  // 6. No tickets at all.
  if (hasFullLink) {
    return { status: 'ported', reason: 'A port link is full.' }
  }
  // Deterministic auto-links (ticket #148 review) are parsed, parity-none
  // and unconfirmed: a freshly derived item carrying only those was not
  // reviewed by anyone, so they do not count as reviewed links here. Any
  // other link (confirmed, proposed, override, or a parity above none)
  // keeps the reviewed reading. Links still never feed Done either way.
  const hasReviewedLink = links.some(
    (link) =>
      !(link.provenance === 'parsed' && link.parity === 'none' && link.confirmedBy === undefined),
  )
  if (item.reviewedAt === undefined && !hasReviewedLink) {
    return { status: 'unassessed', reason: 'Not reviewed yet.' }
  }
  return { status: 'missing', reason: 'Reviewed but no full port link.' }
}

function isDone(status: Status): boolean {
  return status === 'verified'
}

/**
 * Roll child statuses up to a parent, for navigation display only (ticket
 * #16): a parent's own status always derives from its own proof record, and
 * this roll-up never derives Done for any item or moves a board column.
 * Any child outside Done and Skipped gives
 * the least advanced of them; otherwise all Skipped gives skipped, and any Done
 * child gives verified. A mix of Done and Skipped follows the Done children,
 * since skipped work does not hold the parent back. No children gives undefined.
 * `ported` children are pending progress, not done, so a parent of ported and
 * verified children rolls up to ported.
 */
export function rollUpStatus(childStatuses: readonly Status[]): Status | undefined {
  if (childStatuses.length === 0) return undefined
  const pending = childStatuses.filter((status) => !isDone(status) && status !== 'skipped')
  if (pending.length > 0) {
    return pending.reduce((least, status) =>
      STATUSES.indexOf(status) < STATUSES.indexOf(least) ? status : least,
    )
  }
  const done = childStatuses.filter(isDone)
  if (done.length === 0) return 'skipped'
  return 'verified'
}

/** One child's status plus whether its done proof carries an approved exception. */
export interface StatusCountInput {
  status: Status
  excepted?: boolean
}

export interface StatusCounts {
  total: number
  done: number
  excepted: number
  notDone: number
}

/**
 * Count done work while keeping excepted-but-done work visible: `excepted`
 * counts done children whose proof carries an approved exception, so a done
 * total never hides a deviation. `notDone` counts children that are neither
 * done nor skipped.
 */
export function countStatuses(inputs: readonly StatusCountInput[]): StatusCounts {
  let done = 0
  let excepted = 0
  let notDone = 0
  for (const input of inputs) {
    if (isDone(input.status)) {
      done += 1
      if (input.excepted === true) excepted += 1
    } else if (input.status !== 'skipped') {
      notDone += 1
    }
  }
  return { total: inputs.length, done, excepted, notDone }
}
