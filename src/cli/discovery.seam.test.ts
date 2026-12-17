import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  type CapabilitySelection,
  type DiscoveryRecord,
  discoveryConformanceBlockers,
  discoveryRecordSchema,
} from '../shared/discovery.ts'
import { createRunnerStub, type RunnerStub } from '../swarm/stub.test-utils.ts'
import {
  type CommandResult,
  createSeam,
  git,
  parseJson,
  runInProcess,
  type Seam,
  type SeamOptions,
} from './seam.test-utils.ts'

const seams: Seam[] = []

function seam(options: SeamOptions): Seam {
  const created = createSeam(options)
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

const WEB_SOURCE: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'expense-web', main: 'src/main.tsx' }),
  'src/main.tsx':
    "import './expenses/routes'\nimport './receipts/routes'\nimport './reports/routes'\nexport function boot() {}\n",
  'src/expenses/routes.ts':
    "import { saveExpense } from './service'\nimport { addMoney } from '../shared/money'\nrouter.get('/expenses', listExpenses)\nexport function listExpenses() { return addMoney(1, 2) }\nexport function save() { return saveExpense() }\n",
  'src/expenses/service.ts':
    "import { addMoney } from '../shared/money'\nexport function saveExpense() { return addMoney(1, 2) }\n",
  'src/expenses/service.test.ts':
    "import { saveExpense } from './service'\nexport const testValue = saveExpense\n",
  'src/receipts/routes.ts':
    "import { saveReceipt } from './service'\nrouter.get('/receipts', listReceipts)\nexport function listReceipts() { return saveReceipt() }\n",
  'src/receipts/service.ts':
    "import { addMoney } from '../shared/money'\nimport { missing } from './missing'\nexport function saveReceipt() { return addMoney(missing, 1) }\n",
  'src/reports/route-a.ts':
    "router.get('/reports', listReports)\nexport function listReports() { return [] }\n",
  'src/analytics/route-b.ts':
    "router.get('/reports', buildReports)\nexport function buildReports() { return [1] }\n",
  'src/shared/money.ts': 'export function addMoney(a: number, b: number) { return a + b }\n',
}

const PYTHON_SOURCE: Record<string, string> = {
  'ledger/cli.py':
    "from ledger.services.import_csv import run_import\nfrom ledger.services.export_report import run_export\nsubparsers.add_parser('import-csv', help='import entries')\ndef cmd_import():\n    return run_import()\nsubparsers.add_parser('export-report', help='export report')\ndef cmd_export():\n    return run_export()\n",
  'ledger/services/import_csv.py':
    'from ..models.entry import Entry\n\ndef run_import():\n    return Entry()\n',
  'ledger/services/export_report.py':
    'from ..models.entry import Entry\n\ndef run_export():\n    return Entry()\n',
  'ledger/models/entry.py': 'class Entry:\n    amount = 0\n',
}

const LIBRARY_SOURCE: Record<string, string> = {
  'lib/math.js':
    'export function add(a, b) {\n  return a + b\n}\nexport function multiply(a, b) {\n  return a * b\n}\n',
  'lib/strings.js': 'export function slugify(value) {\n  return value.toLowerCase()\n}\n',
  'README.md': '# Tiny library\n',
}

const UNPARSEABLE_SOURCE: Record<string, string> = {
  'src/main.scala': 'object Main {\n  def main(args: Array[String]): Unit = println("hi")\n}\n',
  'src/routes.scala': 'object Routes { val expenses = "/expenses" }\n',
}

function textEventBehaviour(answer: unknown): string {
  return `const answer = ${JSON.stringify(answer)}
console.log(JSON.stringify({ type: 'text', timestamp: 1, sessionID: 's', part: { id: 'p', type: 'text', text: JSON.stringify(answer) } }))
console.log(JSON.stringify({ type: 'step_finish', timestamp: 2, sessionID: 's', part: { id: 'q', type: 'step-finish', tokens: { input: 10, output: 5 } } }))
`
}

