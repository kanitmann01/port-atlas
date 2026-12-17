import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  hashIdentityCredential,
  loadIdentityStore,
  saveIdentityStore,
} from '../core/identity/store.ts'
import { proofDigest } from '../core/proof/digest.ts'
import { findPortItem, savePortItem } from '../core/registry/items.ts'
import { CACHE_DIR, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import type { PortItem, ProofRecord } from '../shared/contracts.ts'
import { verifiedProofFixture } from '../testing/acceptance-fixture.ts'
import { createServerApp, type ServerApp } from './app.ts'

const roots: string[] = []
const servers: ServerApp[] = []
const ORIGIN = 'http://127.0.0.1:4321'
const ISO = '2026-12-13T00:00:00.000Z'

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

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

function baseProof(): ProofRecord {
  return {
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
}

function targetRevisionOf(proof: ProofRecord) {
  const implementation = proof.authoritativeValidation?.implementationRevision
  if (implementation === undefined) throw new Error('no binding')
  return {
    portingRunId: implementation.portingRunId,
    branch: implementation.branch,
    baseCommit: implementation.baseCommit,
    headCommit: implementation.headCommit,
    treeHash: implementation.treeHash,
  }
}

function fullCriteria() {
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

function partialCriteria() {
  return [fullCriteria()[0]]
}

function testWorkspace(): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-absorption-'))
  roots.push(root)
  mkdirSync(join(root, CACHE_DIR), { recursive: true })
  mkdirSync(join(root, 'registry', 'items'), { recursive: true })
  mkdirSync(join(root, 'agent-desk', 'src'), { recursive: true })
  mkdirSync(join(root, 'nexuus-bot'), { recursive: true })
  writeFileSync(join(root, 'agent-desk', 'zoom.py'), 'zoom 1\nzoom 2\nzoom 3\n', 'utf8')
  writeFileSync(join(root, 'agent-desk', 'package.json'), '{}\n', 'utf8')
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
  const registryDir = workspace.registryDir
  savePortItem(registryDir, baseItem('F-015', ['C-1', 'C-2']))
  const absorbingBase = baseItem('F-017', ['A-1', 'A-2'])
  const proof = verifiedProofFixture(registryDir, absorbingBase, baseProof(), {
    criteriaRevision: 1,
    criteria: ['A-1', 'A-2'],
  })
  savePortItem(registryDir, { ...absorbingBase, proof })
  // A second absorbing item for conflict refusals; conflict is checked before proof support.
  savePortItem(registryDir, baseItem('F-021', ['A-1', 'A-2']))
  return workspace
}

async function boot(): Promise<{ workspace: Workspace; server: ServerApp; cookie: string }> {
  const workspace = testWorkspace()
  const server = createServerApp({
    workspace,
    version: '0.1.0',
    port: 4321,
    status: async () => ({
      workspace: workspace.root,
      build: null,
      stale: true,
      nodes: 0,
      repositories: [],
    }),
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

function authed(cookie: string, body?: unknown, headers: Record<string, string> = {}): RequestInit {
  return {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      origin: ORIGIN,
      cookie,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }
}

async function call(
  server: ServerApp,
  cookie: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: never }> {
  const res = await server.app.request(`${ORIGIN}${path}`, authed(cookie, body, headers))
  return { status: res.status, json: (await res.json()) as never }
}

interface AbsorbBody {
  itemId: string
  absorption: {
    present: boolean
    complete: boolean
    disposed: boolean
    coveredCount: number
    unresolvedCount: number
    blockers: string[]
    criteria: Array<{ criterionId: string; status: string; coveredBy: unknown[] }>
    disposition: { decisionRef: string } | null
  } | null
  card: {
    itemId: string
    status: string
    column: string | null
    blockers: string[]
    absorptionBlockers: string[]
  } | null
  error?: { code: string; message: string; why?: string }
}

interface ItemReadBody {
  itemId: string
  proofDigest: string | null
  absorption: AbsorbBody['absorption']
  board: {
    column: string | null
    blockers: string[]
    absorptionBlockers: string[]
  }
  lifecycle: { status: string; reason: string }
}

function absorbPayload(
  absorbing: PortItem,
  criteriaValue: unknown[],
  overrides: Record<string, unknown> = {},
) {
  const proof = absorbing.proof as ProofRecord
  return {
    by: 'owner',
    absorbingItemId: absorbing.id,
    targetRevision: targetRevisionOf(proof),
    proofDigest: proofDigest(proof),
    criteria: criteriaValue,
    decisionRef: 'shared:Decision/adr-p',
    ...overrides,
  }
}

describe('absorption HTTP surface (real handler and registry)', () => {
  it('records partial coverage, shows criterion blockers on read/board, disposes only when complete, and revalidates on read', async () => {
    const { workspace, server, cookie } = await boot()
    const absorbing = findPortItem(workspace.registryDir, 'F-017') as PortItem
    const partial = await call(
      server,
      cookie,
      '/api/items/F-015/absorb',
      absorbPayload(absorbing, partialCriteria()),
    )
    expect(partial.status).toBe(200)
    const partialBody = partial.json as unknown as AbsorbBody
    expect(partialBody.absorption?.coveredCount).toBe(1)
    expect(partialBody.absorption?.unresolvedCount).toBe(1)
    expect(partialBody.absorption?.complete).toBe(false)
    expect(
      partialBody.absorption?.criteria.map((entry) => [entry.criterionId, entry.status]),
    ).toEqual([
      ['C-1', 'covered'],
      ['C-2', 'unresolved'],
    ])
    expect(partialBody.card?.column).toBe('blocked')
    expect(partialBody.card?.blockers.join(' ')).toContain('no explicit absorption mapping')
    expect(partialBody.card?.absorptionBlockers.length).toBeGreaterThan(0)

    const read = await call(server, cookie, '/api/items/F-015')
    expect(read.status).toBe(200)
    const readBody = read.json as unknown as ItemReadBody
    expect(readBody.absorption?.present).toBe(true)
    expect(readBody.board.column).toBe('blocked')
    expect(readBody.board.absorptionBlockers.join(' ')).toContain('unresolved')
    expect(readBody.lifecycle.status).not.toBe('skipped')

    const absorptionRead = await call(server, cookie, '/api/items/F-015/absorption')
    expect(absorptionRead.status).toBe(200)
    expect(
      (absorptionRead.json as unknown as { absorption: AbsorbBody['absorption'] }).absorption
        ?.complete,
    ).toBe(false)

    const partialDispose = await call(server, cookie, '/api/items/F-015/dispose-absorbed', {
      by: 'owner',
      decisionRef: 'shared:Decision/adr-d',
    })
    expect(partialDispose.status).toBe(409)
    expect((partialDispose.json as unknown as AbsorbBody).error?.code).toBe(
      'ATLAS_ABSORPTION_INCOMPLETE',
    )
    expect(findPortItem(workspace.registryDir, 'F-015')?.absorbedBy?.disposition).toBeUndefined()

    const complete = await call(server, cookie, '/api/items/F-015/absorb', {
      ...absorbPayload(absorbing, fullCriteria()),
      replace: true,
    })
    expect(complete.status).toBe(200)
    const completeBody = complete.json as unknown as AbsorbBody
    expect(completeBody.absorption?.complete).toBe(true)
    expect(completeBody.absorption?.coveredCount).toBe(2)
    expect(completeBody.absorption?.blockers.join(' ')).toContain(
      'owner disposal decision reference is missing',
    )

    const disposed = await call(server, cookie, '/api/items/F-015/dispose-absorbed', {
      by: 'owner',
      decisionRef: 'shared:Decision/adr-d',
    })
    expect(disposed.status).toBe(200)
    const disposedBody = disposed.json as unknown as AbsorbBody
    expect(disposedBody.absorption?.disposed).toBe(true)
    expect(disposedBody.card?.status).toBe('skipped')
    expect(disposedBody.card?.column).toBeNull()
    expect(findPortItem(workspace.registryDir, 'F-015')?.absorbedBy?.disposition?.decisionRef).toBe(
      'shared:Decision/adr-d',
    )

    const disposedRead = await call(server, cookie, '/api/items/F-015')
    const disposedReadBody = disposedRead.json as unknown as ItemReadBody
    expect(disposedReadBody.lifecycle.status).toBe('skipped')
    expect(disposedReadBody.lifecycle.reason).toContain('Absorbed by F-017')
    expect(disposedReadBody.board.column).toBeNull()

    // A later proof/implementation change invalidates the disposed coverage on read and board.
    const changedAbsorbing: PortItem = {
      ...absorbing,
      proof: {
        ...(absorbing.proof as ProofRecord),
        behaviourChecks: [
          {
            kind: 'unit',
            name: 'absorb check',
            result: 'failed',
            evidence: 'pr-absorb output',
          },
        ],
      },
    }
    savePortItem(workspace.registryDir, changedAbsorbing)
    const staleRead = await call(server, cookie, '/api/items/F-015')
    const staleBody = staleRead.json as unknown as ItemReadBody
    expect(staleBody.absorption?.disposed).toBe(false)
    expect(staleBody.absorption?.complete).toBe(false)
    expect(staleBody.absorption?.blockers.join(' ')).toContain('proof digest is stale')
    expect(staleBody.board.column).toBe('blocked')
    expect(staleBody.lifecycle.status).not.toBe('skipped')
    const board = await call(server, cookie, '/api/board')
    const boardBody = board.json as unknown as {
      cards: Array<{ itemId: string; column: string; blockers: string[] }>
      rows: Array<{ itemId: string; column: string | null }>
    }
    expect(boardBody.cards.find((card) => card.itemId === 'F-015')?.column).toBe('blocked')
    expect(boardBody.cards.find((card) => card.itemId === 'F-015')?.blockers.join(' ')).toContain(
      'proof digest is stale',
    )
    expect(boardBody.rows.find((row) => row.itemId === 'F-015')?.column).toBe('blocked')
  })

  it('refuses coded invalid relationships, duplicates, conflicts, stale revisions and non-owner identities writing nothing', async () => {
    const { workspace, server, cookie } = await boot()
    const absorbing = findPortItem(workspace.registryDir, 'F-017') as PortItem
    const second = findPortItem(workspace.registryDir, 'F-021') as PortItem
    const itemPath = join(workspace.registryDir, 'items', 'F-015.json')
    const eventsPath = join(workspace.registryDir, 'events.jsonl')
    const eventsBefore = (() => {
      try {
        return readFileSync(eventsPath, 'utf8')
      } catch {
        return ''
      }
    })()

    const self = await call(server, cookie, '/api/items/F-015/absorb', {
      ...absorbPayload(absorbing, fullCriteria()),
      absorbingItemId: 'F-015',
    })
    expect(self.status).toBe(409)
    expect((self.json as unknown as AbsorbBody).error?.code).toBe('ATLAS_ABSORPTION_SELF')

    const unknownItem = await call(server, cookie, '/api/items/F-015/absorb', {
      ...absorbPayload(absorbing, fullCriteria()),
      absorbingItemId: 'F-999',
    })
    expect(unknownItem.status).toBe(404)
    expect((unknownItem.json as unknown as AbsorbBody).error?.code).toBe(
      'ATLAS_ABSORPTION_UNKNOWN_ITEM',
    )

    const unknownCriterion = await call(server, cookie, '/api/items/F-015/absorb', {
      ...absorbPayload(absorbing, [
        {
          criterionId: 'C-1',
          coveredBy: [
            { criterionId: 'A-404', checkNames: ['absorb check'], evidence: ['pr-absorb output'] },
          ],
        },
      ]),
    })
    expect(unknownCriterion.status).toBe(400)
    expect((unknownCriterion.json as unknown as AbsorbBody).error?.code).toBe(
      'ATLAS_ABSORPTION_UNKNOWN_CRITERION',
    )

    const stale = await call(server, cookie, '/api/items/F-015/absorb', {
      ...absorbPayload(absorbing, fullCriteria()),
      proofDigest: 'f'.repeat(64),
    })
    expect(stale.status).toBe(409)
    expect((stale.json as unknown as AbsorbBody).error?.code).toBe('ATLAS_ABSORPTION_STALE')

    const staleTarget = await call(server, cookie, '/api/items/F-015/absorb', {
      ...absorbPayload(absorbing, fullCriteria()),
      targetRevision: {
        ...absorbPayload(absorbing, fullCriteria()).targetRevision,
        headCommit: 'other-head',
      },
    })
    expect(staleTarget.status).toBe(409)
    expect((staleTarget.json as unknown as AbsorbBody).error?.code).toBe('ATLAS_ABSORPTION_STALE')

    // Duplicate mapping and duplicate assignment: coded refusal, nothing written.
    const duplicateMapping = await call(server, cookie, '/api/items/F-015/absorb', {
      ...absorbPayload(absorbing, [
        ...fullCriteria(),
        {
          criterionId: 'C-1',
          coveredBy: [
            { criterionId: 'A-1', checkNames: ['absorb check'], evidence: ['pr-absorb output'] },
          ],
        },
      ]),
    })
    expect(duplicateMapping.status).toBe(409)
    expect((duplicateMapping.json as unknown as AbsorbBody).error?.code).toBe(
      'ATLAS_ABSORPTION_DUPLICATE',
    )

    const recorded = await call(
      server,
      cookie,
      '/api/items/F-015/absorb',
      absorbPayload(absorbing, fullCriteria()),
    )
    expect(recorded.status).toBe(200)
    const duplicate = await call(
      server,
      cookie,
      '/api/items/F-015/absorb',
      absorbPayload(absorbing, fullCriteria()),
    )
    expect(duplicate.status).toBe(409)
    expect((duplicate.json as unknown as AbsorbBody).error?.code).toBe('ATLAS_ABSORPTION_DUPLICATE')
    const conflict = await call(
      server,
      cookie,
      '/api/items/F-015/absorb',
      absorbPayload(absorbing, fullCriteria(), { absorbingItemId: second.id }),
    )
    expect(conflict.status).toBe(409)
    expect((conflict.json as unknown as AbsorbBody).error?.code).toBe('ATLAS_ABSORPTION_CONFLICT')

    // Identity store with agent and validation identities: neither can absorb.
    const store = loadIdentityStore(workspace.registryDir)
    saveIdentityStore(workspace.registryDir, {
      ...store,
      identities: [
        ...store.identities,
        {
          id: 'agent-1',
          kind: 'agent',
          credentialHash: hashIdentityCredential('agent-secret'),
        },
        {
          id: 'validation-1',
          kind: 'validation',
          credentialHash: hashIdentityCredential('validation-secret'),
        },
      ],
    })
    const agentCall = await call(
      server,
      cookie,
      '/api/items/F-015/absorb',
      absorbPayload(absorbing, fullCriteria(), { replace: true, by: 'agent-1' }),
      { 'x-atlas-identity': 'agent-1', 'x-atlas-identity-credential': 'agent-secret' },
    )
    expect(agentCall.status).toBe(403)
    expect((agentCall.json as unknown as AbsorbBody).error?.code).toBe('ATLAS_IDENTITY_DENIED')
    const validationCall = await call(
      server,
      cookie,
      '/api/items/F-015/absorb',
      absorbPayload(absorbing, fullCriteria(), { replace: true, by: 'validation-1' }),
      {
        'x-atlas-identity': 'validation-1',
        'x-atlas-identity-credential': 'validation-secret',
      },
    )
    expect(validationCall.status).toBe(403)
    expect((validationCall.json as unknown as AbsorbBody).error?.code).toBe(
      'ATLAS_IDENTITY_VALIDATION_WORKSPACE_REQUIRED',
    )
    // Only the successful record changed the item and event log; refusals wrote nothing extra.
    const eventsAfter = readFileSync(eventsPath, 'utf8')
    expect(
      eventsAfter.slice(eventsBefore.length).match(/"kind":"absorption\.recorded"/g),
    ).toHaveLength(1)
    const after = JSON.parse(readFileSync(itemPath, 'utf8')) as PortItem
    expect(after.absorbedBy?.criteria).toHaveLength(2)
  })
  it('keeps item read, absorption route and board consistent when the current owner identity changes', async () => {
    const { workspace, server, cookie } = await boot()
    const absorbing = findPortItem(workspace.registryDir, 'F-017') as PortItem
    const recorded = await call(
      server,
      cookie,
      '/api/items/F-015/absorb',
      absorbPayload(absorbing, fullCriteria()),
    )
    expect(recorded.status).toBe(200)
    const disposed = await call(server, cookie, '/api/items/F-015/dispose-absorbed', {
      by: 'owner',
      decisionRef: 'shared:Decision/adr-d',
    })
    expect(disposed.status).toBe(200)
    const before = await call(server, cookie, '/api/items/F-015')
    const beforeBody = before.json as unknown as ItemReadBody
    expect(beforeBody.lifecycle.status).toBe('skipped')
    expect(beforeBody.absorption?.disposed).toBe(true)

    const store = loadIdentityStore(workspace.registryDir)
    saveIdentityStore(workspace.registryDir, {
      ...store,
      ownerIdentityId: 'alice',
      identities: [{ id: 'alice', kind: 'owner' }],
    })
    const absorptionRoute = await call(server, cookie, '/api/items/F-015/absorption')
    const absorptionBody = absorptionRoute.json as unknown as {
      absorption: AbsorbBody['absorption']
    }
    expect(absorptionBody.absorption?.disposed).toBe(false)
    expect(absorptionBody.absorption?.blockers.join(' ')).toContain(
      'does not match the current owner identity alice',
    )
    const read = await call(server, cookie, '/api/items/F-015')
    const readBody = read.json as unknown as ItemReadBody
    expect(readBody.absorption?.disposed).toBe(false)
    expect(readBody.absorption?.blockers.join(' ')).toContain(
      'does not match the current owner identity alice',
    )
    expect(readBody.lifecycle.status).not.toBe('skipped')
    expect(readBody.board.column).toBe('blocked')
    expect(readBody.board.absorptionBlockers.join(' ')).toContain(
      'does not match the current owner identity alice',
    )
    const board = await call(server, cookie, '/api/board')
    const boardBody = board.json as unknown as {
      rows: Array<{
        itemId: string
        status: string
        column: string | null
        absorption: { disposed: boolean; blockers: string[] } | null
      }>
    }
    const row = boardBody.rows.find((entry) => entry.itemId === 'F-015')
    expect(row?.status).not.toBe('skipped')
    expect(row?.column).toBe('blocked')
    expect(row?.absorption?.disposed).toBe(false)
    expect(row?.absorption?.blockers.join(' ')).toContain(
      'does not match the current owner identity alice',
    )
  })
})
