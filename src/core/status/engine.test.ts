import { describe, expect, it } from 'vitest'
import type { PortItem, ProofRecord, TicketFacts } from '../../shared/contracts.ts'
import type { Status } from '../../shared/vocab.ts'
import { legacyProofQualification } from '../../testing/acceptance-fixture.ts'
import { ownerInapplicabilityGateRecord } from '../../testing/inapplicability-fixture.ts'
import { countStatuses, deriveStatus, proofBlockers, rollUpStatus } from './engine.ts'

const TRUST = { trustedLegacyQualification: true }

function trustedProofBlockers(
  proof: ProofRecord,
  item?: PortItem,
  options: { trustedLegacyQualification?: boolean } = TRUST,
) {
  return proofBlockers(proof, item, { trustedLegacyQualification: true, ...options })
}

const ISO = '2026-12-10T09:30:00.000Z'

const fullLink = {
  targetId: 'nexuus-bot:IpcChannel/ask:start',
  parity: 'full' as const,
  provenance: 'confirmed' as const,
}

const partialLink = { ...fullLink, parity: 'partial' as const }

const baseItem: PortItem = {
  schemaVersion: 1,
  id: 'F-012',
  title: 'Ask flow',
  area: 'Ask',
  parity: 'none',
  sourceNodeIds: ['agent-desk:Route/api/ask'],
  links: [],
  tickets: [],
}

function item(overrides: Partial<PortItem> = {}): PortItem {
  return { ...baseItem, ...overrides }
}

function issue(number: number, overrides: Partial<TicketFacts> = {}): TicketFacts {
  return { number, kind: 'issue', state: 'open', labels: [], ...overrides }
}

function pr(number: number, overrides: Partial<TicketFacts> = {}): TicketFacts {
  return { number, kind: 'pr', state: 'open', labels: [], ...overrides }
}

/** A proof record that satisfies every done rule, ready to be broken one way at a time. */
function validProof(overrides: Partial<ProofRecord> = {}): ProofRecord {
  return {
    behaviourChecks: [
      {
        kind: 'unit',
        name: 'ask returns an answer',
        result: 'passed',
        evidence: 'pr-260 test output',
      },
      {
        kind: 'integration',
        name: 'ask route responds',
        result: 'passed',
        evidence: 'pr-260 integration run',
      },
      {
        kind: 'manual-scenario',
        name: 'owner tried the ask flow',
        result: 'passed',
        evidence: 'manual record 2026-12-10',
      },
    ],
    tiers: [
      {
        tier: 'tier0',
        outcome: 'matched',
        sourcePointer: 'agent-desk:Capability/ask',
        targetPointer: 'nexuus-bot:Capability/ask',
      },
      {
        tier: 'tier1',
        outcome: 'matched',
        sourcePointer: 'agent-desk:Route/api/ask',
        targetPointer: 'nexuus-bot:Route/ask',
      },
      {
        tier: 'tier2',
        outcome: 'matched',
        sourcePointer: 'agent-desk:Symbol/ask_handler',
        targetPointer: 'nexuus-bot:Symbol/ask_handler',
      },
      {
        tier: 'tier3',
        outcome: 'matched',
        sourcePointer: 'agent-desk:Statement/ask_prompt',
        targetPointer: 'nexuus-bot:Statement/ask_prompt',
      },
    ],
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 120, testLoc: 80 },
    ownerConfirmation: { by: 'Dana', at: ISO },
    qualification: legacyProofQualification(),
    ...overrides,
  }
}

const approvedException = {
  tier: 'tier3' as const,
  sourceBehaviour: 'the old ask flow waits for the provider',
  targetDifference: 'the new ask flow answers from a local cache first',
  reason: 'the provider is unavailable offline',
  approver: 'Dana',
}

interface StatusRow {
  name: string
  item: PortItem
  tickets: TicketFacts[]
  status: Status
  reason?: RegExp
}