function runnerEnv(seam: Seam, answer: unknown): { stub: RunnerStub; env: NodeJS.ProcessEnv } {
  const stub = createRunnerStub({
    names: ['opencode'],
    behaviour: textEventBehaviour(answer),
  })
  return {
    stub,
    env: {
      ...seam.env,
      PATH: `${stub.dir}${delimiter}${seam.env.PATH ?? ''}`,
    },
  }
}

async function initAndBuild(s: Seam): Promise<void> {
  const init = await runInProcess(s, [
    'init',
    '--source',
    s.source,
    '--target',
    s.target,
    '--owner',
    'acme',
    '--json',
  ])
  expect(init.code, init.stderr).toBe(0)
  const build = await runInProcess(s, ['build', '--json'])
  expect(build.code, build.stderr).toBe(0)
}

interface DiscoveryOutput extends DiscoveryRecord {
  groupingAttempts?: number
  runFolder?: string | null
}

function parseDiscovery(result: CommandResult): DiscoveryOutput {
  const parsed = parseJson<DiscoveryOutput>(result)
  discoveryRecordSchema.parse(parsed)
  return parsed
}

function sourceSnapshot(s: Seam): {
  head: string
  status: string
  files: string[]
  contents: string
} {
  const files = readdirSync(s.source, { recursive: true })
    .map((entry) => String(entry).replace(/\\/g, '/'))
    .sort()
  const contents = files
    .filter((file) => existsSync(join(s.source, file)))
    .map((file) => {
      try {
        return `${file}:${readFileSync(join(s.source, file), 'utf8')}`
      } catch {
        return file
      }
    })
    .join('|')
  return {
    head: git(s.source, 'rev-parse', 'HEAD'),
    status: git(s.source, 'status', '--porcelain'),
    files,
    contents,
  }
}

const WEB_GROUPING = {
  capabilities: [
    {
      name: 'Record an expense',
      description: 'Create, list and save expense records for the user.',
      anchors: ['expenses'],
      entryPoints: ['GET /expenses'],
      confidence: 0.86,
      uncertainty: ['expense and receipt boundaries follow route names'],
      rationale: 'routes and services share the expenses anchor',
    },
    {
      name: 'Capture receipts',
      description: 'List and store receipt records.',
      anchors: ['receipts'],
      entryPoints: ['GET /receipts'],
      confidence: 0.8,
    },
    {
      name: 'View reports',
      description: 'Build the reports view.',
      anchors: ['reports'],
      confidence: 0.75,
    },
    {
      name: 'Application shell',
      description: 'Boots the web application and loads the route groups.',
      anchors: ['main'],
      confidence: 0.65,
    },
  ],
}

