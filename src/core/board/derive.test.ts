import { describe, expect, it } from 'vitest'
import type { PortItem, ProofRecord, QueueEntry } from '../../shared/contracts.ts'
import { legacyProofQualification } from '../../testing/acceptance-fixture.ts'
import { countStatuses, deriveStatus, rollUpStatus } from '../status/engine.ts'
import { deriveBoardState, proofDoneCountInput } from './derive.ts'
import { buildWorkView } from './view.ts'

const ISO = '2026-12-13T00:00:00.000Z'
const TRUST = { trustedLegacyQualification: true }

function trustedBoardState(
  item: PortItem,
  entry: QueueEntry | undefined,
  ready: readonly string[] = [],
  extra: readonly string[] = [],
) {
  return deriveBoardState(item, entry, ready, extra, TRUST)
}

function approvedCriteria() {
  return {
    revision: 1,
    entries: [
      {
        id: 'zoom-follows-pointer',
        tier: 'tier2' as const,
        currentBehaviour: 'Zoom centres on the canvas centre',
        expectedBehaviour: 'Zoom centres on the pointer',
        evidence: ['agent-desk:File/zoom.py'],
      },
    ],
    advisorNotes: [],
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

function completeProof(overrides: Partial<ProofRecord> = {}): ProofRecord {
  return {
    behaviourChecks: [
      { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-1 test output' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
    ownerConfirmation: { by: 'owner', at: ISO },
    qualification: legacyProofQualification(),
    ...overrides,
  }
}

function item(fields: Partial<PortItem> & { id: string }): PortItem {
  return {
    schemaVersion: 1,
    title: `Item ${fields.id}`,
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [],
    criteria: approvedCriteria(),
    ...fields,
  }
}

function waitingEntry(itemId: string): QueueEntry {
  return {
    itemId,
    queuedAt: ISO,
    state: 'waiting',
    jobSheet: {
      itemId,
      title: `Item ${itemId}`,
      area: 'Ask',
      revision: 1,
      generatedAt: ISO,
      criteriaRevision: 1,
      sourcePointers: [],
      behaviourToPreserve: [],
      targetConventions: [],
      doneMeaning: [],
      approvedExceptions: [],
      advisorDispositions: [],
    },
  }
}

function assignedEntry(itemId: string): QueueEntry {
  return {
    ...waitingEntry(itemId),
    state: 'assigned',
    assignment: {
      agentId: 'agent-a',
      assignedAt: ISO,
      targetPath: '/tmp/target',
      sourcePath: '/tmp/source',
    },
  }
}

describe('proof-verified done counts', () => {
  it('does not count a parent done from an override-verified child lacking proof', () => {
    const child = item({
      id: 'F-030',
      statusOverride: { status: 'verified', reason: 'trust me', by: 'owner', at: ISO },
    })
    const inputs = [proofDoneCountInput(child, [], TRUST), proofDoneCountInput(child, [], TRUST)]
    expect(countStatuses(inputs)).toEqual({ total: 2, done: 0, excepted: 0, notDone: 2 })
    expect(rollUpStatus(inputs.map((input) => input.status))).not.toBe('verified')
  })

  it('counts a proof-complete confirmed child as done', () => {
    const child = item({ id: 'F-031', proof: completeProof() })
    expect(countStatuses([proofDoneCountInput(child, [], TRUST)])).toEqual({
      total: 1,
      done: 1,
      excepted: 0,
      notDone: 0,
    })
  })
})

describe('derived board columns (rule table)', () => {
  it('done only when the proof is complete and the engine verifies the item', () => {
    const done = item({ id: 'F-001', proof: completeProof() })
    expect(trustedBoardState(done, assignedEntry('F-001')).column).toBe('done')
    expect(trustedBoardState(done, undefined).column).toBe('done')
    // An engine-verified item is the same fact on every surface.
    expect(deriveStatus(done, [], [], TRUST).status).toBe('verified')
  })

  it('a stored legacy override claiming verified without proof derives nothing (ticket #16)', () => {
    const bypass = item({
      id: 'F-002',
      statusOverride: { status: 'verified', reason: 'looks done to me', by: 'owner', at: ISO },
    })
    // The legacy override is display data only: no verified status, no column move.
    expect(deriveStatus(bypass, [], [], TRUST).status).not.toBe('verified')
    const derived = trustedBoardState(bypass, assignedEntry('F-002'))
    expect(derived.column).toBe('in-progress')
  })

  it('a stored legacy override with incomplete proof still derives from the proof gaps only', () => {
    const bypass = item({
      id: 'F-003',
      statusOverride: { status: 'verified', reason: 'trust me', by: 'owner', at: ISO },
      proof: completeProof({ ownerConfirmation: undefined }),
    })
    const derived = trustedBoardState(bypass, undefined)
    expect(derived.column).toBe('being-checked')
    expect(derived.blockers.join(' ')).toMatch(/owner confirmation is missing/)
  })

  it('a stored legacy override does not hold complete proof out of done', () => {
    const held = item({
      id: 'F-004',
      statusOverride: { status: 'planned', reason: 'wait for the provider', by: 'owner', at: ISO },
      proof: completeProof(),
    })
    expect(trustedBoardState(held, assignedEntry('F-004')).column).toBe('done')
  })

  it('being checked: returned proof passes apart from owner confirmation', () => {
    const returned = item({
      id: 'F-005',
      proof: completeProof({ ownerConfirmation: undefined }),
    })
    const derived = trustedBoardState(returned, assignedEntry('F-005'))
    expect(derived.column).toBe('being-checked')
    expect(derived.blockers).toEqual(['owner confirmation is missing'])
  })

  it('blocked: returned proof with a failing check names the check', () => {
    const failing = item({
      id: 'F-006',
      proof: completeProof({
        ownerConfirmation: undefined,
        behaviourChecks: [
          { kind: 'unit', name: 'zoom centres on pointer', result: 'failed', evidence: 'pr-1' },
        ],
      }),
    })
    const derived = trustedBoardState(failing, assignedEntry('F-006'))
    expect(derived.column).toBe('blocked')
    expect(derived.blockers.join(' ')).toContain('"zoom centres on pointer" failed')
  })

  it('blocked: returned proof with a missing tier entry names the tier', () => {
    const missing = item({
      id: 'F-007',
      proof: completeProof({
        ownerConfirmation: undefined,
        tiers: completeProof().tiers.slice(0, 3),
      }),
    })
    const derived = trustedBoardState(missing, assignedEntry('F-007'))
    expect(derived.column).toBe('blocked')
    expect(derived.blockers.join(' ')).toMatch(/Tier 3 data points has no conformance entry/)
  })

  it('blocked: unapproved exception and unapproved leanness breach are named', () => {
    const blocked = item({
      id: 'F-008',
      proof: completeProof({
        ownerConfirmation: undefined,
        exceptions: [
          {
            tier: 'tier2',
            sourceBehaviour: 'old wording',
            targetDifference: 'new wording',
            reason: 'localise',
          },
        ],
        leanness: { singleUseHelpers: ['zoom-helper'], productionLoc: 10, testLoc: 5 },
      }),
    })
    const derived = trustedBoardState(blocked, assignedEntry('F-008'))
    expect(derived.column).toBe('blocked')
    expect(derived.blockers.join(' ')).toMatch(/exception "new wording" is not approved/)
    expect(derived.blockers.join(' ')).toMatch(/leanness breach.*zoom-helper/)
  })

  it('blocked: no behaviour checks and unrecorded leanness are named', () => {
    const blocked = item({
      id: 'F-009',
      proof: completeProof({
        ownerConfirmation: undefined,
        behaviourChecks: [],
        leanness: undefined,
      }),
    })
    const derived = trustedBoardState(blocked, undefined)
    expect(derived.column).toBe('blocked')
    expect(derived.proofBlockers.join(' ')).toMatch(/no behaviour checks recorded/)
    expect(derived.proofBlockers.join(' ')).toMatch(/leanness is not recorded/)
  })

  it('in progress: assigned to an agent with no proof returned yet', () => {
    const derived = trustedBoardState(item({ id: 'F-010' }), assignedEntry('F-010'))
    expect(derived.column).toBe('in-progress')
    expect(derived.reason).toContain('agent-a')
    expect(derived.blockers).toEqual([])
  })

  it('waiting: queued but not assigned, with queue blockers named', () => {
    const derived = trustedBoardState(item({ id: 'F-011' }), waitingEntry('F-011'), [
      'dependency F-001 is not done (unassessed)',
    ])
    expect(derived.column).toBe('waiting')
    expect(derived.blockers).toEqual(['dependency F-001 is not done (unassessed)'])
  })

  it('waiting: not queued yet, with criteria gate blockers named', () => {
    const gated = item({ id: 'F-012', criteria: undefined })
    const derived = trustedBoardState(gated, undefined)
    expect(derived.column).toBe('waiting')
    expect(derived.gateBlockers.join(' ')).toMatch(/acceptance criteria are not recorded/)
    expect(derived.blockers.join(' ')).toMatch(/acceptance criteria are not recorded/)
  })

  it('blocked: the criteria gate fails under an assigned holder', () => {
    const derived = trustedBoardState(
      item({ id: 'F-013', criteria: undefined }),
      assignedEntry('F-013'),
    )
    expect(derived.column).toBe('blocked')
    expect(derived.blockers.join(' ')).toMatch(/acceptance criteria are not recorded/)
  })

  it('blocked: proof awaits owner confirmation but the criteria gate now fails', () => {
    const derived = trustedBoardState(
      item({
        id: 'F-014',
        criteria: undefined,
        proof: completeProof({ ownerConfirmation: undefined }),
      }),
      assignedEntry('F-014'),
    )
    expect(derived.column).toBe('blocked')
    expect(derived.blockers.join(' ')).toMatch(/acceptance criteria are not recorded/)
  })
})

describe('the shared work view (board and items surfaces)', () => {
  it('orders every item once, excludes skipped items from board cards, and keeps one status', () => {
    const items = [
      item({ id: 'F-003', area: 'Zoom', dependsOn: ['F-002'] }),
      item({ id: 'F-002', area: 'Zoom' }),
      item({ id: 'F-001', area: 'Ask', proof: completeProof() }),
      item({ id: 'F-004', area: 'Ask', parity: 'replaced' }),
      item({ id: 'F-005', area: 'Ask', proof: completeProof({ ownerConfirmation: undefined }) }),
    ]
    const view = buildWorkView(
      items,
      {
        schemaVersion: 1,
        entries: [waitingEntry('F-002'), assignedEntry('F-003'), waitingEntry('F-005')],
      },
      undefined,
      TRUST,
    )
    // Queue order over all items, dependencies first.
    expect(view.rows.map((row) => row.itemId)).toEqual([
      'F-001',
      'F-004',
      'F-005',
      'F-002',
      'F-003',
    ])
    // The skipped item is an items row with no board column, and no card.
    const skippedRow = view.rows.find((row) => row.itemId === 'F-004')
    expect(skippedRow?.status).toBe('skipped')
    expect(skippedRow?.column).toBeNull()
    expect(view.cards.map((card) => card.itemId)).not.toContain('F-004')
    // Same item, same status and position, on both surfaces.
    for (const card of view.cards) {
      const row = view.rows.find((candidate) => candidate.itemId === card.itemId)
      expect(row?.status).toBe(card.status)
      expect(row?.position).toBe(card.position)
      expect(card.status).toBe(
        deriveStatus(items.find((entry) => entry.id === card.itemId) as PortItem, [], [], TRUST)
          .status,
      )
    }
    expect(view.cards.find((card) => card.itemId === 'F-001')?.column).toBe('done')
    expect(view.cards.find((card) => card.itemId === 'F-005')?.column).toBe('being-checked')
    expect(view.cards.find((card) => card.itemId === 'F-003')?.column).toBe('in-progress')
    expect(view.cards.find((card) => card.itemId === 'F-003')?.assignee).toBe('agent-a')
    expect(view.columns.map((column) => column.id)).toEqual([
      'waiting',
      'in-progress',
      'being-checked',
      'blocked',
      'done',
    ])
    expect(view.areas).toEqual(['Ask', 'Zoom'])
  })

  it('counts exceptions on the card, approved and unapproved alike', () => {
    const withExceptions = item({
      id: 'F-020',
      proof: completeProof({
        ownerConfirmation: undefined,
        exceptions: [
          {
            tier: 'tier2',
            sourceBehaviour: 'a',
            targetDifference: 'b',
            reason: 'r',
            approver: 'owner',
          },
          { tier: 'tier2', sourceBehaviour: 'c', targetDifference: 'd', reason: 'r' },
        ],
      }),
    })
    const view = buildWorkView(
      [withExceptions],
      { schemaVersion: 1, entries: [] },
      undefined,
      TRUST,
    )
    const card = view.cards[0]
    expect(card?.exceptionCount).toBe(2)
    expect(card?.unapprovedExceptionCount).toBe(1)
    expect(card?.column).toBe('blocked')
  })
})
