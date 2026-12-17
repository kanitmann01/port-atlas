// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { recordAbsorption } from '../../../src/core/absorption/store.ts'
import { proofDigest } from '../../../src/core/proof/digest.ts'
import { findPortItem, savePortItem } from '../../../src/core/registry/items.ts'
import type { Workspace } from '../../../src/core/workspace/config.ts'
import type { PortItem, ProofRecord } from '../../../src/shared/contracts.ts'
import { verifiedProofFixture } from '../../../src/testing/acceptance-fixture.ts'
import type { StatusReport } from '../api/types.ts'
import type { ScreenProps } from '../shell/screen-props.ts'
import { bootConsole, type ConsoleFixture } from '../test/harness.tsx'
import { BoardBrowser } from './BoardBrowser.tsx'
import { ProofDetailScreen } from './ProofDetailScreen.tsx'

configure({ asyncUtilTimeout: 5000 })
afterEach(cleanup)

const ISO = '2026-12-13T00:00:00.000Z'

function criteria(ids: readonly string[]) {
  return {
    revision: 1,
    entries: ids.map((id) => ({
      id,
      tier: 'tier2' as const,
      currentBehaviour: `old ${id}`,
      expectedBehaviour: `new ${id}`,
      evidence: ['agent-desk:File/zoom.py'],
    })),
    advisorNotes: [],
    approval: { revision: 1, by: 'owner', at: ISO },
  }
}

function baseItem(id: string, ids: readonly string[]): PortItem {
  return {
    schemaVersion: 1,
    id,
    title: `Item ${id}`,
    area: 'Ask',
    parity: 'partial',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [],
    criteria: criteria(ids),
  }
}

function fullMapping() {
  return [
    {
      criterionId: 'C-1',
      coveredBy: [
        { criterionId: 'A-1', checkNames: ['absorb check'], evidence: ['pr-absorb output'] },
      ],
    },
    {
      criterionId: 'C-2',
      coveredBy: [
        { criterionId: 'A-2', checkNames: ['absorb check'], evidence: ['pr-absorb output'] },
      ],
    },
  ]
}