const STATUS_ROWS: StatusRow[] = [
  {
    name: 'a stored legacy override derives nothing (ticket #16)',
    item: item({
      parity: 'replaced',
      statusOverride: {
        status: 'planned',
        reason: 'waiting on the provider',
        by: 'Dana',
        at: ISO,
      },
    }),
    tickets: [],
    status: 'skipped',
    reason: /replaced/i,
  },
  {
    name: 'rule 1: replaced parity is skipped even with a full link',
    item: item({ parity: 'replaced', links: [fullLink] }),
    tickets: [],
    status: 'skipped',
    reason: /replaced/i,
  },
  {
    name: 'rule 1: a decision reference skips when no link is full',
    item: item({ decisionRefs: ['shared:Decision/adr-012'], links: [partialLink] }),
    tickets: [],
    status: 'skipped',
    reason: /adr-012/,
  },
  {
    name: 'rule 1: an issue closed as not planned skips',
    item: item({ tickets: [{ number: 12, kind: 'issue' }] }),
    tickets: [issue(12, { state: 'closed', stateReason: 'not_planned' })],
    status: 'skipped',
    reason: /#12.*not planned/,
  },
  {
    name: 'rule 1: a decision does not skip when a link is full',
    item: item({ decisionRefs: ['shared:Decision/adr-012'], links: [fullLink] }),
    tickets: [],
    status: 'ported',
    reason: /full/,
  },
  {
    name: 'rule 2: a complete proof record wins over an open pull request',
    item: item({ proof: validProof(), tickets: [{ number: 260, kind: 'pr' }] }),
    tickets: [pr(260)],
    status: 'verified',
    reason: /Verified by Dana/,
  },
  {
    name: 'rule 2: an approved exception with an excepted tier still derives done',
    item: item({
      proof: validProof({
        tiers: validProof().tiers.map((tier) =>
          tier.tier === 'tier3' ? { ...tier, outcome: 'excepted' as const } : tier,
        ),
        exceptions: [approvedException],
      }),
    }),
    tickets: [],
    status: 'verified',
    reason: /except/i,
  },
  {
    name: 'rule 2: genuinely-not-applicable with structured support derives done',
    item: item({
      proof: validProof({
        tiers: validProof().tiers.map((tier) =>
          tier.tier === 'tier0'
            ? {
                tier: 'tier0' as const,
                outcome: 'genuinely-not-applicable' as const,
                sourcePointer: 'agent-desk:File/src/lib.py',
                inapplicability: {
                  basis: 'no-capability-layer' as const,
                  evidence: ['agent-desk:File/src/lib.py'],
                },
                approver: 'Dana',
                gateRecord: ownerInapplicabilityGateRecord(),
              }
            : tier,
        ),
      }),
    }),
    tickets: [],
    status: 'verified',
    reason: /Verified by Dana/,
  },
  {
    name: 'rule 2: extraction-unavailable blocks Done even with all other proof present',
    item: item({
      proof: validProof({
        tiers: validProof().tiers.map((tier) =>
          tier.tier === 'tier2'
            ? {
                tier: 'tier2' as const,
                outcome: 'extraction-unavailable' as const,
                sourcePointer: 'agent-desk:Symbol/parse',
                rationale: 'tier not present in source/target extraction',
              }
            : tier,
        ),
      }),
    }),
    tickets: [],
    status: 'inreview',
    reason: /extraction-unavailable.*block complete capability conformance and Done/,
  },
  {
    name: 'rule 2: mismatched blocks Done',
    item: item({
      proof: validProof({
        tiers: validProof().tiers.map((tier) =>
          tier.tier === 'tier1' ? { ...tier, outcome: 'mismatched' as const } : tier,
        ),
      }),
    }),
    tickets: [],
    status: 'inreview',
    reason: /mismatched/,
  },
  {
    name: 'rule 2: a failing behaviour check stays not done',
    item: item({
      proof: validProof({
        behaviourChecks: validProof().behaviourChecks.map((check) =>
          check.name === 'ask returns an answer' ? { ...check, result: 'failed' as const } : check,
        ),
      }),
    }),
    tickets: [],
    status: 'inreview',
    reason: /Not done:.*ask returns an answer.*failed/,
  },
  {
    name: 'rule 2: no behaviour checks stays not done',
    item: item({ proof: validProof({ behaviourChecks: [] }) }),
    tickets: [],
    status: 'inreview',
    reason: /no behaviour checks/,
  },
  {
    name: 'rule 2: a missing tier entry stays not done',
    item: item({ proof: validProof({ tiers: validProof().tiers.slice(0, 3) }) }),
    tickets: [],
    status: 'inreview',
    reason: /Not done:.*Tier 3 data points/,
  },
  {
    name: 'rule 2: a tier recorded as missing stays not done',
    item: item({
      proof: validProof({
        tiers: validProof().tiers.map((tier) =>
          tier.tier === 'tier1' ? { ...tier, outcome: 'missing' as const } : tier,
        ),
      }),
    }),
    tickets: [],
    status: 'inreview',
    reason: /Tier 1 component.*missing/,
  },
  {
    name: 'rule 2: an unapproved exception stays not done',
    item: item({
      proof: validProof({
        exceptions: [
          {
            tier: 'tier2',
            sourceBehaviour: approvedException.sourceBehaviour,
            targetDifference: approvedException.targetDifference,
            reason: approvedException.reason,
          },
        ],
      }),
    }),
    tickets: [],
    status: 'inreview',
    reason: /exception.*not approved/i,
  },
  {
    name: 'rule 2: an unapproved leanness breach stays not done',
    item: item({
      proof: validProof({
        leanness: { singleUseHelpers: ['ask-cache-helper'], productionLoc: 120, testLoc: 80 },
      }),
    }),
    tickets: [],
    status: 'inreview',
    reason: /leanness.*ask-cache-helper/i,
  },
  {
    name: 'rule 2: an approved leanness breach still derives done',
    item: item({
      proof: validProof({
        leanness: {
          singleUseHelpers: ['ask-cache-helper'],
          productionLoc: 120,
          testLoc: 80,
          breachApprover: 'Dana',
        },
      }),
    }),
    tickets: [],
    status: 'verified',
    reason: /Verified by Dana/,
  },
  {
    name: 'rule 2: missing owner confirmation stays not done',
    item: item({ proof: validProof({ ownerConfirmation: undefined }) }),
    tickets: [],
    status: 'inreview',
    reason: /owner confirmation/i,
  },
  {
    name: 'rule 2: North Star evidence does not satisfy proof',
    item: item({
      proof: validProof({
        behaviourChecks: [
          {
            kind: 'manual-scenario',
            name: 'north star arrival',
            result: 'passed',
            evidence: 'docs/north-star-evidence.md',
          },
        ],
      }),
    }),
    tickets: [],
    status: 'inreview',
    reason: /North Star/,
  },
  {
    name: 'rule 2: unrecorded leanness stays not done',
    item: item({ proof: validProof({ leanness: undefined }) }),
    tickets: [],
    status: 'inreview',
    reason: /leanness/i,
  },
  {
    name: 'rule 4: an open pull request is in review',
    item: item({ tickets: [{ number: 260, kind: 'pr' }] }),
    tickets: [pr(260)],
    status: 'inreview',
    reason: /Pull request #260 is open/,
  },
  {
    name: 'rule 4 beats rule 5 when a pull request and an issue are open',
    item: item({
      tickets: [
        { number: 260, kind: 'pr' },
        { number: 12, kind: 'issue' },
      ],
    }),
    tickets: [pr(260), issue(12, { labels: ['ready-for-agent'] })],
    status: 'inreview',
  },
  {
    name: 'rule 5: a ready-for-agent issue is in the port',
    item: item({ tickets: [{ number: 12, kind: 'issue' }] }),
    tickets: [issue(12, { labels: ['ready-for-agent'] })],
    status: 'inport',
    reason: /#12.*ready for an agent/,
  },
  {
    name: 'rule 5: a ready-for-human issue is in the port',
    item: item({ tickets: [{ number: 12, kind: 'issue' }] }),
    tickets: [issue(12, { labels: ['ready-for-human'] })],
    status: 'inport',
    reason: /#12.*ready for a human/,
  },
  {
    name: 'rule 5: an open issue without a start signal is planned',
    item: item({ tickets: [{ number: 12, kind: 'issue' }] }),
    tickets: [issue(12, { labels: ['bug'] })],
    status: 'planned',
    reason: /Issue #12 is open/,
  },
  {
    name: 'rule 6: closed tickets with a full link are ported, never verified',
    item: item({ links: [fullLink], tickets: [{ number: 260, kind: 'pr' }] }),
    tickets: [pr(260, { state: 'merged', mergedAt: ISO })],
    status: 'ported',
    reason: /closed/,
  },
  {
    name: 'rule 6: closed tickets without a full link are missing',
    item: item({ links: [partialLink], tickets: [{ number: 12, kind: 'issue' }] }),
    tickets: [issue(12, { state: 'closed', stateReason: 'completed' })],
    status: 'missing',
  },
  {
    name: 'rule 7: no tickets with a full link is ported',
    item: item({ links: [fullLink] }),
    tickets: [],
    status: 'ported',
  },
  {
    name: 'rule 7: an unreviewed item with no links is unassessed',
    item: item(),
    tickets: [],
    status: 'unassessed',
    reason: /Not reviewed/,
  },
  {
    name: 'rule 7: a reviewed item with no links is missing',
    item: item({ reviewedAt: ISO }),
    tickets: [],
    status: 'missing',
  },
  {
    name: 'rule 7: a partial link with no tickets is missing',
    item: item({ links: [partialLink] }),
    tickets: [],
    status: 'missing',
  },
  {
    name: 'rule 7: an item with only unconfirmed parsed auto-links is still unassessed (ticket #148 review)',
    item: item({
      links: [
        {
          targetId: 'nexuus-bot:Symbol/Ask',
          parity: 'none',
          provenance: 'parsed',
          confidence: 1,
        },
      ],
    }),
    tickets: [],
    status: 'unassessed',
    reason: /Not reviewed/,
  },
  {
    name: 'rule 7: a parsed none link with a confirmer counts as reviewed (ticket #148 review)',
    item: item({
      links: [
        {
          targetId: 'nexuus-bot:Symbol/Ask',
          parity: 'none',
          provenance: 'parsed',
          confirmedBy: 'owner',
          confirmedAt: ISO,
        },
      ],
    }),
    tickets: [],
    status: 'missing',
  },
  {
    name: 'rule 7: a full link is ported, never unassessed (ticket #148 review)',
    item: item({ links: [fullLink] }),
    tickets: [],
    status: 'ported',
  },
  {
    name: 'a referenced ticket without synced facts counts as open',
    item: item({ tickets: [{ number: 99, kind: 'issue' }] }),
    tickets: [],
    status: 'planned',
    reason: /#99/,
  },
]

