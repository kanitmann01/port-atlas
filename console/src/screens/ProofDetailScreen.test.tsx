// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { join } from 'node:path'
import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { migrateLegacyProofQualification } from '../../../src/core/board/qualification.ts'
import { recordAgentReturn } from '../../../src/core/board/store.ts'
import { assignQueuedItem, enqueueItem } from '../../../src/core/queue/store.ts'
import { savePortItem } from '../../../src/core/registry/items.ts'
import type { Workspace } from '../../../src/core/workspace/config.ts'
import type { PortItem, ProofRecord } from '../../../src/shared/contracts.ts'
import { legacyProofQualification } from '../../../src/testing/acceptance-fixture.ts'
import { ownerInapplicabilityGateRecord } from '../../../src/testing/inapplicability-fixture.ts'
import { normalizedLeannessFixture } from '../../../src/testing/leanness-fixture.ts'
import { type BootOptions, bootConsole, type ConsoleFixture } from '../test/harness.tsx'
import { ProofDetailScreen } from './ProofDetailScreen.tsx'

configure({ asyncUtilTimeout: 5000 })

const ISO = '2026-12-13T00:00:00.000Z'

afterEach(cleanup)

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
    advisorNotes: [] as Array<{
      id: string
      text: string
      disposition?: { kind: 'waived'; by: string; at: string }
    }>,
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

function tiersAllMatched(): ProofRecord['tiers'] {
  return (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
    tier,
    outcome: (tier === 'tier1' ? 'excepted' : 'matched') as 'matched' | 'excepted',
    sourcePointer: `agent-desk:${tier}`,
    targetPointer: `nexuus-bot:${tier}`,
  }))
}

