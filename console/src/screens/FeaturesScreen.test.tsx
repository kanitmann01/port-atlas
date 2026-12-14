// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { saveFeatures } from '../../../src/core/registry/features.ts'
import type { Workspace } from '../../../src/core/workspace/config.ts'
import type { DiscoveredFeature } from '../../../src/shared/proposal.ts'
import { SelectUnitAction } from '../shell/SelectUnitAction.tsx'
import { bootConsole, renderConsole } from '../test/harness.tsx'

configure({ asyncUtilTimeout: 5000 })

afterEach(cleanup)

const ISO = '2026-12-13T00:00:00.000Z'

function feature(fields: Partial<DiscoveredFeature> & { id: string }): DiscoveredFeature {
  return {
    signature: `tier2|${fields.id}|agent-desk:Symbol/fetchInbox()`,
    tier: 'tier2',
    title: 'Fetch inbox listing',
    area: 'inbox',
    sourceNodeIds: ['agent-desk:Symbol/fetchInbox()'],
    evidence: ['agent-desk:src/multi.ts:1'],
    confidence: 0.8,
    proposalKey: 'run-x/P-001',
    acceptedAt: ISO,
    acceptedBy: 'owner',
    ...fields,
  }
}

function seedFeatures(workspace: Workspace): void {
  saveFeatures(workspace.registryDir, [
    feature({ id: 'DF-001', rationale: 'The inbox list is the entry point.' }),
    feature({
      id: 'DF-002',
      signature: 'tier2|DF-002|agent-desk:Symbol/other()',
      title: 'Export report file',
      sourceNodeIds: ['agent-desk:Symbol/other()'],
      evidence: ['agent-desk:src/other.py:3'],
    }),
  ])
}

describe('the features destination (ticket 155)', () => {
  it('browses discovered features with evidence and coverage, and searches them', async () => {
    const fixture = await bootConsole({ build: true, afterBuild: seedFeatures })
    try {
      renderConsole(fixture, {}, '?view=features')
      expect((await screen.findAllByText('Fetch inbox listing')).length).toBeGreaterThan(0)
      expect(screen.getAllByText('Export report file').length).toBeGreaterThan(0)
      // The detail names evidence, coverage in words and the source node.
      const detail = await screen.findByRole('region', { name: /Feature detail for DF-001/ })
      expect(detail.textContent).toContain('agent-desk:src/multi.ts:1')
      expect(detail.textContent).toContain('Coverage uncovered')
      expect(detail.textContent).toContain('agent-desk:Symbol/fetchInbox()')
      expect(detail.textContent).toContain('The inbox list is the entry point.')

      // Search narrows the list to the matching feature only.
      fireEvent.change(screen.getByLabelText('Search features'), {
        target: { value: 'export report' },
      })
      await waitFor(() => expect(screen.queryByText('Fetch inbox listing')).toBeNull())
      expect(screen.getAllByText('Export report file').length).toBeGreaterThan(0)
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('says what goes here when no feature is recorded yet', async () => {
    const fixture = await bootConsole({ build: true })
    try {
      renderConsole(fixture, {}, '?view=features')
      expect(await screen.findByText('No discovered features yet')).toBeVisible()
      expect(screen.getByRole('button', { name: 'Open Review' })).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('selects by feature id through the items select route', async () => {
    const fixture = await bootConsole({ build: true })
    try {
      const calls: Array<{ nodeIds: readonly string[]; featureIds: readonly string[] }> = []
      const api = {
        ...fixture.api,
        selectUnit: async (nodeIds: readonly string[], featureIds: readonly string[] = []) => {
          calls.push({ nodeIds, featureIds })
          return { kind: 'unit' as const, itemId: 'F-001', unitKey: 'file:x', sourceNodeIds: [] }
        },
      }
      const onOpenProof = vi.fn()
      render(<SelectUnitAction api={api} featureId="DF-001" onOpenProof={onOpenProof} />)
      fireEvent.click(
        await screen.findByRole('button', { name: 'Select this feature as migration unit' }),
      )
      await waitFor(() => expect(onOpenProof).toHaveBeenCalledWith('F-001'))
      expect(calls).toEqual([{ nodeIds: [], featureIds: ['DF-001'] }])
    } finally {
      fixture.cleanup()
    }
  }, 60000)
})