function seedAbsorption(workspace: Workspace, complete: boolean): void {
  const registryDir = workspace.registryDir
  const absorbingBase = baseItem('F-017', ['A-1', 'A-2'])
  const baseProof: ProofRecord = {
    behaviourChecks: [
      { kind: 'unit', name: 'absorb check', result: 'passed', evidence: 'pr-absorb output' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 10, testLoc: 5 },
  }
  const proof = verifiedProofFixture(registryDir, absorbingBase, baseProof, {
    criteriaRevision: 1,
    criteria: ['A-1', 'A-2'],
  })
  savePortItem(registryDir, { ...absorbingBase, proof })
  savePortItem(registryDir, baseItem('F-015', ['C-1', 'C-2']))
  const implementation = proof.authoritativeValidation?.implementationRevision
  if (implementation === undefined) throw new Error('fixture proof has no binding')
  recordAbsorption({
    registryDir,
    itemId: 'F-015',
    absorbingItemId: 'F-017',
    targetRevision: {
      portingRunId: implementation.portingRunId,
      branch: implementation.branch,
      baseCommit: implementation.baseCommit,
      headCommit: implementation.headCommit,
      treeHash: implementation.treeHash,
    },
    proofDigest: proofDigest(proof),
    criteria: complete ? fullMapping() : fullMapping().slice(0, 1),
    decisionRef: 'shared:Decision/adr-a',
    by: 'owner',
    now: () => new Date(ISO),
  })
}

async function boot(complete: boolean): Promise<ConsoleFixture> {
  return bootConsole({
    afterBuild: (workspace) => seedAbsorption(workspace, complete),
  })
}

function statusReport(): StatusReport {
  return {
    workspace: '/unused',
    build: { id: 'build-1', builtAt: ISO, substrate: 'graphify' },
    stale: false,
    nodes: 0,
    repositories: [],
    shared: { nodes: 0, edges: 0, byExtractor: {} },
    totals: { nodes: 0, edges: 0 },
    job: null,
  }
}

function boardProps(fixture: ConsoleFixture): ScreenProps {
  return {
    api: fixture.api,
    status: statusReport(),
    statusError: null,
    onRetryStatus: vi.fn(),
    job: null,
    startBuild: vi.fn(),
    startSync: vi.fn(),
    keyHandler: { current: null },
    onPeek: vi.fn(),
    onOpen: vi.fn(),
    onOpenProof: vi.fn(),
    graphVersion: 0,
    destination: 'board',
    onNavigate: vi.fn(),
    density: 'default',
    onSummary: vi.fn(),
    onChips: vi.fn(),
  }
}

describe('absorption provenance console surfaces', () => {
  it('shows partial coverage, criterion traceability and blockers on proof detail and board', async () => {
    const fixture = await boot(false)
    try {
      render(<ProofDetailScreen api={fixture.api} itemId="F-015" onBack={vi.fn()} />)
      expect(await screen.findByRole('heading', { name: 'Absorption provenance' })).toBeVisible()
      await waitFor(() => {
        expect(document.querySelector('[data-absorption-criterion="C-1"]')).not.toBeNull()
      })
      const covered = document.querySelector('[data-absorption-criterion="C-1"]') as HTMLElement
      const unresolved = document.querySelector('[data-absorption-criterion="C-2"]') as HTMLElement
      expect(covered.getAttribute('data-absorption-status')).toBe('covered')
      expect(covered.textContent).toContain('A-1')
      expect(covered.textContent).toContain('absorb check')
      expect(covered.textContent).toContain('pr-absorb output')
      expect(unresolved.getAttribute('data-absorption-status')).toBe('unresolved')
      expect(unresolved.textContent).toContain('no explicit absorption mapping is recorded')
      expect(screen.queryByRole('button', { name: 'Dispose absorbed item F-015' })).toBeNull()
      expect(document.body.textContent).toContain('Absorbed by: F-017')
      expect(document.body.textContent).toContain('1 covered, 1 unresolved')
      expect(
        document.querySelectorAll('[data-absorption-blocker="global"]').length,
      ).toBeGreaterThan(0)
    } finally {
      cleanup()
      fixture.cleanup()
    }

    const boardFixture = await boot(false)
    try {
      render(<BoardBrowser {...boardProps(boardFixture)} />)
      const blocked = await screen.findByRole('region', { name: /Blocked/ })
      await waitFor(() => {
        expect(blocked.textContent).toContain('F-015')
        expect(blocked.textContent).toContain('Absorbed by F-017')
        expect(blocked.textContent).toContain('no explicit absorption mapping')
      })
    } finally {
      cleanup()
      boardFixture.cleanup()
    }
  })

  it('disposes a fully covered absorbed item from the proof detail as the owner with a decision reference', async () => {
    const fixture = await boot(true)
    try {
      render(<ProofDetailScreen api={fixture.api} itemId="F-015" onBack={vi.fn()} />)
      expect(await screen.findByRole('heading', { name: 'Absorption provenance' })).toBeVisible()
      const button = await screen.findByRole('button', { name: 'Dispose absorbed item F-015' })
      fireEvent.click(button)
      expect(document.body.textContent).toContain('needs an owner decision reference')
      const input = screen.getByLabelText('Owner decision reference')
      fireEvent.change(input, { target: { value: 'shared:Decision/adr-d' } })
      fireEvent.click(screen.getByRole('button', { name: 'Dispose absorbed item F-015' }))
      await waitFor(() => {
        expect(document.body.textContent).toContain(
          'disposed by owner decision shared:Decision/adr-d',
        )
      })
      expect(document.body.textContent).toContain('All criteria were explicitly covered')
      const saved = findPortItem(fixture.workspace.registryDir, 'F-015')
      expect(saved?.absorbedBy?.disposition?.decisionRef).toBe('shared:Decision/adr-d')
    } finally {
      fixture.cleanup()
    }
  })
})