function proof(overrides: Partial<ProofRecord> = {}): ProofRecord {
  return {
    behaviourChecks: [
      { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-260 test output' },
      {
        kind: 'manual-scenario',
        name: 'zoom feels right',
        result: 'failed',
        evidence: 'manual notes',
      },
    ],
    tiers: tiersAllMatched(),
    exceptions: [
      {
        tier: 'tier1',
        sourceBehaviour: 'old wording',
        targetDifference: 'new wording',
        reason: 'localise',
      },
    ],
    leanness: { singleUseHelpers: ['zoom-helper'], productionLoc: 10, testLoc: 5 },
    qualification: legacyProofQualification(),
    ...overrides,
  }
}

function item(fields: Partial<PortItem> & { id: string }): PortItem {
  return {
    schemaVersion: 1,
    title: `Item ${fields.id}`,
    area: 'Ask',
    parity: 'partial',
    sourceNodeIds: [`agent-desk:File/${fields.id}.py`],
    links: [],
    tickets: [{ number: 260, kind: 'pr' }],
    criteria: approvedCriteria(),
    ...fields,
  }
}

function seed(workspace: Workspace): void {
  const registryDir = workspace.registryDir
  // F-001: returned proof with a failed check (manual), an unapproved
  // exception and an unapproved leanness breach, assigned to agent-a.
  savePortItem(registryDir, item({ id: 'F-001', proof: proof() }))
  // F-002: proof with a missing tier, no exceptions, clean leanness.
  savePortItem(
    registryDir,
    item({
      id: 'F-002',
      proof: proof({
        behaviourChecks: [
          { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-260' },
        ],
        tiers: tiersAllMatched().map((entry) =>
          entry.tier === 'tier3'
            ? {
                tier: 'tier3' as const,
                outcome: 'missing' as const,
                sourcePointer: 'agent-desk:tier3',
              }
            : entry,
        ),
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 1 },
      }),
    }),
  )
  // F-003: criteria with two pending advisor notes, not approved, no proof.
  savePortItem(
    registryDir,
    item({
      id: 'F-003',
      criteria: {
        revision: 1,
        entries: approvedCriteria().entries,
        advisorNotes: [
          { id: 'note-1', text: 'watch pan' },
          { id: 'note-2', text: 'watch resize' },
        ],
      },
    }),
  )
  // F-004: proof that passes apart from owner confirmation and criteria.
  savePortItem(
    registryDir,
    item({
      id: 'F-004',
      proof: proof({
        behaviourChecks: [
          { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-260' },
        ],
        exceptions: [
          {
            tier: 'tier1',
            sourceBehaviour: 'old wording',
            targetDifference: 'new wording',
            reason: 'localise',
            approver: 'owner',
          },
        ],
        leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 1 },
      }),
    }),
  )
  // F-009: nothing recorded yet.
  savePortItem(registryDir, item({ id: 'F-009', criteria: undefined }))
  // F-010: distinct D35 outcomes with rationales and blockers.
  savePortItem(
    registryDir,
    item({
      id: 'F-010',
      proof: {
        behaviourChecks: [
          { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-260' },
        ],
        tiers: [
          {
            tier: 'tier0',
            outcome: 'genuinely-not-applicable',
            sourcePointer: 'agent-desk:File/src/lib.py',
            inapplicability: {
              basis: 'no-capability-layer',
              evidence: ['agent-desk:File/src/lib.py'],
            },
            approver: 'owner',
            gateRecord: ownerInapplicabilityGateRecord(),
          },
          {
            tier: 'tier1',
            outcome: 'mismatched',
            sourcePointer: 'agent-desk:Screen/main',
            targetPointer: 'nexuus-bot:Screen/other',
          },
          {
            tier: 'tier2',
            outcome: 'extraction-unavailable',
            sourcePointer: 'agent-desk:Symbol/parse',
            rationale: 'tier not present in source/target extraction',
          },
          {
            tier: 'tier3',
            outcome: 'missing',
            sourcePointer: 'agent-desk:DataPoint/zoom',
          },
        ],
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 1 },
      },
    }),
  )
  // F-011: historical Migration 1/2 stored excepted extraction gap.
  savePortItem(
    registryDir,
    item({
      id: 'F-011',
      proof: {
        behaviourChecks: [
          { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-260' },
        ],
        tiers: [
          {
            tier: 'tier0',
            outcome: 'excepted',
            sourcePointer: 'agent-desk:File/parser.py',
            targetPointer: 'nexuus-bot:File/parser.ts',
          },
          {
            tier: 'tier1',
            outcome: 'matched',
            sourcePointer: 'agent-desk:tier1',
            targetPointer: 'nexuus-bot:tier1',
          },
          {
            tier: 'tier2',
            outcome: 'matched',
            sourcePointer: 'agent-desk:tier2',
            targetPointer: 'nexuus-bot:tier2',
          },
          {
            tier: 'tier3',
            outcome: 'matched',
            sourcePointer: 'agent-desk:tier3',
            targetPointer: 'nexuus-bot:tier3',
          },
        ],
        exceptions: [
          {
            tier: 'tier0',
            sourceBehaviour: 'source tier not extracted',
            targetDifference: 'target tier not extracted',
            reason: 'tier not present in source/target extraction',
            approver: 'owner',
          },
        ],
        leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 1 },
        ownerConfirmation: { by: 'owner', at: ISO },
      },
    }),
  )
  // F-012: historical vague genuinely-not-applicable claim without structured support.
  savePortItem(
    registryDir,
    item({
      id: 'F-012',
      proof: {
        behaviourChecks: [
          { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-260' },
        ],
        tiers: [
          {
            tier: 'tier0',
            outcome: 'genuinely-not-applicable',
            sourcePointer: 'agent-desk:File/src/lib.py',
            rationale: 'n/a',
          },
          {
            tier: 'tier1',
            outcome: 'matched',
            sourcePointer: 'agent-desk:tier1',
            targetPointer: 'nexuus-bot:tier1',
          },
          {
            tier: 'tier2',
            outcome: 'matched',
            sourcePointer: 'agent-desk:tier2',
            targetPointer: 'nexuus-bot:tier2',
          },
          {
            tier: 'tier3',
            outcome: 'matched',
            sourcePointer: 'agent-desk:tier3',
            targetPointer: 'nexuus-bot:tier3',
          },
        ],
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 1 },
        ownerConfirmation: { by: 'owner', at: ISO },
      },
    }),
  )
  // F-013: structured genuinely-not-applicable awaiting owner approval.
  savePortItem(
    registryDir,
    item({
      id: 'F-013',
      proof: {
        behaviourChecks: [
          { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-260' },
        ],
        tiers: [
          {
            tier: 'tier0',
            outcome: 'genuinely-not-applicable',
            sourcePointer: 'agent-desk:File/src/lib.py',
            inapplicability: {
              basis: 'no-capability-layer',
              evidence: ['agent-desk:File/F-013.py'],
            },
          },
          {
            tier: 'tier1',
            outcome: 'matched',
            sourcePointer: 'agent-desk:tier1',
            targetPointer: 'nexuus-bot:tier1',
          },
          {
            tier: 'tier2',
            outcome: 'matched',
            sourcePointer: 'agent-desk:tier2',
            targetPointer: 'nexuus-bot:tier2',
          },
          {
            tier: 'tier3',
            outcome: 'matched',
            sourcePointer: 'agent-desk:tier3',
            targetPointer: 'nexuus-bot:tier3',
          },
        ],
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 1 },
      },
    }),
  )
  // F-014: genuine-not-applicable with wrong basis and placeholder evidence.
  savePortItem(
    registryDir,
    item({
      id: 'F-014',
      proof: {
        behaviourChecks: [
          { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-260' },
        ],
        tiers: [
          {
            tier: 'tier0',
            outcome: 'genuinely-not-applicable',
            sourcePointer: 'agent-desk:File/src/lib.py',
            inapplicability: {
              basis: 'no-data-point-layer',
              evidence: ['x'],
            },
          },
          {
            tier: 'tier1',
            outcome: 'matched',
            sourcePointer: 'agent-desk:tier1',
            targetPointer: 'nexuus-bot:tier1',
          },
          {
            tier: 'tier2',
            outcome: 'matched',
            sourcePointer: 'agent-desk:tier2',
            targetPointer: 'nexuus-bot:tier2',
          },
          {
            tier: 'tier3',
            outcome: 'matched',
            sourcePointer: 'agent-desk:tier3',
            targetPointer: 'nexuus-bot:tier3',
          },
        ],
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 1 },
      },
    }),
  )
  // F-015: non-owner gate record on a genuine-not-applicable claim, repairable by the owner.
  savePortItem(
    registryDir,
    item({
      id: 'F-015',
      proof: {
        behaviourChecks: [
          { kind: 'unit', name: 'zoom works', result: 'passed', evidence: 'pr-260' },
        ],
        tiers: [
          {
            tier: 'tier0',
            outcome: 'genuinely-not-applicable',
            sourcePointer: 'agent-desk:File/F-015.py',
            inapplicability: {
              basis: 'no-capability-layer',
              evidence: ['agent-desk:File/F-015.py'],
            },
            approver: 'delegate-dana',
            gateRecord: ownerInapplicabilityGateRecord({
              identityId: 'delegate-dana',
              identityKind: 'delegated-operator',
              delegatedAuthority: 'grant-1',
            }),
          },
          {
            tier: 'tier1',
            outcome: 'matched',
            sourcePointer: 'agent-desk:tier1',
            targetPointer: 'nexuus-bot:tier1',
          },
          {
            tier: 'tier2',
            outcome: 'matched',
            sourcePointer: 'agent-desk:tier2',
            targetPointer: 'nexuus-bot:tier2',
          },
          {
            tier: 'tier3',
            outcome: 'matched',
            sourcePointer: 'agent-desk:tier3',
            targetPointer: 'nexuus-bot:tier3',
          },
        ],
        exceptions: [],
        leanness: { singleUseHelpers: [], productionLoc: 1, testLoc: 1 },
      },
    }),
  )
  for (const id of ['F-001', 'F-002', 'F-004']) {
    migrateLegacyProofQualification({
      registryDir,
      itemId: id,
      identity: 'owner',
      by: 'owner',
    })
  }
  for (const id of ['F-001', 'F-002', 'F-004']) {
    enqueueItem({ registryDir, itemId: id, now: () => new Date(ISO) })
  }
  assignQueuedItem({
    registryDir,
    itemId: 'F-001',
    agentId: 'agent-a',
    sourcePath: join(registryDir, 'source'),
    targetPath: join(registryDir, 'target'),
    now: () => new Date(ISO),
  })
}

async function boot(options: BootOptions = {}): Promise<ConsoleFixture> {
  return bootConsole({
    afterBuild: seed,
    sourceFiles: {
      'src/app.py': 'def hello(name):\n    return "hi " + name\n',
      'src/util.py': 'def add(a, b):\n    return a + b\n',
      'F-013.py': 'ask 1\n',
      'F-015.py': 'ask 2\n',
      ...options.sourceFiles,
    },
    ...options,
  })
}

function bodyText(): string {
  return document.body.textContent ?? ''
}

function renderProof(fixture: ConsoleFixture, itemId: string) {
  const onBack = vi.fn()
  const result = render(<ProofDetailScreen api={fixture.api} itemId={itemId} onBack={onBack} />)
  return { ...result, onBack }
}

describe('the proof detail screen (real in-process handler)', () => {
  it('shows evidence first in gate order, both labelled vocabularies, then gates end to end', async () => {
    const fixture = await boot()
    try {
      renderProof(fixture, 'F-001')
      expect(await screen.findByText('zoom works')).toBeVisible()

      // Behaviour checks with outcomes and evidence pointers.
      const screen_ = screen
      expect(screen_.getByText('zoom works')).toBeVisible()
      expect(screen_.getByText(/pr-260 test output/)).toBeVisible()
      expect(screen_.getAllByText('Passed').length).toBeGreaterThan(0)
      expect(screen_.getByText('Failed')).toBeVisible()
      expect(screen_.getByText('zoom feels right')).toBeVisible()

      // Tier conformance: matched and excepted outcomes with pointers.
      expect(screen_.getAllByText('Tier 0 capability').length).toBeGreaterThan(0)
      expect(screen_.getAllByText('Tier 1 component').length).toBeGreaterThan(0)
      expect(screen_.getByText('Outcome: excepted')).toBeVisible()
      expect(screen_.getAllByText('Tier 3 data points').length).toBeGreaterThan(0)

      // Exception with old behaviour, new behaviour and reason allowed.
      expect(screen_.getByText(/Old behaviour:/)).toBeVisible()
      expect(screen_.getByText(/New behaviour:/)).toBeVisible()
      expect(screen_.getAllByText(/localise/).length).toBeGreaterThan(0)

      // Leanness recording.
      expect(screen_.getByText(/Single-use helpers: zoom-helper/)).toBeVisible()
      expect(screen_.getByText(/Production 10 lines, test 5 lines/)).toBeVisible()
      expect(
        screen_.getByText(/Normalized measures not recorded for this historical proof/),
      ).toBeVisible()

      // Queue state, criteria revision and gate, both vocabularies labelled.
      expect(bodyText()).toContain('Queue state: assigned')
      expect(screen_.getByText(/agent-a/)).toBeVisible()
      expect(screen_.getAllByText(/revision 1/).length).toBeGreaterThan(0)
      expect(bodyText()).toContain('Board column: Blocked')
      expect(bodyText()).toContain('Lifecycle status, derived without ticket facts: In review')

      // Gate order in reading order: headings run behaviour to gates, and
      // the evidence precedes the confirm control in the document.
      const headings = screen_
        .getAllByRole('heading', { level: 2 })
        .map((heading) => heading.textContent)
      expect(headings).toEqual([
        'Behaviour checks',
        'Independent acceptance',
        'Tier conformance',
        'Exceptions',
        'Leanness',
        'Queue state, criteria state and status vocabularies',
        'Absorption provenance',
        'Criteria editor',
        'Gate actions',
      ])
      const behaviourHeading = screen_.getByRole('heading', { name: 'Behaviour checks' })
      const confirmButton = screen_.getByRole('button', { name: 'Confirm done' })
      expect(
        behaviourHeading.compareDocumentPosition(confirmButton) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
      expect(bodyText()).toContain('Evidence for “new wording”')

      // Confirming now renders the blocked refusal with its anatomy lines.
      fireEvent.click(confirmButton)
      expect(await screen_.findByText('ATLAS_BOARD_GATE_BLOCKED')).toBeVisible()
      expect(bodyText()).toContain('Gate: proof gate')
      expect(bodyText()).toContain('Current criteria revision: 1')
      expect(bodyText()).toContain('resolve the named proof blocker')
      expect(
        screen_.getAllByText(/behaviour check "zoom feels right" failed/).length,
      ).toBeGreaterThan(0)

      // Approvals record the owner (single-owner identity) on the surface.
      fireEvent.click(screen_.getByRole('button', { name: /Approve exception new wording/ }))
      await waitFor(() =>
        expect(screen_.getAllByText(/Approved by owner/).length).toBeGreaterThan(0),
      )
      fireEvent.click(screen_.getByRole('button', { name: 'Approve leanness breach' }))
      await waitFor(() =>
        expect(screen_.getAllByText(/Leanness breach approved by owner/).length).toBeGreaterThan(0),
      )

      // The failed manual check still blocks confirmation with its next step.
      fireEvent.click(screen_.getByRole('button', { name: 'Confirm done' }))
      expect(await screen_.findAllByText(/behaviour check "zoom feels right" failed/)).toBeTruthy()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('renders normalized leanness categories, duplicates and compatibility surfaces honestly', async () => {
    const fixture = await boot()
    try {
      const normalized = normalizedLeannessFixture()
      savePortItem(
        fixture.workspace.registryDir,
        item({
          id: 'F-010',
          proof: proof({
            leanness: {
              singleUseHelpers: ['zoom-helper'],
              productionLoc: 10,
              testLoc: 5,
              normalized,
            },
          }),
        }),
      )
      renderProof(fixture, 'F-010')
      expect(
        await screen.findByText(/Normalized final tree: authored implementation 2 file\(s\)/),
      ).toBeVisible()
      expect(bodyText()).toContain('generated artifacts 1 file(s), 4 line(s) reported separately')
      expect(bodyText()).toContain('Cumulative diff churn: total +20 added, -1 deleted')
      expect(bodyText()).toContain('src/twin.js duplicates src/twin.ts (runtime-twin, 3 line(s))')
      expect(bodyText()).toContain('required public API 1, unnecessary 1')
      expect(bodyText()).toContain('required alias keepAlias -> greet in src/surface.ts')
      expect(
        screen.queryByText(/Normalized measures not recorded for this historical proof/),
      ).toBeNull()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('confirms done end to end and records who, when and the criteria revision', async () => {
    const fixture = await boot()
    try {
      renderProof(fixture, 'F-004')
      await screen.findByText('zoom works')
      fireEvent.click(screen.getByRole('button', { name: 'Confirm done' }))
      const confirmed = await screen.findByText(/Confirmed done by owner at \d{4}-\d{2}-\d{2}T/)
      expect(confirmed.textContent).toContain('criteria revision 1')
      expect(screen.getByText(/single-owner console identity/)).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('names a missing tier as a blocker with its next step', async () => {
    const fixture = await boot()
    try {
      renderProof(fixture, 'F-002')
      expect(await screen.findByText('Outcome: missing')).toBeVisible()
      expect(screen.getAllByText(/Tier 3 data points is missing/).length).toBeGreaterThan(0)
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows the distinct D35 outcomes with rationale and names extraction-unavailable as a blocker', async () => {
    const fixture = await boot()
    try {
      renderProof(fixture, 'F-010')
      expect(await screen.findByText('Outcome: genuinely-not-applicable')).toBeVisible()
      expect(screen.getByText('Outcome: mismatched')).toBeVisible()
      expect(screen.getByText('Outcome: extraction-unavailable')).toBeVisible()
      expect(screen.getByText('Outcome: missing')).toBeVisible()
      expect(
        screen.getByText(/Rationale: No tier 0 capability layer applies to the source\./),
      ).toBeVisible()
      expect(
        screen.getByText(/Rationale: tier not present in source\/target extraction/),
      ).toBeVisible()
      expect(screen.getByText(/Inapplicability support: basis no-capability-layer/)).toBeVisible()
      expect(bodyText()).toContain('Inapplicability approved by owner')
      expect(bodyText()).toContain('Tier 1 component (tier1) is mismatched')
      expect(bodyText()).toContain('Tier 2 code connections (tier2) is extraction-unavailable')
      expect(bodyText()).toContain('Tier 3 data points is missing expected functionality')
      expect(bodyText()).not.toContain('Tier 0 capability (tier0) is')
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows a historical vague genuinely-not-applicable claim as invalid support and blocked', async () => {
    const fixture = await boot()
    try {
      renderProof(fixture, 'F-012')
      expect(await screen.findByText('Outcome: genuinely-not-applicable')).toBeVisible()
      expect(screen.getByText('Rationale: n/a')).toBeVisible()
      expect(
        screen.getByText(
          /Inapplicability support invalid or unverifiable: it needs structured inapplicability support/,
        ),
      ).toBeVisible()
      expect(bodyText()).toContain(
        'Tier 0 capability (tier0) is genuinely-not-applicable without a supporting rationale',
      )
      expect(bodyText()).toContain('structured support required')
      expect(bodyText()).toContain('Cannot approve:')
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows an inline warning for wrong inapplicability basis or placeholder evidence and refuses approval', async () => {
    const fixture = await boot()
    try {
      renderProof(fixture, 'F-014')
      expect(await screen.findByText('Outcome: genuinely-not-applicable')).toBeVisible()
      expect(
        screen.getByText(
          /Inapplicability support invalid or unverifiable: its inapplicability basis must be no-capability-layer/,
        ),
      ).toBeVisible()
      expect(bodyText()).toContain('Cannot approve: its inapplicability basis must be')
      expect(screen.queryByRole('button', { name: /Approve inapplicability/ })).toBeNull()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows structured inapplicability pending owner approval and records the owner approval action', async () => {
    const fixture = await boot()
    try {
      renderProof(fixture, 'F-013')
      expect(await screen.findByText('Outcome: genuinely-not-applicable')).toBeVisible()
      expect(bodyText()).toContain('Inapplicability support present; owner approval pending')
      expect(bodyText()).toContain(
        'Tier 0 capability (tier0) is genuinely-not-applicable without owner approval of its structured support',
      )
      const button = await screen.findByRole('button', {
        name: 'Approve inapplicability Tier 0 capability',
      })
      fireEvent.click(button)
      expect(
        await screen.findByText(/Tier 0 capability inapplicability approved by owner/),
      ).toBeVisible()
      expect((await screen.findAllByText(/Approved by owner/)).length).toBeGreaterThan(0)
      expect(bodyText()).not.toContain(
        'Tier 0 capability (tier0) is genuinely-not-applicable without owner approval',
      )
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows an invalid non-owner approval as unapproved and lets the owner re-ratify it', async () => {
    const fixture = await boot()
    try {
      renderProof(fixture, 'F-015')
      expect(await screen.findByText('Outcome: genuinely-not-applicable')).toBeVisible()
      expect(bodyText()).toContain(
        'Inapplicability approval invalid: inapplicability approval was recorded by delegated-operator identity delegate-dana, not the human owner',
      )
      expect(bodyText()).toContain('Existing approval invalid')
      const button = await screen.findByRole('button', {
        name: 'Approve inapplicability Tier 0 capability',
      })
      fireEvent.click(button)
      expect(
        await screen.findByText(/Tier 0 capability inapplicability approved by owner/),
      ).toBeVisible()
      expect(bodyText()).not.toContain('Inapplicability approval invalid')
      expect((await screen.findAllByText(/Approved by owner/)).length).toBeGreaterThan(0)
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('labels a historical legacy excepted extraction gap honestly without reclassifying it', async () => {
    const fixture = await boot()
    try {
      renderProof(fixture, 'F-011')
      expect(await screen.findByText('Outcome: excepted')).toBeVisible()
      expect(
        screen.getByText(/Legacy outcome: stored excepted for an extraction gap; not reclassified/),
      ).toBeVisible()
      expect(
        screen.getByText(/Legacy extraction-gap record: stored under the old `excepted` outcome/),
      ).toBeVisible()
      expect(bodyText()).toContain(
        'Tier 0 capability (tier0) is legacy excepted for an extraction gap',
      )
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('refuses a gate action on a stale digest after a second return, then proceeds after re-read', async () => {
    const fixture = await boot()
    try {
      renderProof(fixture, 'F-001')
      await screen.findByText('zoom works')
      const approve = screen.getByRole('button', { name: /Approve exception new wording/ })

      // The same holder returns again with changed evidence; approvals strip.
      const second = proof()
      second.behaviourChecks = [
        { kind: 'unit', name: 'zoom works differently', result: 'passed', evidence: 'pr-261' },
      ]
      recordAgentReturn({
        registryDir: fixture.workspace.registryDir,
        itemId: 'F-001',
        by: 'agent-a',
        proof: second,
        expectedCriteriaRevision: 1,
        now: () => new Date(ISO),
      })

      fireEvent.click(approve)
      expect(await screen.findByText('ATLAS_BOARD_STALE_PROOF_DIGEST')).toBeVisible()
      expect(screen.getByText(/Stale proof: the proof changed since you read it/)).toBeVisible()
      expect(screen.getByText(/New behaviour:/)).toBeVisible()

      // The newer proof is preserved server-side, approvals stripped.
      const read = await fixture.api.item('F-001')
      expect(read.proof?.behaviourChecks[0]?.name).toBe('zoom works differently')
      expect(read.proof?.exceptions[0]?.approver).toBeUndefined()

      // Re-reading shows the newer evidence and the fresh digest proceeds.
      fireEvent.click(screen.getAllByRole('button', { name: 'Re-read proof' })[0] as HTMLElement)
      expect(await screen.findByText('zoom works differently')).toBeVisible()
      await waitFor(() => expect(screen.queryByText('ATLAS_BOARD_STALE_PROOF_DIGEST')).toBeNull())
      fireEvent.click(screen.getByRole('button', { name: /Approve exception new wording/ }))
      await waitFor(() => expect(screen.getByText(/Approved by owner/)).toBeVisible())
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('renders the blocked refusal from the criteria gate, not the digest guard, after a redraft', async () => {
    const fixture = await boot()
    try {
      renderProof(fixture, 'F-004')
      await screen.findByText('zoom works')
      // Redraft criteria server-side: revision 2, unapproved. The digest
      // excludes criteria, so only the criteria gate can refuse.
      await fixture.api.saveCriteriaDraft('F-004', {
        expectedRevision: 1,
        entries: [
          {
            id: 'zoom-follows-pointer',
            tier: 'tier2',
            currentBehaviour: 'Zoom centres on the canvas centre',
            expectedBehaviour: 'Zoom centres on the pointer from the corner',
            evidence: ['agent-desk:File/zoom.py'],
          },
        ],
      })
      fireEvent.click(screen.getByRole('button', { name: 'Confirm done' }))
      expect(await screen.findByText('ATLAS_BOARD_GATE_BLOCKED')).toBeVisible()
      expect(bodyText()).toContain('Gate: criteria gate')
      expect(bodyText()).toContain('Current criteria revision: 2')
      expect(bodyText()).toContain('criteria revision 2 is not approved')
      expect(bodyText()).toContain('approve the current criteria revision in the criteria editor')
      expect(screen.queryByText('ATLAS_BOARD_STALE_PROOF_DIGEST')).toBeNull()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('explains the proof digest in plain words beside its hex value', async () => {
    const fixture = await boot()
    try {
      renderProof(fixture, 'F-003')
      expect(await screen.findByText(/fingerprint of this proof record/)).toBeVisible()
      expect(screen.getByText(/changes when new proof is returned/)).toBeVisible()
      expect(screen.getByText(/can never land on proof you did not see/)).toBeVisible()
      expect(screen.getByText(/atlas run prove --item F-003/)).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('edits criteria only here: attach, waive, convert, save and approve, preserving typed text', async () => {
    const fixture = await boot()
    try {
      renderProof(fixture, 'F-003')
      await screen.findByText(/watch pan/)
      expect(screen.getByText(/watch pan/)).toBeVisible()

      // Attach a new advisor note through this surface only.
      fireEvent.change(screen.getByLabelText('Advisor note id (your own short name)'), {
        target: { value: 'note-9' },
      })
      fireEvent.change(screen.getByLabelText('Advisor note text'), {
        target: { value: 'watch the resize race' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Attach advisor note' }))
      expect(await screen.findByText(/watch the resize race/)).toBeVisible()

      // Waive note-2 with a reason; the typed reason survives the write.
      fireEvent.change(screen.getByLabelText(/Waive reason for advisor note note-2/), {
        target: { value: 'covered by the pan check' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Waive advisor note note-2' }))
      expect(await screen.findByText(/Waived by owner at .*covered by the pan check/)).toBeVisible()

      // Convert note-1 to the existing named check.
      fireEvent.click(screen.getByRole('button', { name: 'Convert advisor note note-1' }))
      expect(
        await screen.findByText(/Converted to criterion zoom-follows-pointer by owner at/),
      ).toBeVisible()

      // Waive the attached note too, so the gate can pass at approval.
      fireEvent.click(screen.getByRole('button', { name: 'Waive advisor note note-9' }))
      expect(await screen.findByText(/Waived by owner at/)).toBeVisible()

      // Invalid save: typed text survives and the field names the fix.
      const expected = screen.getByLabelText('Criterion 1 expected behaviour')
      fireEvent.change(screen.getByLabelText('Criterion 1 current behaviour'), {
        target: { value: 'typed current behaviour survives' },
      })
      fireEvent.change(expected, { target: { value: '' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save criteria draft' }))
      expect(await screen.findByText(/1 field needs attention/)).toBeVisible()
      expect(screen.getByText('Say what the new behaviour must do, then save again.')).toBeVisible()
      expect(screen.getByLabelText('Criterion 1 current behaviour')).toHaveValue(
        'typed current behaviour survives',
      )

      // Fix and save: a new revision, approval cleared until approved again.
      fireEvent.change(expected, { target: { value: 'Zoom centres on the pointer' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save criteria draft' }))
      expect(await screen.findByText(/Saved criteria revision \d+ as owner/)).toBeVisible()

      // Approve the current revision; who and when are recorded.
      const approveButton = await screen.findByRole('button', {
        name: /Approve criteria revision \d+/,
      })
      fireEvent.click(approveButton)
      expect(await screen.findByText(/Approved by owner at \d{4}-\d{2}-\d{2}T/)).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('refuses a stale criteria save with the draft preserved beside the current revision', async () => {
    const fixture = await boot()
    try {
      renderProof(fixture, 'F-003')
      await screen.findByText(/watch pan/)
      // A newer revision lands server-side while this editor is open.
      await fixture.api.saveCriteriaDraft('F-003', {
        expectedRevision: 1,
        entries: [
          {
            id: 'zoom-follows-pointer',
            tier: 'tier2',
            currentBehaviour: 'Zoom centres on the canvas centre',
            expectedBehaviour: 'newer server behaviour',
            evidence: ['agent-desk:File/zoom.py'],
          },
        ],
        advisorNotes: [
          { id: 'note-1', text: 'watch pan' },
          { id: 'note-2', text: 'watch resize' },
        ],
      })
      const expected = screen.getByLabelText('Criterion 1 expected behaviour')
      fireEvent.change(expected, { target: { value: 'my draft behaviour' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save criteria draft' }))

      expect(await screen.findByText('ATLAS_CRITERIA_STALE_REVISION')).toBeVisible()
      expect(screen.getByText(/Current criteria, revision 2/)).toBeVisible()
      expect(screen.getAllByText(/newer server behaviour/).length).toBeGreaterThan(0)
      expect(screen.getAllByText(/my draft behaviour/).length).toBeGreaterThan(0)
      expect(expected).toHaveValue('my draft behaviour')

      // Re-reading is required: load the current revision, then the editor
      // holds the server text at the new expected revision.
      // Re-query on each retry: loading the current revision reseeds the
      // editor rows under stable keys, remounting the field element.
      await waitFor(() => {
        const loadCurrent = screen.queryByRole('button', {
          name: 'Load current criteria into editor',
        })
        if (loadCurrent !== null) fireEvent.click(loadCurrent)
        expect(screen.getByLabelText('Criterion 1 expected behaviour')).toHaveValue(
          'newer server behaviour',
        )
      })
      expect(screen.getByText(/editor now holds the current criteria revision 2/)).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows first-run blockers for an item with no proof and no criteria, and drafts revision 1', async () => {
    const fixture = await boot()
    try {
      renderProof(fixture, 'F-009')
      await screen.findByText(/no criteria are recorded/)
      expect(screen.getAllByText(/Blocker: no proof record/).length).toBeGreaterThan(0)
      expect(screen.getByText(/no criteria are recorded for this item yet/)).toBeVisible()
      // The no-proof tier explanation defines all six D35 outcomes in
      // plain words, matching the reference wording.
      expect(screen.getByText(/judged with one of six outcomes/)).toBeVisible()
      expect(screen.getByText(/matched means the new code/)).toBeVisible()
      expect(screen.getByText(/mismatched means conformance contradicts/)).toBeVisible()
      expect(screen.getByText(/genuinely-not-applicable means the tier structurally/)).toBeVisible()
      expect(
        screen.getByText(/extraction-unavailable means the tier could not be extracted/),
      ).toBeVisible()
      expect(screen.getByText(/missing means expected functionality is absent/)).toBeVisible()
      expect(screen.getByText(/excepted means a deliberate difference/)).toBeVisible()
      expect(screen.getByText(/Legacy stored records keep their/)).toBeVisible()
      expect(screen.getByText(/Exception gate is closed/)).toBeVisible()
      expect(screen.getByText(/Owner confirmation gate is closed/)).toBeVisible()
      // No search on this surface: one item, missing parts named as blockers.
      expect(screen.queryByRole('textbox', { name: /Search/ })).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: 'Add a criterion' }))
      fireEvent.change(screen.getByLabelText('Criterion 1 id'), {
        target: { value: 'first-check' },
      })
      fireEvent.change(screen.getByLabelText('Criterion 1 current behaviour'), {
        target: { value: 'Old behaviour' },
      })
      fireEvent.change(screen.getByLabelText('Criterion 1 expected behaviour'), {
        target: { value: 'New behaviour' },
      })
      fireEvent.click(screen.getByRole('button', { name: 'Save criteria draft' }))
      expect(await screen.findByText(/Saved criteria revision 1 as owner/)).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('keeps reading order in the editor fields and focus visible on gate actions', async () => {
    const fixture = await boot()
    try {
      renderProof(fixture, 'F-003')
      await screen.findByText(/watch pan/)
      const editor = screen.getByRole('region', { name: 'Criteria editor' })
      const names = within(editor)
        .getAllByRole('textbox')
        .map((field) => field.getAttribute('aria-label'))
        .filter((name) => name?.startsWith('Criterion 1'))
      expect(names).toEqual([
        'Criterion 1 id',
        'Criterion 1 current behaviour',
        'Criterion 1 expected behaviour',
        'Criterion 1 evidence, one pointer per line',
      ])
      for (const element of document.querySelectorAll('[tabindex]')) {
        expect(Number(element.getAttribute('tabindex'))).toBeLessThanOrEqual(0)
      }
      const save = screen.getByRole('button', { name: 'Save criteria draft' }) as HTMLElement
      save.focus()
      expect(document.activeElement).toBe(save)
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows a skeleton in gate order while loading, then the record', async () => {
    const fixture = await boot({ latencyMs: 800 })
    try {
      renderProof(fixture, 'F-001')
      expect(screen.getByRole('status', { name: 'Loading the proof detail' })).toBeVisible()
      expect(await screen.findByText('zoom works')).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows an error with retry and recovers when the server answers again', async () => {
    const fixture = await boot()
    try {
      fixture.setOffline(true)
      renderProof(fixture, 'F-001')
      expect(await screen.findByText('The proof detail did not load')).toBeVisible()
      fixture.setOffline(false)
      fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }))
      expect(await screen.findByText('zoom works')).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('keeps the read proof on screen when a re-read fails', async () => {
    const fixture = await boot()
    try {
      renderProof(fixture, 'F-001')
      expect(await screen.findByText('zoom works')).toBeVisible()
      fixture.setOffline(true)
      fireEvent.click(screen.getAllByRole('button', { name: 'Re-read proof' })[0] as HTMLElement)
      expect(
        await screen.findByText(/The proof on screen is from the last successful read/),
      ).toBeVisible()
      expect(screen.getByText('zoom works')).toBeVisible()
      fixture.setOffline(false)
    } finally {
      fixture.cleanup()
    }
  }, 60000)
})
