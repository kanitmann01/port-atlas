import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { migrateLegacyProofQualification } from '../core/board/qualification.ts'
import { savePortItem } from '../core/registry/items.ts'
import { CACHE_DIR, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import type { ProofRecord } from '../shared/contracts.ts'
import {
  acceptanceEvidenceFixture,
  authoritativeValidationFixture,
  legacyProofQualification,
  sealProductProofFixture,
  verifiedProofFixture,
} from '../testing/acceptance-fixture.ts'
import { createServerApp, type ServerApp } from './app.ts'

const roots: string[] = []
const servers: ServerApp[] = []
const ORIGIN = 'http://127.0.0.1:4377'
const ISO = '2026-12-13T00:00:00.000Z'

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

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
      { kind: 'unit', name: 'implementation test zoom', result: 'passed', evidence: 'pr-1 log' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [],
    leanness: { singleUseHelpers: [], productionLoc: 4, testLoc: 0 },
    authoritativeValidation: authoritativeValidationFixture(),
    independentAcceptance: acceptanceEvidenceFixture(),
    ownerConfirmation: { by: 'owner', at: ISO },
    ...overrides,
  }
}

function boot(): { workspace: Workspace; server: ServerApp; cookie: string } {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-acceptance-server-'))
  roots.push(root)
  mkdirSync(join(root, CACHE_DIR), { recursive: true })
  const workspace = workspaceFrom(root, {
    schemaVersion: 1,
    repositories: [
      {
        name: 'agent-desk',
        path: join(root, 'agent-desk'),
        role: 'source',
        github: { owner: 'kanitmann01', name: 'agent-desk' },
      },
      {
        name: 'nexuus-bot',
        path: join(root, 'nexuus-bot'),
        role: 'target',
        github: { owner: 'kanitmann01', name: 'nexuus-bot' },
      },
    ],
    adapters: { substrate: 'graphify' },
    runner: 'hermes',
  })
  savePortItem(workspace.registryDir, {
    schemaVersion: 1,
    id: 'F-001',
    title: 'Verified with acceptance',
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [],
    criteria: criteria(),
    proof: verifiedProofFixture(
      workspace.registryDir,
      { id: 'F-001', criteria: criteria() },
      proof(),
    ),
  })
  savePortItem(workspace.registryDir, {
    schemaVersion: 1,
    id: 'F-002',
    title: 'Missing acceptance',
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [],
    criteria: criteria(),
    proof: sealProductProofFixture(
      workspace.registryDir,
      'F-002',
      proof({ independentAcceptance: undefined }),
    ),
  })
  savePortItem(workspace.registryDir, {
    schemaVersion: 1,
    id: 'F-003',
    title: 'Historical proof',
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/zoom.py'],
    links: [],
    tickets: [],
    criteria: criteria(),
    proof: proof({
      qualification: legacyProofQualification(),
      authoritativeValidation: undefined,
      independentAcceptance: undefined,
    }),
  })
  migrateLegacyProofQualification({
    registryDir: workspace.registryDir,
    itemId: 'F-003',
    identity: 'owner',
    by: 'owner',
  })
  const server = createServerApp({
    workspace,
    version: '0.1.0',
    port: 4377,
    status: async () => ({
      workspace: workspace.root,
      build: null,
      stale: true,
      nodes: 0,
      repositories: [],
    }),
  })
  servers.push(server)
  return { workspace, server, cookie: '' }
}

async function authenticate(server: ServerApp): Promise<string> {
  const exchange = await server.app.request(`${ORIGIN}/api/session`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ token: server.session.token }),
  })
  return (exchange.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
}

async function getJson<T>(server: ServerApp, cookie: string, path: string): Promise<T> {
  const response = await server.app.request(`${ORIGIN}${path}`, {
    headers: { origin: ORIGIN, cookie },
  })
  expect(response.status).toBe(200)
  return (await response.json()) as T
}

