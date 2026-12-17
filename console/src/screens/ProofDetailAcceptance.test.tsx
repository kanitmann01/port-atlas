// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, configure, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { savePortItem } from '../../../src/core/registry/items.ts'
import type { Workspace } from '../../../src/core/workspace/config.ts'
import type { PortItem, ProofRecord } from '../../../src/shared/contracts.ts'
import {
  acceptanceEvidenceFixture,
  authoritativeValidationFixture,
  productProofQualification,
  writeAcceptanceSuiteFixture,
} from '../../../src/testing/acceptance-fixture.ts'
import { bootConsole } from '../test/harness.tsx'
import { ProofDetailScreen } from './ProofDetailScreen.tsx'

configure({ asyncUtilTimeout: 5000 })
afterEach(cleanup)

const ISO = '2026-12-13T00:00:00.000Z'

function criteria() {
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

function proof(overrides: Partial<ProofRecord> = {}): ProofRecord {
  return {
    behaviourChecks: [
      { kind: 'unit', name: 'implementation zoom test', result: 'passed', evidence: 'pr-1 log' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 4, testLoc: 0 },
    qualification: productProofQualification(),
    authoritativeValidation: authoritativeValidationFixture(),
    independentAcceptance: acceptanceEvidenceFixture({
      itemId: 'F-010',
      inferredReference: true,
    }),
    ...overrides,
  }
}

function item(id: string, proofValue: ProofRecord): PortItem {
  return {
    schemaVersion: 1,
    id,
    title: `Item ${id}`,
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [],
    criteria: criteria(),
    proof: proofValue,
  }
}

function seed(workspace: Workspace): void {
  const evidence = proof().independentAcceptance
  if (evidence !== undefined) writeAcceptanceSuiteFixture(workspace.registryDir, evidence)
  savePortItem(workspace.registryDir, item('F-010', proof()))
  savePortItem(workspace.registryDir, item('F-011', proof({ independentAcceptance: undefined })))
  savePortItem(
    workspace.registryDir,
    item('F-012', proof({ authoritativeValidation: undefined, independentAcceptance: undefined })),
  )
}

describe('proof detail independent acceptance surface', () => {
  it('shows verifier-owned acceptance separately from implementation tests with honest reference provenance', async () => {
    const fixture = await bootConsole({ afterBuild: seed })
    try {
      render(<ProofDetailScreen api={fixture.api} itemId="F-010" onBack={() => undefined} />)
      expect(await screen.findByRole('heading', { name: 'Independent acceptance' })).toBeVisible()
      expect(document.body.textContent).toContain(
        'independent acceptance, not implementation tests',
      )
      expect(document.body.textContent).toContain('verifier verifier-1 (verifier)')
      expect(document.body.textContent).toContain('Suite SUITE-1 v1')
      expect(document.body.textContent).toContain(
        'Reference provenance: inferred-from-specification',
      )
      expect(document.body.textContent).toContain(
        'does not claim independently observed source equivalence',
      )
      expect(document.body.textContent).toContain('case-zoom-follows-pointer (boundary): passed')
      expect(document.body.textContent).toContain('Covered: F-010:zoom-follows-pointer')
      expect(screen.getByText('implementation zoom test')).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('names missing independent acceptance as a blocker on new proofs and marks historical proofs plainly', async () => {
    const fixture = await bootConsole({ afterBuild: seed })
    try {
      const first = render(
        <ProofDetailScreen api={fixture.api} itemId="F-011" onBack={() => undefined} />,
      )
      expect(
        await screen.findByText(
          /Blocker: independent acceptance evidence is missing\. Implementation behaviour checks are not independent acceptance\./,
        ),
      ).toBeVisible()
      expect(document.body.textContent).toContain('atlas run verify --item F-011')
      first.unmount()

      render(<ProofDetailScreen api={fixture.api} itemId="F-012" onBack={() => undefined} />)
      expect(
        await screen.findByText(
          /No independent acceptance evidence is recorded on this historical proof/,
        ),
      ).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)
})
