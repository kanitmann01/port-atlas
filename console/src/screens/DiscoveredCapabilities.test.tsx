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
import { DB_FILE, repositoryByRole, type Workspace } from '../../../src/core/workspace/config.ts'
import { exportDirOf, pinnedCommit } from '../../../src/extract/build.ts'
import { extractStructuralCandidates } from '../../../src/extract/discovery/structural.ts'
import {
  type CapabilitySelection,
  capabilitySelectionSchema,
  type DiscoveryRecord,
  discoveryRecordSchema,
} from '../../../src/shared/discovery.ts'
import { ApiError } from '../api/client.ts'
import type { DiscoveryView } from '../api/types.ts'
import type { ScreenProps } from '../shell/screen-props.ts'
import { bootConsole, renderConsole } from '../test/harness.tsx'
import { DiscoveredCapabilities } from './DiscoveredCapabilities.tsx'

configure({ asyncUtilTimeout: 5000 })

afterEach(cleanup)

const WEB_SOURCE: Record<string, string> = {
  'src/expenses/routes.ts':
    "import { saveExpense } from './service'\nrouter.get('/expenses', listExpenses)\nexport function listExpenses() { return saveExpense() }\n",
  'src/expenses/service.ts':
    "import { addMoney } from '../shared/money'\nexport function saveExpense() { return addMoney(1, 2) }\n",
  'src/expenses/service.test.ts':
    "import { saveExpense } from './service'\nexport const testValue = saveExpense\n",
  'src/receipts/routes.ts':
    "router.get('/receipts', listReceipts)\nrouter.get('/reports', listReports)\nexport function listReceipts() { return [] }\nexport function listReports() { return [] }\n",
  'src/reports/routes.ts':
    "router.get('/reports', otherReports)\nexport function otherReports() { return [] }\n",
  'src/shared/money.ts': 'export function addMoney(a: number, b: number) { return a + b }\n',
}

/** Build and store a deterministic discovery record over a throwaway source. */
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
    runId: 'discovery-console-test',
    generatedAt: '2026-12-16T00:00:00.000Z',
  })
  appendDiscoveryRecord(workspace.registryDir, record)
}