describe('deriveStatus', () => {
  it.each(STATUS_ROWS)('$name', ({ item: portItem, tickets, status, reason }) => {
    const result = deriveStatus(portItem, tickets, [], TRUST)
    expect(result.status).toBe(status)
    if (reason !== undefined) expect(result.reason).toMatch(reason)
  })
})

describe('rollUpStatus', () => {
  const rows: Array<{ children: Status[]; expected: Status | undefined }> = [
    { children: [], expected: undefined },
    { children: ['verified'], expected: 'verified' },
    { children: ['ported'], expected: 'ported' },
    { children: ['ported', 'verified'], expected: 'ported' },
    { children: ['verified', 'skipped'], expected: 'verified' },
    { children: ['ported', 'skipped'], expected: 'ported' },
    { children: ['inreview', 'planned'], expected: 'planned' },
    { children: ['inport', 'inreview'], expected: 'inport' },
    { children: ['inreview', 'missing'], expected: 'missing' },
    { children: ['unassessed', 'verified'], expected: 'unassessed' },
    { children: ['skipped', 'skipped'], expected: 'skipped' },
  ]
  it.each(rows)('rolls $children up to $expected', ({ children, expected }) => {
    expect(rollUpStatus(children)).toBe(expected)
  })
})

describe('proofBlockers', () => {
  it('finds no blockers in a complete proof record', () => {
    expect(trustedProofBlockers(validProof())).toEqual([])
  })

  it('names every blocker at once', () => {
    const blockers = trustedProofBlockers(
      validProof({ behaviourChecks: [], tiers: [], ownerConfirmation: undefined }),
    )
    expect(blockers.length).toBeGreaterThanOrEqual(3)
    expect(blockers.join(' ')).toMatch(/behaviour checks/)
    expect(blockers.join(' ')).toMatch(/Tier 0/)
    expect(blockers.join(' ')).toMatch(/owner confirmation/i)
  })
})

