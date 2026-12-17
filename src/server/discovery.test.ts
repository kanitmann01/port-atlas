import { afterEach, describe, expect, it } from 'vitest'
import { createSeam, type Seam } from '../cli/seam.test-utils.ts'
import { initWorkspace, loadWorkspace, type Workspace } from '../core/workspace/config.ts'
import { buildGraph } from '../extract/build.ts'
import { statusReport } from '../extract/status.ts'
import type { CapabilitySelection, DiscoveryRecord } from '../shared/discovery.ts'

interface DiscoveryView {
  latest: DiscoveryRecord | null
  records: Array<{ runId: string; method: string; capabilityCount: number }>
}

import { createServerApp, type ServerApp } from './app.ts'

const ORIGIN = 'http://127.0.0.1:4321'
const seams: Seam[] = []
const servers: ServerApp[] = []

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const seam of seams.splice(0)) seam.cleanup()
})

const WEB_SOURCE: Record<string, string> = {
  'src/expenses/routes.ts':
    "import { saveExpense } from './service'\nrouter.get('/expenses', listExpenses)\nexport function listExpenses() { return saveExpense() }\n",
  'src/expenses/service.ts':
    "import { addMoney } from '../shared/money'\nexport function saveExpense() { return addMoney(1, 2) }\n",
  'src/receipts/routes.ts':
    "router.get('/receipts', listReceipts)\nexport function listReceipts() { return [] }\n",
  'src/shared/money.ts': 'export function addMoney(a: number, b: number) { return a + b }\n',
}

interface Booted {
  workspace: Workspace
  server: ServerApp
  cookie: string
}

async function boot(): Promise<Booted> {
  const seam = createSeam({ sourceFiles: WEB_SOURCE })
  seams.push(seam)
  await initWorkspace({
    root: seam.workspace,
    source: seam.source,
    target: seam.target,
    owner: 'acme',
  })
  const workspace = loadWorkspace(seam.workspace)
  await buildGraph({ workspace, env: seam.env })
  const server = createServerApp({
    workspace,
    version: '0.1.0',
    port: 4321,
    env: seam.env,
    status: () => statusReport(workspace, { env: seam.env }),
  })
  servers.push(server)
  const exchange = await server.app.request(`${ORIGIN}/api/session`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ token: server.session.token }),
  })
  const cookie = (exchange.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  return { workspace, server, cookie }
}

async function request(
  server: ServerApp,
  cookie: string,
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<{ status: number; json: never }> {
  const response = await server.app.request(`${ORIGIN}${path}`, {
    method,
    headers: {
      origin: ORIGIN,
      cookie,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, json: (await response.json()) as never }
}

describe('capability discovery routes (ticket #212)', { timeout: 60_000 }, () => {
  it('reads empty, runs structural discovery, lists records and selects a capability', async () => {
    const { server, cookie } = await boot()
    const empty = await request(server, cookie, '/api/discovery')
    expect(empty.status).toBe(200)
    expect((empty.json as unknown as DiscoveryView).latest).toBeNull()

    const run = await request(server, cookie, '/api/discovery/run', 'POST', {})
    expect(run.status, JSON.stringify(run.json)).toBe(200)
    const record = (run.json as unknown as { record: DiscoveryRecord }).record
    expect(record.method).toBe('structural')
    expect(record.tierOutcomes).toMatchObject([
      { tier: 'tier0', outcome: 'discovered' },
      { tier: 'tier1', outcome: 'discovered' },
    ])
    const expense = record.capabilities.find((entry) => entry.structuralKeys.includes('expenses'))
    expect(expense?.id).toBe('cap:agent-desk:expenses')
    expect(
      expense?.provenance.evidence.some((entry) => entry.file === 'src/expenses/routes.ts'),
    ).toBe(true)

    const read = await request(server, cookie, '/api/discovery')
    expect(read.status).toBe(200)
    const view = read.json as unknown as DiscoveryView
    expect(view.latest?.runId).toBe(record.runId)
    expect(view.records).toHaveLength(1)
    expect(view.records[0]).toMatchObject({
      runId: record.runId,
      method: 'structural',
      capabilityCount: record.capabilities.length,
    })

    const selected = await request(server, cookie, '/api/discovery/select', 'POST', {
      capabilityId: expense?.id,
    })
    expect(selected.status).toBe(200)
    const selection = selected.json as unknown as CapabilitySelection
    expect(selection.requiredFiles).toContain('src/expenses/routes.ts')
    expect(selection.requiredFiles).toContain('src/expenses/service.ts')
    expect(selection.transitiveDependencies).toContain('unit:agent-desk:file:src/shared/money.ts')
    expect(selection.exclusions.some((entry) => entry.ref === 'src/receipts/routes.ts')).toBe(true)

    const unknown = await request(server, cookie, '/api/discovery/select', 'POST', {
      capabilityId: 'cap:agent-desk:nope',
    })
    expect(unknown.status).toBe(404)
    expect((unknown.json as unknown as { error: { code: string } }).error.code).toBe(
      'ATLAS_DISCOVERY_UNKNOWN',
    )
  })
})