describe('hybrid capability discovery seam (ticket #212)', { timeout: 120_000 }, () => {
  it('combines structural candidates with AI grouping, records evidence and selects without manual files', async () => {
    const s = seam({ sourceFiles: WEB_SOURCE })
    await initAndBuild(s)
    const before = sourceSnapshot(s)
    const { stub, env } = runnerEnv(s, WEB_GROUPING)

    const run = await runInProcess(s, ['discover', '--runner', 'opencode', '--json'], env)
    expect(run.code, run.stderr).toBe(0)
    const record = parseDiscovery(run)
    expect(record.method).toBe('hybrid')
    expect(record.groupingAttempts).toBe(1)
    expect(record.sourceRepo).toBe('agent-desk')
    expect(record.tierOutcomes).toMatchObject([
      { tier: 'tier0', outcome: 'discovered' },
      { tier: 'tier1', outcome: 'discovered' },
    ])
    expect(record.capabilities.map((entry) => entry.name).sort()).toEqual([
      'Application shell',
      'Capture receipts',
      'Record an expense',
      'View reports',
    ])

    const expense = record.capabilities.find((entry) => entry.name === 'Record an expense')
    expect(expense?.id).toBe('cap:agent-desk:expenses')
    expect(expense?.provenance.methods).toEqual(['structural', 'ai-grouping'])
    expect(expense?.confidence).toBeGreaterThan(0)
    expect(expense?.confidence).toBeLessThanOrEqual(1)
    expect(expense?.uncertainty.length).toBeGreaterThan(0)
    expect(
      expense?.provenance.evidence.some(
        (entry) => entry.file === 'src/expenses/routes.ts' && entry.symbol === 'listExpenses',
      ),
    ).toBe(true)
    expect(
      expense?.units.some(
        (unit) =>
          unit.file === 'src/expenses/service.ts' &&
          unit.provenance.evidence.some((entry) => entry.file === 'src/expenses/service.ts'),
      ),
    ).toBe(true)

    const receipts = record.capabilities.find((entry) => entry.name === 'Capture receipts')
    expect(receipts?.unresolvedDependencies).toContainEqual(
      expect.objectContaining({ kind: 'file', reason: expect.stringContaining('./missing') }),
    )
    const reports = record.capabilities.find((entry) => entry.name === 'View reports')
    expect(reports?.contradictions.length).toBeGreaterThan(0)
    expect(reports?.contradictions[0]?.unresolved).toBe(true)
    expect(reports?.contradictions[0]?.summary).toContain('/reports')

    // Select the expense capability without naming any file: units, dependencies, exclusions, order.
    const selected = await runInProcess(
      s,
      ['discover', '--select', expense?.id ?? '', '--json'],
      env,
    )
    expect(selected.code, selected.stderr).toBe(0)
    const selection = parseJson<CapabilitySelection>(selected)
    expect(selection.capabilityId).toBe(expense?.id)
    expect(selection.requiredFiles).toContain('src/expenses/routes.ts')
    expect(selection.requiredFiles).toContain('src/expenses/service.ts')
    expect(selection.sharedDependencies).toContain('unit:agent-desk:file:src/shared/money.ts')
    expect(selection.transitiveDependencies).toContain('unit:agent-desk:file:src/shared/money.ts')
    expect(selection.exclusions).toContainEqual(
      expect.objectContaining({
        ref: 'src/expenses/service.test.ts',
        reason: 'test file excluded from capability units',
      }),
    )
    expect(selection.exclusions.some((entry) => entry.ref === 'src/receipts/service.ts')).toBe(true)
    const serviceIndex = selection.executionOrder.indexOf(
      'unit:agent-desk:file:src/expenses/service.ts',
    )
    const routesIndex = selection.executionOrder.indexOf(
      'unit:agent-desk:file:src/expenses/routes.ts',
    )
    expect(serviceIndex).toBeGreaterThanOrEqual(0)
    expect(routesIndex).toBeGreaterThan(serviceIndex)
    expect(selection.blocksCompleteScope).toBe(false)
    expect(selection.blocksCompleteConformance).toBe(false)

    // Unresolved dependencies and contradictions block complete scope on their capabilities.
    const receiptSelection = parseJson<CapabilitySelection>(
      await runInProcess(s, ['discover', '--select', receipts?.id ?? '', '--json'], env),
    )
    expect(receiptSelection.blocksCompleteScope).toBe(true)
    expect(receiptSelection.blockers.join(' ')).toContain('unresolved file dependency')
    const reportSelection = parseJson<CapabilitySelection>(
      await runInProcess(s, ['discover', '--select', reports?.id ?? '', '--json'], env),
    )
    expect(reportSelection.blocksCompleteScope).toBe(true)
    expect(reportSelection.contradictions.length).toBeGreaterThan(0)
    expect(reportSelection.blockers.join(' ')).toContain('unresolved contradiction')

    // Confinement: runner ran in the run folder, bundle and transcript are there, source is untouched.
    const calls = stub.calls()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.cwd.startsWith(join(s.workspace, '.atlas', 'runs'))).toBe(true)
    expect(calls[0]?.cwd.includes('agent-desk')).toBe(false)
    const runFolder = record.runFolder as string
    expect(existsSync(join(runFolder, 'bundle-discovery.json'))).toBe(true)
    expect(existsSync(join(runFolder, 'discovery-transcript.txt'))).toBe(true)
    expect(
      JSON.parse(readFileSync(join(runFolder, 'bundle-discovery.json'), 'utf8')),
    ).toMatchObject({
      task: 'discovery',
      runId: record.runId,
    })
    const after = sourceSnapshot(s)
    expect(after.head).toBe(before.head)
    expect(after.status).toBe(before.status)
    expect(after.files).toEqual(before.files)
    expect(after.contents).toBe(before.contents)
  })

  it('is reproducible with stable ids and keeps historical records readable', async () => {
    const s = seam({ sourceFiles: WEB_SOURCE })
    await initAndBuild(s)
    const { env } = runnerEnv(s, WEB_GROUPING)
    const first = parseDiscovery(
      await runInProcess(s, ['discover', '--runner', 'opencode', '--json'], env),
    )
    const stub2 = createRunnerStub({
      names: ['opencode'],
      behaviour: textEventBehaviour(WEB_GROUPING),
    })
    const env2 = { ...s.env, PATH: `${stub2.dir}${delimiter}${s.env.PATH ?? ''}` }
    const second = parseDiscovery(
      await runInProcess(s, ['discover', '--runner', 'opencode', '--json'], env2),
    )
    expect(second.runId).not.toBe(first.runId)
    expect(second.inputDigest).toBe(first.inputDigest)
    expect(second.capabilities.map((entry) => entry.id)).toEqual(
      first.capabilities.map((entry) => entry.id),
    )
    const stored = JSON.parse(
      readFileSync(join(s.workspace, 'registry', 'discovery.json'), 'utf8'),
    ) as { records: DiscoveryRecord[] }
    expect(stored.records).toHaveLength(2)
    expect(stored.records[0]?.runId).toBe(first.runId)
    expect(stored.records[1]?.runId).toBe(second.runId)
    expect(stored.records[0]?.capabilities.map((entry) => entry.id)).toEqual(
      first.capabilities.map((entry) => entry.id),
    )
  }, 180_000)

  it('records AI grouping contradictions without silently resolving them', async () => {
    const s = seam({ sourceFiles: WEB_SOURCE })
    await initAndBuild(s)
    const overlapping = {
      capabilities: [
        {
          name: 'Expense entry',
          description: 'First grouping of expenses.',
          anchors: ['expenses', 'unknown-anchor'],
          entryPoints: ['GET /expenses', '/not-a-real-route'],
        },
        {
          name: 'Expense reporting',
          description: 'Second grouping that overlaps expenses.',
          anchors: ['expenses', 'reports'],
        },
        {
          name: 'Capture receipts',
          description: 'Receipts.',
          anchors: ['receipts'],
        },
      ],
      contradictions: [
        {
          summary: 'Receipt handling may belong with expense entry',
          anchors: ['receipts'],
          evidence: ['src/receipts/routes.ts'],
        },
      ],
    }
    const { env } = runnerEnv(s, overlapping)
    const record = parseDiscovery(
      await runInProcess(s, ['discover', '--runner', 'opencode', '--json'], env),
    )
    const expenseEntry = record.capabilities.find((entry) => entry.name === 'Expense entry')
    const expenseReporting = record.capabilities.find((entry) => entry.name === 'Expense reporting')
    expect(expenseEntry?.structuralKeys).not.toContain('unknown-anchor')
    expect(expenseEntry?.contradictions.map((entry) => entry.summary).join(' ')).toContain(
      'unknown-anchor',
    )
    expect(expenseEntry?.contradictions.map((entry) => entry.summary).join(' ')).toContain(
      '/not-a-real-route',
    )
    expect(expenseEntry?.entryPoints).not.toContain('/not-a-real-route')
    expect(expenseEntry?.contradictions.map((entry) => entry.id).join(' ')).toContain(
      'ai-overlap:expenses',
    )
    expect(expenseReporting?.contradictions.map((entry) => entry.id).join(' ')).toContain(
      'ai-overlap:expenses',
    )
    // The structural main anchor omitted by AI grouping is preserved deterministically.
    const main = record.capabilities.find((entry) => entry.structuralKeys.includes('main'))
    expect(main).toBeDefined()
    expect(main?.uncertainty.join(' ')).toContain('AI grouping omitted structural anchor "main"')
    const receipts = record.capabilities.find((entry) => entry.name === 'Capture receipts')
    expect(receipts?.contradictions.map((entry) => entry.summary).join(' ')).toContain(
      'Receipt handling may belong with expense entry',
    )
  })

  it('extracts a second stack shape deterministically without a runner and keeps ids stable', async () => {
    const s = seam({ sourceFiles: PYTHON_SOURCE })
    await initAndBuild(s)
    const first = parseDiscovery(await runInProcess(s, ['discover', '--no-ai', '--json']))
    expect(first.method).toBe('structural')
    const anchors = first.capabilities.flatMap((entry) => entry.structuralKeys)
    expect(anchors).toContain('import-csv')
    expect(anchors).toContain('export-report')
    const importCap = first.capabilities.find((entry) =>
      entry.structuralKeys.includes('import-csv'),
    )
    expect(importCap?.provenance.methods).toEqual(['structural'])
    expect(importCap?.provenance.evidence.some((entry) => entry.file === 'ledger/cli.py')).toBe(
      true,
    )
    const selection = parseJson<CapabilitySelection>(
      await runInProcess(s, ['discover', '--select', importCap?.id ?? '', '--json']),
    )
    expect(selection.requiredFiles).toContain('ledger/cli.py')
    expect(selection.transitiveDependencies.length).toBeGreaterThan(0)
    expect(selection.executionOrder.length).toBeGreaterThan(0)
    const second = parseDiscovery(await runInProcess(s, ['discover', '--no-ai', '--json']))
    expect(second.capabilities.map((entry) => entry.id)).toEqual(
      first.capabilities.map((entry) => entry.id),
    )
    expect(second.inputDigest).toBe(first.inputDigest)
  })

  it('reports genuinely-not-applicable tiers for a plain library with no fabrication', async () => {
    const s = seam({ sourceFiles: LIBRARY_SOURCE })
    await initAndBuild(s)
    const record = parseDiscovery(await runInProcess(s, ['discover', '--no-ai', '--json']))
    expect(record.capabilities).toEqual([])
    expect(record.tierOutcomes).toMatchObject([
      { tier: 'tier0', outcome: 'genuinely-not-applicable' },
      { tier: 'tier1', outcome: 'genuinely-not-applicable' },
    ])
    for (const tier of record.tierOutcomes) {
      expect(tier.rationale).toBeTruthy()
      expect(tier.rationale?.toLowerCase()).not.toContain('not extracted')
    }
    expect(discoveryConformanceBlockers(record)).toEqual([])
  })

  it('reports honest extraction-unavailable outcomes and blocks complete conformance', async () => {
    const s = seam({ sourceFiles: UNPARSEABLE_SOURCE })
    await initAndBuild(s)
    const record = parseDiscovery(await runInProcess(s, ['discover', '--no-ai', '--json']))
    expect(record.capabilities).toEqual([])
    expect(record.tierOutcomes).toMatchObject([
      { tier: 'tier0', outcome: 'extraction-unavailable' },
      { tier: 'tier1', outcome: 'extraction-unavailable' },
    ])
    for (const tier of record.tierOutcomes) {
      expect(tier.rationale).toContain('.scala')
    }
    const blockers = discoveryConformanceBlockers(record)
    expect(blockers).toHaveLength(2)
    expect(blockers.join(' ')).toContain('block complete capability conformance and Done')
  })
})