describe('proofBlockers excepted tiers', () => {
  it('blocks an excepted tier with no approved exception for that tier, naming the tier', () => {
    const proof = validProof()
    const tiers = proof.tiers.map((entry) =>
      entry.tier === 'tier1' ? { ...entry, outcome: 'excepted' as const } : entry,
    )
    const blockers = trustedProofBlockers({ ...proof, tiers, exceptions: [] })
    expect(blockers.join(' ')).toMatch(/Tier 1.*tier1|tier1/)
    expect(blockers.join(' ')).toMatch(/excepted/)
  })

  it('blocks an excepted tier whose same-tier exception is unapproved', () => {
    const proof = validProof()
    const tiers = proof.tiers.map((entry) =>
      entry.tier === 'tier2' ? { ...entry, outcome: 'excepted' as const } : entry,
    )
    const blockers = trustedProofBlockers({
      ...proof,
      tiers,
      exceptions: [
        {
          tier: 'tier2',
          sourceBehaviour: 'old',
          targetDifference: 'new',
          reason: 'why',
        },
      ],
    })
    expect(blockers.join(' ')).toMatch(/tier2/)
  })

  it('passes an excepted tier with an approved exception for the same tier', () => {
    const proof = validProof()
    const tiers = proof.tiers.map((entry) =>
      entry.tier === 'tier2' ? { ...entry, outcome: 'excepted' as const } : entry,
    )
    expect(
      trustedProofBlockers({
        ...proof,
        tiers,
        exceptions: [
          {
            tier: 'tier2',
            sourceBehaviour: 'old',
            targetDifference: 'new',
            reason: 'why',
            approver: 'owner',
          },
        ],
      }),
    ).toEqual([])
  })
})

