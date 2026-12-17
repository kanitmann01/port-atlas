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
import { afterEach, describe, expect, it } from 'vitest'
import { combineDiscovery } from '../../../src/core/discovery/combine.ts'
import { appendDiscoveryRecord } from '../../../src/core/discovery/store.ts'
import { GraphStore } from '../../../src/core/graph/store.ts'
import { loadPortItems } from '../../../src/core/registry/items.ts'
import { DB_FILE, repositoryByRole, type Workspace } from '../../../src/core/workspace/config.ts'
import { exportDirOf, pinnedCommit } from '../../../src/extract/build.ts'
import { extractStructuralCandidates } from '../../../src/extract/discovery/structural.ts'
import { ApiError } from '../api/client.ts'
import type { ScopePlanDetailView, ScopePlanPreview, ScopePlanRevision } from '../api/types.ts'
import type { ScreenProps } from '../shell/screen-props.ts'
import { bootConsole, renderConsole } from '../test/harness.tsx'
import { ScopePlanPanel } from './ScopePlanPanel.tsx'

configure({ asyncUtilTimeout: 10000 })

afterEach(cleanup)

const ADJUST_SOURCE: Record<string, string> = {
  'src/expenses/routes.ts':
    "import { saveExpense } from './service'\nimport { addMoney } from '../shared/money'\nrouter.get('/expenses', listExpenses)\nexport function listExpenses() { return addMoney(1, 2) }\nexport function save() { return saveExpense() }\n",
  'src/expenses/reports.ts':
    "router.get('/expenses/reports', listReports)\nexport function listReports() { return [] }\n",
  'src/expenses/service.ts':
    "import { addMoney } from '../shared/money'\nexport function saveExpense() { return addMoney(1, 2) }\n",
  'src/expenses/service.test.ts':
    "import { saveExpense } from './service'\nexport const testValue = saveExpense\n",
  'src/shared/money.ts': 'export function addMoney(a: number, b: number) { return a + b }\n',
}

function seedRecord(workspace: Workspace): void {
  const source = repositoryByRole(workspace.config, 'source')
  const store = new GraphStore(join(workspace.cacheDir, DB_FILE))
  let sourceCommit = 'fixture'
  try {
    const build = store.currentBuild()
    if (build !== null) sourceCommit = pinnedCommit(build.metadata, source.name) ?? 'fixture'
  } finally {
    store.close()
  }
  const exportDir = exportDirOf(workspace, source.name, sourceCommit)
  const structural = extractStructuralCandidates({
    sourceRepo: source.name,
    sourceCommit,
    exportDir,
  })
  const record = combineDiscovery({
    structural,
    runId: 'discovery-scope-console-test',
    generatedAt: '2026-12-16T00:00:00.000Z',
  })
  appendDiscoveryRecord(workspace.registryDir, record)
}

function fakePreview(overrides: Partial<ScopePlanPreview> = {}): ScopePlanPreview {
  return {
    planId: 'plan:src:expenses',
    revision: 1,
    preview: true,
    derivedFrom: {
      kind: 'capability',
      capabilityId: 'cap:src:expenses',
      capabilityName: 'Expenses',
      requestedUnitIds: [],
      requestedFiles: [],
      discoveryRunId: 'run-1',
      discoveryInputDigest: 'a'.repeat(64),
      sourceRepo: 'src',
      sourceCommit: 'pin-a',
      targetRepo: 'tgt',
      targetBaseline: 'pin-t',
      evidenceRevision: 'source:src@pin-a',
      criteriaRevisions: [],
      sourceEvidence: [],
    },
    units: [
      {
        id: 'unit:src:file:src/expenses/routes.ts',
        file: 'src/expenses/routes.ts',
        title: 'routes.ts',
        role: 'route',
        tier: 'tier0',
        symbols: [],
        structuralAnchor: 'expenses',
        dependsOn: [],
        origin: 'selected',
        confidence: 0.8,
        evidence: ['src/expenses/routes.ts:1'],
        uncertainty: [],
      },
    ],
    includedUnitIds: ['unit:src:file:src/expenses/routes.ts'],
    dependencyUnitIds: [],
    directDependencies: [],
    transitiveDependencies: [],
    sharedDependencyUnitIds: [],
    executionOrder: ['unit:src:file:src/expenses/routes.ts'],
    exclusions: [],
    existingTargetFunctionality: [],
    conflicts: [],
    unresolvedDependencies: [],
    blockers: [],
    effort: {
      basis: 'measured-structural-counts',
      units: 1,
      includedUnits: 1,
      dependencyUnits: 0,
      files: 1,
      dependencyEdges: 0,
      executionWaves: 1,
      sharedDependencies: 0,
      transitiveDependencies: 0,
      existingTargetUnits: 0,
      points: null,
      pointsNote: null,
      disclaimer:
        'Measured from the dependency closure only; no duration, velocity or precision is invented.',
    },
    metadata: { title: 'Expenses', notes: null },
    materialFingerprint: 'b'.repeat(64),
    contentDigest: 'c'.repeat(64),
    ...overrides,
  }
}