interface ItemBody {
  independentAcceptance: {
    results: { outcome: string }
    verifier: { identityId: string; identityKind: string }
    sourceEquivalence: string
  } | null
  proof: {
    behaviourChecks: Array<{ name: string }>
    independentAcceptance?: { evidenceId: string }
  } | null
  board: { column: string | null; proofBlockers: string[] }
}

describe('independent acceptance read surfaces over the HTTP handler', () => {
  it('returns independent acceptance distinctly from implementation behaviour checks and blocks missing evidence on new proofs', async () => {
    const { server } = boot()
    const cookie = await authenticate(server)
    const verified = await getJson<ItemBody>(server, cookie, '/api/items/F-001')
    expect(verified.independentAcceptance?.results.outcome).toBe('passed')
    expect(verified.independentAcceptance?.verifier).toMatchObject({
      identityId: 'verifier-1',
      identityKind: 'verifier',
    })
    expect(verified.independentAcceptance?.sourceEquivalence).toBe('not-claimed')
    expect(verified.proof?.behaviourChecks.map((entry) => entry.name)).toEqual([
      'implementation test zoom',
    ])
    expect(verified.proof?.independentAcceptance?.evidenceId).toBe('verify-fixture')
    expect(verified.board.column).toBe('done')
    expect(verified.board.proofBlockers).toEqual([])

    const missing = await getJson<ItemBody>(server, cookie, '/api/items/F-002')
    expect(missing.independentAcceptance).toBeNull()
    expect(missing.board.column).toBe('blocked')
    expect(missing.board.proofBlockers).toContain('independent acceptance evidence is missing')

    const historical = await getJson<ItemBody>(server, cookie, '/api/items/F-003')
    expect(historical.independentAcceptance).toBeNull()
    expect(historical.board.column).toBe('done')
    expect(historical.board.proofBlockers).toEqual([])
  })

  it('carries the distinct independent acceptance record on board rows', async () => {
    const { server } = boot()
    const cookie = await authenticate(server)
    const board = await getJson<{
      rows: Array<{
        itemId: string
        independentAcceptance: { results: { outcome: string }; suite: { suiteId: string } } | null
        behaviourChecks: unknown[]
        proofBlockers: string[]
      }>
    }>(server, cookie, '/api/board')
    const verified = board.rows.find((row) => row.itemId === 'F-001')
    expect(verified?.independentAcceptance?.results.outcome).toBe('passed')
    expect(verified?.independentAcceptance?.suite.suiteId).toBe('SUITE-1')
    expect(verified?.behaviourChecks).toHaveLength(1)
    const missing = board.rows.find((row) => row.itemId === 'F-002')
    expect(missing?.independentAcceptance).toBeNull()
    expect(missing?.proofBlockers).toContain('independent acceptance evidence is missing')
    const historical = board.rows.find((row) => row.itemId === 'F-003')
    expect(historical?.independentAcceptance).toBeNull()
    expect(historical?.proofBlockers).toEqual([])
  })

  it('blocks gate/read paths when an authored suite is tampered on disk after verification', async () => {
    const { workspace, server } = boot()
    const cookie = await authenticate(server)
    const before = await getJson<ItemBody>(server, cookie, '/api/items/F-001')
    expect(before.board.column).toBe('done')
    writeFileSync(
      join(workspace.registryDir, 'acceptance', 'suites', 'SUITE-1', 'v1', 'files', 'case.cjs'),
      'process.exit(1)\n',
    )
    const after = await getJson<ItemBody>(server, cookie, '/api/items/F-001')
    expect(after.board.column).toBe('blocked')
    expect(after.board.proofBlockers.join(' ')).toContain('failed on-disk integrity verification')
    const board = await getJson<{
      rows: Array<{ itemId: string; column: string | null; proofBlockers: string[] }>
    }>(server, cookie, '/api/board')
    const row = board.rows.find((entry) => entry.itemId === 'F-001')
    expect(row?.column).toBe('blocked')
    expect(row?.proofBlockers.join(' ')).toContain('failed on-disk integrity verification')
  })
})