describe('proofBlockers distinct D35 outcomes', () => {
  function withTier(tier: ProofRecord['tiers'][number]) {
    const proof = validProof()
    return {
      ...proof,
      tiers: proof.tiers.map((entry) => (entry.tier === tier.tier ? tier : entry)),
    }
  }

  it('passes matched and owner-approved genuinely-not-applicable with structured support', () => {
    expect(
      trustedProofBlockers(withTier(validProof().tiers[0] as ProofRecord['tiers'][number])),
    ).toEqual([])
    expect(
      trustedProofBlockers(withTier(validProof().tiers[0] as ProofRecord['tiers'][number])),
    ).toEqual([])
    expect(
      trustedProofBlockers(
        withTier({
          tier: 'tier0',
          outcome: 'genuinely-not-applicable',
          sourcePointer: 'agent-desk:File/src/lib.py',
          inapplicability: {
            basis: 'no-capability-layer',
            evidence: ['agent-desk:File/src/lib.py', 'agent-desk:File/package.json'],
          },
          approver: 'Dana',
          gateRecord: ownerInapplicabilityGateRecord(),
        }),
      ),
    ).toEqual([])
  })

  it('blocks structured genuinely-not-applicable until the owner approves it', () => {
    const blockers = proofBlockers(
      withTier({
        tier: 'tier0',
        outcome: 'genuinely-not-applicable',
        sourcePointer: 'agent-desk:File/src/lib.py',
        inapplicability: {
          basis: 'no-capability-layer',
          evidence: ['agent-desk:File/src/lib.py'],
        },
      }),
    )
    expect(blockers).toContain(
      'Tier 0 capability (tier0) is genuinely-not-applicable without owner approval of its structured support',
    )
  })

  it('blocks mismatched and names the tier', () => {
    const blockers = trustedProofBlockers(
      withTier({
        tier: 'tier1',
        outcome: 'mismatched',
        sourcePointer: 'agent-desk:Screen/main',
        targetPointer: 'nexuus-bot:Screen/other',
      }),
    )
    expect(blockers.join('; ')).toContain('Tier 1 component (tier1) is mismatched')
  })

  it('blocks genuinely-not-applicable without structured support, including arbitrary prose', () => {
    for (const rationale of [
      undefined,
      '   ',
      'n/a',
      'N/A',
      'not applicable',
      'this tier is not applicable',
      'tier not present in source/target extraction',
      'tier not extracted on the target side',
      'extraction failed for this tier',
      'a library repository has no user-facing capability layer',
      'the repository produces no Tier 1 components',
    ]) {
      const blockers = trustedProofBlockers(
        withTier({
          tier: 'tier0',
          outcome: 'genuinely-not-applicable',
          sourcePointer: 'agent-desk:File/src/lib.py',
          ...(rationale === undefined ? {} : { rationale }),
        }),
      )
      expect(blockers.join('; '), String(rationale)).toContain(
        'Tier 0 capability (tier0) is genuinely-not-applicable without a supporting rationale',
      )
      expect(blockers.join('; ')).toContain('structured support required')
    }
  })

  it('blocks structured support that has the wrong tier basis or placeholder evidence', () => {
    const base = {
      tier: 'tier0' as const,
      outcome: 'genuinely-not-applicable' as const,
      sourcePointer: 'agent-desk:File/src/lib.py',
    }
    const wrongBasis = proofBlockers(
      withTier({
        ...base,
        inapplicability: { basis: 'no-data-point-layer', evidence: ['agent-desk:File/src/lib.py'] },
      }),
    )
    expect(wrongBasis.join('; ')).toContain(
      'its inapplicability basis must be no-capability-layer for tier0',
    )
    const placeholderEvidence = proofBlockers(
      withTier({
        ...base,
        inapplicability: { basis: 'no-capability-layer', evidence: ['n/a'] },
      }),
    )
    expect(placeholderEvidence.join('; ')).toContain(
      'its inapplicability evidence needs at least one concrete pointer',
    )
    const shortPlaceholder = proofBlockers(
      withTier({
        ...base,
        inapplicability: { basis: 'no-capability-layer', evidence: ['x'] },
      }),
    )
    expect(shortPlaceholder.join('; ')).toContain(
      'its inapplicability evidence needs at least one concrete pointer',
    )
  })

  it('blocks free-form and extraction-failure rationales even with valid structured support', () => {
    for (const rationale of [
      'no nodes were generated for this tier by the extraction pipeline',
      'the source did not yield any nodes for this tier',
      'the parser did not produce tier 3 nodes',
      'the tier was not captured in the graph',
      'there are no tier 3 nodes in the graph',
      'the scanner was never run, so there are no data points at tier3',
      'Ruby is not handled by the scanner, so there is no data point layer',
    ]) {
      const blockers = proofBlockers(
        withTier({
          tier: 'tier0',
          outcome: 'genuinely-not-applicable',
          sourcePointer: 'agent-desk:File/src/lib.py',
          rationale,
          inapplicability: {
            basis: 'no-capability-layer',
            evidence: ['agent-desk:File/src/lib.py'],
          },
          approver: 'Dana',
          gateRecord: ownerInapplicabilityGateRecord(),
        }),
      )
      expect(blockers.join('; '), rationale).toContain('structured support required')
      expect(blockers.join('; '), rationale).toContain('canonical product string')
    }
  })

  it('blocks a handwritten approver without a D38 gate record and accepts a valid owner gate record', () => {
    const tier = {
      tier: 'tier0' as const,
      outcome: 'genuinely-not-applicable' as const,
      sourcePointer: 'agent-desk:File/src/lib.py',
      inapplicability: {
        basis: 'no-capability-layer' as const,
        evidence: ['agent-desk:File/src/lib.py'],
      },
    }
    const forged = proofBlockers(withTier({ ...tier, approver: 'handwritten' }))
    expect(forged.join('; ')).toContain('inapplicability approval has no D38 gate record')
    const wrongAction = proofBlockers(
      withTier({
        ...tier,
        approver: 'Dana',
        gateRecord: ownerInapplicabilityGateRecord({ action: 'exception.approve' }),
      }),
    )
    expect(wrongAction.join('; ')).toContain('not inapplicability.approve')
    const delegated = proofBlockers(
      withTier({
        ...tier,
        approver: 'Dana',
        gateRecord: ownerInapplicabilityGateRecord({ delegatedAuthority: 'grant-1' }),
      }),
    )
    expect(delegated.join('; ')).toContain('delegated authority')
    const validation = proofBlockers(
      withTier({
        ...tier,
        approver: 'Dana',
        gateRecord: ownerInapplicabilityGateRecord({ validationOnly: true }),
      }),
    )
    expect(validation.length).toBeGreaterThan(0)
  })

  it('accepts structured basis support for every tier and refuses free-form rationales even with valid support', () => {
    const valid = [
      { tier: 'tier0', basis: 'no-capability-layer' },
      { tier: 'tier1', basis: 'no-component-layer' },
      { tier: 'tier2', basis: 'no-connection-layer' },
      { tier: 'tier3', basis: 'no-data-point-layer' },
    ] as const
    for (const { tier, basis } of valid) {
      const blockers = trustedProofBlockers(
        withTier({
          tier,
          outcome: 'genuinely-not-applicable',
          sourcePointer: 'agent-desk:File/src/lib.py',
          inapplicability: {
            basis,
            evidence: ['agent-desk:File/src/lib.py'],
          },
          approver: 'Dana',
          gateRecord: ownerInapplicabilityGateRecord(),
        } as ProofRecord['tiers'][number]),
      )
      expect(blockers, basis).toEqual([])
    }
    const invalid = [
      'the scanner was never run, so there are no data points at tier3',
      'the scanner was never executed, so there are no data points',
      'Ruby is not handled by the scanner, so there is no data point layer',
      'we do not support Ruby, so the library has no data points at tier3',
      "Ruby isn't supported, so there is no tier3 data point layer",
      'there is no doubt this repository has full user-facing UI screens',
      'the repository has no tests and ships user-facing screens',
      'the repository produces no Tier 1 components',
      'Ruby support is unavailable',
      'the scanner is not installed',
      'n/a',
    ]
    for (const rationale of invalid) {
      const blockers = trustedProofBlockers(
        withTier({
          tier: 'tier0',
          outcome: 'genuinely-not-applicable',
          sourcePointer: 'agent-desk:File/src/lib.py',
          rationale,
          inapplicability: {
            basis: 'no-capability-layer',
            evidence: ['agent-desk:File/src/lib.py'],
          },
          approver: 'Dana',
          gateRecord: ownerInapplicabilityGateRecord(),
        }),
      )
      expect(blockers.join('; '), rationale).toContain('structured support required')
      expect(blockers.join('; '), rationale).not.toContain('without owner approval')
    }
  })

  it('blocks extraction-unavailable, naming the gap, and keeps it from passing as a match or exception', () => {
    const proof = validProof({
      tiers: validProof().tiers.map((entry) =>
        entry.tier === 'tier2'
          ? {
              tier: 'tier2' as const,
              outcome: 'extraction-unavailable' as const,
              sourcePointer: 'agent-desk:Symbol/parse',
              rationale: 'tier not present in source/target extraction',
            }
          : entry,
      ),
      exceptions: [approvedException],
    })
    const blockers = trustedProofBlockers(proof)
    expect(blockers.join('; ')).toContain(
      'Tier 2 code connections (tier2) is extraction-unavailable: tier not present in source/target extraction',
    )
    expect(blockers.join('; ')).toContain('block complete capability conformance and Done')
  })

  it('blocks missing expected functionality and keeps the message clear', () => {
    const blockers = trustedProofBlockers(
      withTier({
        tier: 'tier3',
        outcome: 'missing',
        sourcePointer: 'agent-desk:DataPoint/zoom',
      }),
    )
    expect(blockers.join('; ')).toContain('Tier 3 data points is missing expected functionality')
  })

  it('blocks a legacy excepted extraction gap even when an approver rides on it', () => {
    const proof = validProof({
      tiers: validProof().tiers.map((entry) =>
        entry.tier === 'tier1' ? { ...entry, outcome: 'excepted' as const } : entry,
      ),
      exceptions: [
        {
          tier: 'tier1',
          sourceBehaviour: 'source tier not extracted',
          targetDifference: 'target tier not extracted',
          reason: 'tier not present in source/target extraction',
          approver: 'Dana',
        },
      ],
    })
    const blockers = trustedProofBlockers(proof)
    expect(blockers.join('; ')).toContain('Tier 1 component (tier1) is legacy excepted')
    expect(blockers.join('; ')).toContain('legacy extraction gaps block complete conformance')
  })
})