describe('scope plan panel (ticket 213)', () => {
  it('previews a discovered capability, saves an adjusted draft, approves and creates items', async () => {
    const fixture = await bootConsole({ build: true, sourceFiles: ADJUST_SOURCE })
    try {
      seedRecord(fixture.workspace)
      renderConsole(fixture, {}, '?view=map')
      const discovered = await screen.findByRole('region', { name: 'Discovered capabilities' })
      fireEvent.click(
        await within(discovered).findByRole('button', {
          name: 'Show discovered capability Expenses',
        }),
      )
      const detail = await within(discovered).findByRole('region', {
        name: 'Discovered capability detail for Expenses',
      })
      fireEvent.click(within(detail).getByRole('button', { name: 'Select capability' }))
      await within(discovered).findByRole('region', { name: 'Capability selection for Expenses' })

      const panel = await within(discovered).findByRole('region', { name: 'Scope plan planning' })
      expect(within(panel).getByText(/No scope plan preview yet/)).toBeVisible()
      fireEvent.click(within(panel).getByRole('button', { name: 'Preview scope plan' }))
      expect(await within(panel).findByText(/plan:agent-desk:expenses/)).toBeVisible()
      expect(within(panel).getByText(/Execution order:/)).toBeVisible()
      expect(within(panel).getByText(/Measured units/)).toBeVisible()

      // Adjust: exclude the reports unit with a reason and supply an owner estimate.
      const includeReports = within(panel).getByRole('checkbox', {
        name: 'Include src/expenses/reports.ts',
      })
      fireEvent.click(includeReports)
      const reason = await within(panel).findByLabelText(
        'Exclusion reason for src/expenses/reports.ts',
      )
      fireEvent.change(reason, { target: { value: 'reports wait for phase two' } })
      fireEvent.change(within(panel).getByLabelText('Estimate points'), { target: { value: '4' } })
      fireEvent.change(within(panel).getByLabelText('Estimate note'), {
        target: { value: 'owner estimate based on four units' },
      })
      fireEvent.click(within(panel).getByRole('button', { name: 'Save draft revision' }))

      expect(await within(panel).findByText(/revision 1 \(initial\)/)).toBeVisible()
      expect(
        within(panel).getByText(/src\/expenses\/reports\.ts: reports wait for phase two/),
      ).toBeVisible()
      expect(within(panel).getByText(/Approval is required before scope creation/)).toBeVisible()
      expect(within(panel).getByRole('button', { name: 'Create scope' })).toBeDisabled()

      fireEvent.click(within(panel).getByRole('button', { name: 'Approve revision 1' }))
      await waitFor(() => expect(within(panel).getByText(/Approval valid/)).toBeVisible())
      const createButton = within(panel).getByRole('button', { name: 'Create scope' })
      await waitFor(() => expect(createButton).not.toBeDisabled())
      fireEvent.click(createButton)

      await waitFor(() => expect(within(panel).getByText(/created yes/)).toBeVisible())
      expect(within(panel).getByText(/F-00\d/)).toBeVisible()
      const items = loadPortItems(fixture.workspace.registryDir)
      expect(items).toHaveLength(3)
      expect(items.every((item) => item.scopePlan?.planId === 'plan:agent-desk:expenses')).toBe(
        true,
      )
      expect(items.some((item) => item.unitKey === 'file:agent-desk:src/expenses/reports.ts')).toBe(
        false,
      )
      expect(within(panel).getByRole('list', { name: 'Scope plan revision history' })).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('covers loading, error, stale and conflict/material-change blocker states', async () => {
    let rejectPreview: (error: ApiError) => void = () => {}
    const pendingApi = {
      previewScopePlan: () =>
        new Promise((_resolve, reject) => {
          rejectPreview = reject
        }),
      scopePlan: async () => {
        throw new Error('not called')
      },
    } as unknown as ScreenProps['api']
    const view = render(
      <ScopePlanPanel api={pendingApi} capabilityId="cap:src:expenses" graphVersion={0} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Preview scope plan' }))
    expect(screen.getByText('Loading scope plan preview')).toBeVisible()
    rejectPreview(new ApiError({ code: 'CONSOLE_OFFLINE', message: 'offline', status: 0 }))
    expect(await screen.findByText('The scope plan preview did not load')).toBeVisible()
    expect(screen.getByText('CONSOLE_OFFLINE')).toBeVisible()
    view.unmount()

    const staleApi = {
      previewScopePlan: async () => ({ preview: fakePreview(), blockers: [] }),
    } as unknown as ScreenProps['api']
    const staleView = render(
      <ScopePlanPanel api={staleApi} capabilityId="cap:src:expenses" graphVersion={0} stale />,
    )
    expect(screen.getByText(/Stale: run discovery again before previewing/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Preview scope plan' })).toBeDisabled()
    staleView.unmount()

    const conflictPreview = fakePreview({
      conflicts: [
        {
          id: 'unresolved:module:missing',
          kind: 'unresolved-dependency',
          summary: 'unresolved module dependency missing',
          refs: ['missing'],
        },
      ],
      blockers: ['unresolved module dependency missing'],
    })
    const latestRevision = {
      ...conflictPreview,
      preview: undefined,
      revision: 1,
      createdAt: '2026-12-16T00:00:00.000Z',
      request: {
        capabilityId: 'cap:src:expenses',
        unitIds: [],
        files: [],
        includeUnitIds: [],
        exclusions: [],
        order: null,
        estimatePoints: null,
        estimateNote: null,
        title: null,
        notes: null,
      },
      amendment: {
        classification: 'material',
        requestedClassification: null,
        summary: 'material scope change',
        baseRevision: null,
      },
      provenance: {
        author: {
          identityId: 'owner',
          identityKind: 'owner',
          at: '2026-12-16T00:00:00.000Z',
          decision: 'scope plan revision authored',
        },
        evidenceRevision: 'source:src@pin-a',
        discoveryRunId: 'run-1',
        discoveryInputDigest: 'a'.repeat(64),
        capabilityId: 'cap:src:expenses',
        sourceRepo: 'src',
        sourceCommit: 'pin-a',
        targetRepo: 'tgt',
        targetBaseline: 'pin-t',
        sourceEvidence: [],
        criteriaRevisions: [],
      },
    } as unknown as ScopePlanRevision
    const materialDetail: ScopePlanDetailView = {
      planId: 'plan:src:expenses',
      revisions: [latestRevision],
      approvals: [],
      creations: [],
      latest: latestRevision,
      status: {
        approvalState: 'stale',
        approvedRevision: null,
        created: false,
        createdItemIds: [],
        blockers: [
          'Material change after approval invalidated the previous approval for revision 1; owner renewal is required.',
        ],
      },
    }
    const blockerApi = {
      previewScopePlan: async () => ({
        preview: conflictPreview,
        blockers: conflictPreview.blockers,
      }),
      scopePlan: async () => {
        throw new ApiError({ code: 'ATLAS_SCOPE_PLAN_UNKNOWN', message: 'none', status: 404 })
      },
      amendScopePlan: async () => ({
        plan: materialDetail,
        drift: { blocker: null, code: null, materialFingerprint: null },
      }),
    } as unknown as ScreenProps['api']
    render(<ScopePlanPanel api={blockerApi} capabilityId="cap:src:expenses" graphVersion={0} />)
    fireEvent.click(screen.getByRole('button', { name: 'Preview scope plan' }))
    expect(await screen.findByText(/Conflicts and unresolved items/)).toBeVisible()
    expect(screen.getByText(/unresolved module dependency missing/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Save draft revision' }))
    const blockerRegion = await screen.findByText(
      /Material change after approval invalidated the previous approval/,
    )
    expect(blockerRegion).toBeVisible()
    expect(screen.getByRole('button', { name: 'Create scope' })).toBeDisabled()
  }, 30000)
})
