import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createSeam, type Seam } from '../cli/seam.test-utils.ts'
import { GraphStore } from '../core/graph/store.ts'
import { addIdentity, setWorkspaceClassification } from '../core/identity/store.ts'
import { loadFeatures, saveFeatures } from '../core/registry/features.ts'
import { loadPortItems, savePortItem } from '../core/registry/items.ts'
import { DB_FILE, initWorkspace, loadWorkspace, type Workspace } from '../core/workspace/config.ts'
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

const ISO = '2026-12-16T00:00:00.000Z'

async function boot(options: { validation?: boolean } = {}): Promise<Booted> {
  const seam = createSeam({ sourceFiles: WEB_SOURCE })
  seams.push(seam)
  const initialized = await initWorkspace({
    root: seam.workspace,
    source: seam.source,
    target: seam.target,
    owner: 'acme',
  })
  const ownerCredential = initialized.ownerCredential
  const workspace = loadWorkspace(seam.workspace)
  await buildGraph({ workspace, env: seam.env })
  let validatorCredential: string | undefined
  if (options.validation === true) {
    if (ownerCredential === undefined) throw new Error('init did not print an owner credential')
    validatorCredential = addIdentity({
      registryDir: workspace.registryDir,
      credential: ownerCredential,
      id: 'validator',
      kind: 'validation',
    }).credential
    setWorkspaceClassification(workspace.registryDir, 'validation', ownerCredential)
  }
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
  if (options.validation === true && validatorCredential !== undefined) {
    const switched = await server.app.request(`${ORIGIN}/api/session/identity`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ identityId: 'validator', credential: validatorCredential }),
    })
    expect(switched.status).toBe(200)
  }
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
    const { workspace, server, cookie } = await boot()
    savePortItem(workspace.registryDir, {
      schemaVersion: 1,
      id: 'F-001',
      title: 'Existing item',
      area: 'expenses',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/src/expenses/routes.ts'],
      links: [],
      tickets: [],
    })
    saveFeatures(workspace.registryDir, [
      {
        id: 'DF-001',
        signature: 'tier2|existing|agent-desk:File/src/expenses/routes.ts',
        tier: 'tier2',
        title: 'Existing feature',
        area: 'expenses',
        sourceNodeIds: ['agent-desk:File/src/expenses/routes.ts'],
        evidence: ['agent-desk:src/expenses/routes.ts:1'],
        confidence: 0.8,
        proposalKey: 'run-x/P-001',
        acceptedAt: ISO,
        acceptedBy: 'owner',
      },
    ])
    const itemBefore = readFileSync(join(workspace.registryDir, 'items', 'F-001.json'), 'utf8')
    const featuresBefore = readFileSync(join(workspace.registryDir, 'features.json'), 'utf8')
    const graphBefore = new GraphStore(join(workspace.cacheDir, DB_FILE))
    let buildBefore: string | null = null
    let nodesBefore = 0
    try {
      buildBefore = graphBefore.currentBuild()?.id ?? null
      nodesBefore = graphBefore.stats().nodes.total
    } finally {
      graphBefore.close()
    }
    const empty = await request(server, cookie, '/api/discovery')
    expect(empty.status).toBe(200)
    expect((empty.json as unknown as DiscoveryView).latest).toBeNull()

    const badRun = await request(server, cookie, '/api/discovery/run', 'POST', {
      unexpected: true,
    })
    expect(badRun.status).toBe(400)
    expect((badRun.json as unknown as { error: { code: string } }).error.code).toBe(
      'CONSOLE_BAD_REQUEST',
    )
    expect((await request(server, cookie, '/api/discovery')).json).toMatchObject({ latest: null })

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
    expect(selection.runId).toBe(record.runId)
    expect(selection.sourceRepo).toBe('agent-desk')
    expect(selection.sourceCommit).toBe(record.sourceCommit)

    // Discovery leaves existing graph, items and features stores untouched and readable.
    expect(readFileSync(join(workspace.registryDir, 'items', 'F-001.json'), 'utf8')).toBe(
      itemBefore,
    )
    expect(readFileSync(join(workspace.registryDir, 'features.json'), 'utf8')).toBe(featuresBefore)
    expect(loadPortItems(workspace.registryDir).map((item) => item.id)).toEqual(['F-001'])
    expect(loadFeatures(workspace.registryDir).map((feature) => feature.id)).toEqual(['DF-001'])
    const graphAfter = new GraphStore(join(workspace.cacheDir, DB_FILE))
    try {
      expect(graphAfter.currentBuild()?.id).toBe(buildBefore)
      expect(graphAfter.stats().nodes.total).toBe(nodesBefore)
    } finally {
      graphAfter.close()
    }

    const unknown = await request(server, cookie, '/api/discovery/select', 'POST', {
      capabilityId: 'cap:agent-desk:nope',
    })
    expect(unknown.status).toBe(404)
    expect((unknown.json as unknown as { error: { code: string } }).error.code).toBe(
      'ATLAS_DISCOVERY_UNKNOWN',
    )
  })
  it('records validation-only discovery in a validation workspace and refuses cross-repo selection', async () => {
    const validation = await boot({ validation: true })
    const accepted = await request(
      validation.server,
      validation.cookie,
      '/api/discovery/run',
      'POST',
      {},
    )
    expect(accepted.status).toBe(200)
    const validationRecord = (accepted.json as unknown as { record: DiscoveryRecord }).record
    expect(validationRecord.validationOnly).toBe(true)
    expect(validationRecord.gateRecord).toMatchObject({
      identityId: 'validator',
      identityKind: 'validation',
      validationOnly: true,
      workspaceClassification: 'validation',
    })
    const validationStored = JSON.parse(
      readFileSync(join(validation.workspace.registryDir, 'discovery.json'), 'utf8'),
    ) as { records: DiscoveryRecord[] }
    expect(validationStored.records[0]?.validationOnly).toBe(true)
    const validationList = await request(validation.server, validation.cookie, '/api/discovery')
    expect((validationList.json as unknown as { latest: DiscoveryRecord }).latest?.runId).toBe(
      validationRecord.runId,
    )

    const owner = await boot()
    const run = await request(owner.server, owner.cookie, '/api/discovery/run', 'POST', {})
    expect(run.status).toBe(200)
    const record = (run.json as unknown as { record: DiscoveryRecord }).record
    const stored = JSON.parse(
      readFileSync(join(owner.workspace.registryDir, 'discovery.json'), 'utf8'),
    ) as { schemaVersion: number; records: DiscoveryRecord[] }
    const other: DiscoveryRecord = {
      ...record,
      runId: 'discovery-other-repo',
      sourceRepo: 'other-repo',
      capabilities: record.capabilities.map((capability) => ({
        ...capability,
        id: capability.id.replace('cap:agent-desk:', 'cap:other-repo:'),
        sourceRepo: 'other-repo',
      })),
    }
    writeFileSync(
      join(owner.workspace.registryDir, 'discovery.json'),
      JSON.stringify({ schemaVersion: 1, records: [...stored.records, other] }),
    )
    const crossRepo = await request(owner.server, owner.cookie, '/api/discovery/select', 'POST', {
      capabilityId: 'cap:other-repo:expenses',
    })
    expect(crossRepo.status).toBe(409)
    expect((crossRepo.json as unknown as { error: { code: string } }).error.code).toBe(
      'ATLAS_DISCOVERY_SOURCE_MISMATCH',
    )
  })
  it('refuses selection from a stale stored record', async () => {
    const { workspace, server, cookie } = await boot()
    const run = await request(server, cookie, '/api/discovery/run', 'POST', {})
    expect(run.status).toBe(200)
    const record = (run.json as unknown as { record: DiscoveryRecord }).record
    const expense = record.capabilities.find((entry) => entry.structuralKeys.includes('expenses'))
    const path = join(workspace.registryDir, 'discovery.json')
    const stored = JSON.parse(readFileSync(path, 'utf8')) as {
      schemaVersion: number
      records: DiscoveryRecord[]
    }
    stored.records[0] = { ...(stored.records[0] as DiscoveryRecord), sourceCommit: 'stale-commit' }
    writeFileSync(path, JSON.stringify(stored))
    const stale = await request(server, cookie, '/api/discovery/select', 'POST', {
      capabilityId: expense?.id,
    })
    expect(stale.status).toBe(409)
    expect((stale.json as unknown as { error: { code: string } }).error.code).toBe(
      'ATLAS_DISCOVERY_STALE',
    )
  })
})