describe('countStatuses', () => {
  it('keeps excepted-but-done work visible beside the done count', () => {
    const counts = countStatuses([
      { status: 'verified', excepted: true },
      { status: 'verified', excepted: false },
      { status: 'inreview', excepted: true },
      { status: 'skipped', excepted: false },
    ])
    expect(counts).toEqual({ total: 4, done: 2, excepted: 1, notDone: 1 })
  })

  it('rolls a parent up through the same counts', () => {
    const counts = countStatuses([
      { status: 'verified', excepted: true },
      { status: 'verified', excepted: false },
    ])
    expect(counts).toEqual({ total: 2, done: 2, excepted: 1, notDone: 0 })
    expect(rollUpStatus(['verified', 'verified'])).toBe('verified')
  })

  it('blocks an unmarked proof record and accepts explicit trusted migration provenance', () => {
    const unmarked = validProof({ qualification: undefined, ownerConfirmation: undefined })
    expect(trustedProofBlockers(unmarked).join(' ')).toContain(
      'proof record has no product-written qualification',
    )
    const trusted = validProof()
    expect(proofBlockers(trusted).join(' ')).toContain(
      'legacy-trusted-migration qualification is not verified',
    )
    expect(trustedProofBlockers(trusted)).toEqual([])
  })
})