describe('discovered capabilities on the Port map (ticket 212)', () => {
  it('shows no-record state, runs discovery and reloads the record', async () => {
    const fixture = await bootConsole({ build: true })
    try {
      renderConsole(fixture, {}, '?view=map')
      expect(await screen.findByText(/No capability discovery record yet/)).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Run discovery' }))
      expect(await screen.findByRole('button', { name: 'Run discovery again' })).toBeVisible()
      expect(await screen.findByText(/Tier 0 capability:/)).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)

  it('shows provenance, confidence, contradictions and selects a capability without manual files', async () => {
    const fixture = await bootConsole({ build: true, sourceFiles: WEB_SOURCE })
    try {
      seedRecord(fixture.workspace)
      renderConsole(fixture, {}, '?view=map')
      const panel = await screen.findByRole('region', { name: 'Discovered capabilities' })
      expect(await within(panel).findByText(/Structural extraction over/)).toBeVisible()
      fireEvent.click(
        await within(panel).findByRole('button', { name: 'Show discovered capability Expenses' }),
      )
      const detail = await within(panel).findByRole('region', {
        name: 'Discovered capability detail for Expenses',
      })
      expect(detail.textContent).toContain('src/expenses/routes.ts')
      expect(detail.textContent).toContain('listExpenses')
      expect(detail.textContent).toContain('Confidence')
      expect(detail.textContent).toContain('Uncertainty')
      expect(detail.textContent).toContain('Provenance')

      fireEvent.click(within(detail).getByRole('button', { name: 'Select capability' }))
      const selection = await within(panel).findByRole('region', {
        name: 'Capability selection for Expenses',
      })
      expect(selection.textContent).toContain('Scope complete')
      expect(selection.textContent).toContain('src/expenses/service.ts')
      expect(selection.textContent).toContain('src/expenses/service.test.ts: test file excluded')
      expect(selection.textContent).toContain('src/receipts/routes.ts')

      fireEvent.click(
        within(panel).getByRole('button', { name: 'Show discovered capability Receipts' }),
      )
      const receiptsDetail = await within(panel).findByRole('region', {
        name: 'Discovered capability detail for Receipts',
      })
      expect(receiptsDetail.textContent).toContain('Contradictions (unresolved)')
      fireEvent.click(within(receiptsDetail).getByRole('button', { name: 'Select capability' }))
      const blocked = await within(panel).findByRole('region', {
        name: 'Capability selection for Receipts',
      })
      await waitFor(() => expect(blocked.textContent).toContain('Scope blocked'))
      expect(blocked.textContent).toContain('unresolved contradiction')

      // Running discovery again clears the old selection preview.
      fireEvent.click(within(panel).getByRole('button', { name: 'Run discovery again' }))
      await waitFor(() =>
        expect(screen.queryByRole('region', { name: /Capability selection/ })).toBeNull(),
      )
      expect(await within(panel).findByText(/2 stored records/)).toBeVisible()
    } finally {
      fixture.cleanup()
    }
  }, 60000)
})

describe('discovered capabilities states (ticket 212)', () => {
  it('shows loading, error with retry, stale and honest no-results states', async () => {
    let rejectDiscovery: (error: ApiError) => void = () => {}
    const errorApi = {
      discovery: () =>
        new Promise((_resolve, reject) => {
          rejectDiscovery = reject
        }),
      runDiscovery: async () => {
        throw new Error('not called')
      },
      selectCapability: async () => {
        throw new Error('not called')
      },
    } as unknown as ScreenProps['api']
    const view = render(
      <DiscoveredCapabilities
        api={errorApi}
        graphVersion={0}
        sourceRepo="src"
        pinnedCommit="new"
      />,
    )
    expect(screen.getByText('Loading discovered capabilities')).toBeVisible()
    rejectDiscovery(new ApiError({ code: 'CONSOLE_OFFLINE', message: 'offline', status: 0 }))
    expect(await screen.findByText('The discovered capabilities did not load')).toBeVisible()
    expect(screen.getByText('CONSOLE_OFFLINE')).toBeVisible()
    view.unmount()

    const unavailable = {
      schemaVersion: 1 as const,
      runId: 'discovery-stale',
      method: 'structural' as const,
      sourceRepo: 'src',
      sourceCommit: 'old',
      inputDigest: 'a'.repeat(64),
      generatedAt: '2026-12-16T00:00:00.000Z',
      builderVersion: 1 as const,
      tierOutcomes: [
        {
          tier: 'tier0' as const,
          outcome: 'extraction-unavailable' as const,
          rationale: 'unsupported source formats',
          evidence: [],
        },
        {
          tier: 'tier1' as const,
          outcome: 'extraction-unavailable' as const,
          rationale: 'unsupported source formats',
          evidence: [],
        },
      ],
      capabilities: [],
      supportUnits: [],
      unassignedFiles: [
        {
          ref: 'src/main.scala',
          reason:
            'unsupported source format .scala; the structural extractor cannot parse this file (extraction-unavailable)',
        },
      ],
      contradictions: [
        {
          id: 'contradiction:ai:ghost',
          summary: 'Ghost evidence conflicts',
          claims: [
            { source: 'ai-grouping' as const, statement: 'Ghost evidence conflicts', evidence: [] },
          ],
          unresolved: true as const,
        },
      ],
      extractionGaps: [
        {
          ref: 'src/main.scala',
          reason:
            'unsupported source format .scala; the structural extractor cannot parse this file (extraction-unavailable)',
        },
      ],
    }
    const staleApi = {
      discovery: async () => ({
        latest: unavailable,
        records: [
          {
            runId: unavailable.runId,
            method: unavailable.method,
            sourceRepo: unavailable.sourceRepo,
            sourceCommit: unavailable.sourceCommit,
            inputDigest: unavailable.inputDigest,
            generatedAt: unavailable.generatedAt,
            tierOutcomes: unavailable.tierOutcomes,
            capabilityCount: 0,
          },
        ],
      }),
      runDiscovery: async () => ({ record: unavailable }),
      selectCapability: async () => {
        throw new Error('not called')
      },
    } as unknown as ScreenProps['api']
    render(
      <DiscoveredCapabilities
        api={staleApi}
        graphVersion={0}
        sourceRepo="src"
        pinnedCommit="new"
      />,
    )
    expect(
      await screen.findByText(/Stale: this discovery record was made from pinned commit old/),
    ).toBeVisible()
    expect(screen.getByText(/No capabilities were proposed for this source/)).toBeVisible()
    expect(screen.getByText('Tier 0 capability:')).toBeVisible()
    expect(screen.getAllByText(/Extraction unavailable/).length).toBeGreaterThan(0)
    expect(screen.getByText('Extraction gaps')).toBeVisible()
    expect(screen.getByText(/src\/main\.scala/)).toBeVisible()
    expect(screen.getByText('Record contradictions (unresolved)')).toBeVisible()
    expect(screen.getByText('Ghost evidence conflicts')).toBeVisible()
    expect(screen.getByText(/Structural discovery here; AI-assisted grouping/)).toBeVisible()
  })
  it('clears a selection preview on refetch, disables stale selection and names extraction gaps honestly', async () => {
    const evidence = [
      {
        kind: 'route' as const,
        file: 'src/expenses/routes.ts',
        line: 1,
        pointer: 'src/expenses/routes.ts:1',
      },
    ]
    const unit = {
      id: 'unit:src:file:src/expenses/routes.ts',
      tier: 'tier0' as const,
      role: 'route' as const,
      title: 'routes.ts',
      file: 'src/expenses/routes.ts',
      line: 1,
      symbols: [],
      structuralAnchor: 'expenses',
      provenance: { methods: ['structural' as const], evidence },
      confidence: 0.8,
      uncertainty: [],
      dependsOn: [],
      unresolvedDependencies: [],
      contradictions: [],
    }
    const recordFor = (runId: string, sourceCommit: string): DiscoveryRecord =>
      discoveryRecordSchema.parse({
        schemaVersion: 1,
        runId,
        method: 'structural',
        sourceRepo: 'src',
        sourceCommit,
        inputDigest: 'a'.repeat(64),
        generatedAt: '2026-12-16T00:00:00.000Z',
        builderVersion: 1,
        tierOutcomes: [
          { tier: 'tier0', outcome: 'discovered', evidence: [] },
          { tier: 'tier1', outcome: 'discovered', evidence: [] },
        ],
        capabilities: [
          {
            id: 'cap:src:expenses',
            sourceRepo: 'src',
            name: 'Expenses',
            description: 'Expense capability',
            structuralKeys: ['expenses'],
            entryPoints: [],
            provenance: {
              methods: ['structural'],
              structuralKeys: ['expenses'],
              evidence,
            },
            confidence: 0.8,
            uncertainty: [],
            unresolvedDependencies: [],
            contradictions: [],
            units: [unit],
            exclusions: [],
          },
        ],
        supportUnits: [],
        unassignedFiles: [],
        contradictions: [],
        extractionGaps: [],
      })
    const current = recordFor('r-current', 'pin-a')
    const staleRecord = recordFor('r-stale', 'pin-old')
    const capability = current.capabilities[0]
    if (capability === undefined) throw new Error('fixture capability missing')
    const gapBlocker =
      'extraction gap: 1 source file could not be parsed (src/other.scala); unresolved extraction gaps block complete capability conformance and Done'
    const selection = capabilitySelectionSchema.parse({
      capabilityId: capability.id,
      capabilityName: capability.name,
      description: capability.description,
      runId: current.runId,
      method: current.method,
      sourceRepo: current.sourceRepo,
      sourceCommit: current.sourceCommit,
      inputDigest: current.inputDigest,
      recordGeneratedAt: current.generatedAt,
      sourceEvidence: capability.provenance.evidence,
      extractionGaps: [{ ref: 'src/other.scala', reason: 'unsupported source format .scala' }],
      units: [unit],
      requiredFiles: ['src/expenses/routes.ts'],
      dependencyUnits: [],
      directDependencies: [],
      transitiveDependencies: [],
      sharedDependencies: [],
      exclusions: [],
      executionOrder: [unit.id],
      provenance: capability.provenance,
      confidence: 0.8,
      uncertainty: [],
      unresolvedDependencies: [],
      contradictions: [],
      blockers: [gapBlocker],
      conformanceBlockers: [gapBlocker],
      blocksCompleteScope: true,
      blocksCompleteConformance: true,
    }) as CapabilitySelection
    let view: DiscoveryView = {
      latest: current,
      records: [
        {
          runId: current.runId,
          method: current.method,
          sourceRepo: current.sourceRepo,
          sourceCommit: current.sourceCommit,
          inputDigest: current.inputDigest,
          generatedAt: current.generatedAt,
          tierOutcomes: current.tierOutcomes,
          capabilityCount: current.capabilities.length,
        },
      ],
    }
    const api = {
      discovery: async () => view,
      runDiscovery: async () => ({ record: current }),
      selectCapability: async () => selection,
    } as unknown as ScreenProps['api']
    const rendered = render(
      <DiscoveredCapabilities api={api} graphVersion={0} sourceRepo="src" pinnedCommit="pin-a" />,
    )
    fireEvent.click(
      await screen.findByRole('button', { name: 'Show discovered capability Expenses' }),
    )
    fireEvent.click(await screen.findByRole('button', { name: 'Select capability' }))
    const preview = await screen.findByRole('region', {
      name: 'Capability selection for Expenses',
    })
    expect(preview.textContent).toContain('blocked by extraction gaps')
    expect(preview.textContent).not.toContain('extraction-unavailable')

    view = {
      latest: staleRecord,
      records: [
        {
          runId: staleRecord.runId,
          method: staleRecord.method,
          sourceRepo: staleRecord.sourceRepo,
          sourceCommit: staleRecord.sourceCommit,
          inputDigest: staleRecord.inputDigest,
          generatedAt: staleRecord.generatedAt,
          tierOutcomes: staleRecord.tierOutcomes,
          capabilityCount: staleRecord.capabilities.length,
        },
      ],
    }
    rendered.rerender(
      <DiscoveredCapabilities api={api} graphVersion={1} sourceRepo="src" pinnedCommit="pin-a" />,
    )
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: /Capability selection/ })).toBeNull(),
    )
    const detail = await screen.findByRole('region', {
      name: 'Discovered capability detail for Expenses',
    })
    expect(within(detail).getByRole('button', { name: 'Select capability' })).toBeDisabled()
    expect(
      screen.getByText(/Stale: this discovery record was made from pinned commit/),
    ).toBeVisible()
  })
})
