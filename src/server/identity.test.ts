import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { addIdentity, grantDelegation, setWorkspaceClassification } from '../core/identity/store.ts'
import { proofDigest } from '../core/proof/digest.ts'
import { savePortItem } from '../core/registry/items.ts'
import { CACHE_DIR, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import { createServerApp, type ServerApp } from './app.ts'

const roots: string[] = []
const servers: ServerApp[] = []
const ORIGIN = 'http://127.0.0.1:4398'
const ISO = '2026-12-13T00:00:00.000Z'

function testWorkspace(withIdentities = false): Workspace {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-identity-'))
  roots.push(root)
  mkdirSync(join(root, CACHE_DIR), { recursive: true })
  mkdirSync(join(root, 'registry', 'items'), { recursive: true })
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
  if (withIdentities) {
    addIdentity({
      registryDir: workspace.registryDir,
      id: 'delegate-dana',
      kind: 'delegated-operator',
    })
    addIdentity({ registryDir: workspace.registryDir, id: 'agent-a', kind: 'agent' })
    addIdentity({ registryDir: workspace.registryDir, id: 'validator', kind: 'validation' })
    grantDelegation({
      registryDir: workspace.registryDir,
      to: 'delegate-dana',
      scopes: ['criteria.prepare', 'criteria.disposition', 'proposal.review'],
      evidenceRevision: 'criteria:1',
      validFrom: '2026-12-01T00:00:00.000Z',
      validUntil: '2026-12-31T00:00:00.000Z',
    })
  }
  return workspace
}

function seedItem(workspace: Workspace, id = 'F-001'): void {
  savePortItem(workspace.registryDir, {
    schemaVersion: 1,
    id,
    title: `Item ${id}`,
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/ask.py'],
    links: [],
    tickets: [],
  })
}

function approvedCriteria() {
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

function proof() {
  return {
    behaviourChecks: [
      { kind: 'unit' as const, name: 'zoom works', result: 'passed' as const, evidence: 'pr-1' },
    ],
    tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
      tier,
      outcome: 'matched' as const,
      sourcePointer: `agent-desk:${tier}`,
      targetPointer: `nexuus-bot:${tier}`,
    })),
    exceptions: [
      {
        tier: 'tier2' as const,
        sourceBehaviour: 'old wording',
        targetDifference: 'new wording',
        reason: 'localise',
      },
    ],
    leanness: { singleUseHelpers: ['zoom-helper'], productionLoc: 10, testLoc: 5 },
  }
}

function seedReturned(workspace: Workspace): string {
  savePortItem(workspace.registryDir, {
    schemaVersion: 1,
    id: 'F-001',
    title: 'Item F-001',
    area: 'Ask',
    parity: 'none',
    sourceNodeIds: ['agent-desk:File/ask.py'],
    links: [],
    tickets: [],
    criteria: approvedCriteria(),
    proof: proof(),
  })
  const entry = {
    itemId: 'F-001',
    queuedAt: ISO,
    state: 'assigned' as const,
    jobSheet: {
      itemId: 'F-001',
      title: 'Item F-001',
      area: 'Ask',
      revision: 1,
      generatedAt: ISO,
      criteriaRevision: 1,
      sourcePointers: [],
      behaviourToPreserve: [],
      targetConventions: [],
      doneMeaning: [],
      approvedExceptions: [],
      advisorDispositions: [],
    },
    assignment: {
      agentId: 'agent-a',
      assignedAt: ISO,
      targetPath: join(workspace.root, 'target'),
      sourcePath: join(workspace.root, 'source'),
    },
  }
  writeFileSync(
    join(workspace.registryDir, 'queue.json'),
    JSON.stringify({ schemaVersion: 1, entries: [entry] }),
  )
  const digest = proofDigest(proof() as never)
  return digest
}

async function boot(withIdentities = false): Promise<{
  workspace: Workspace
  server: ServerApp
  cookie: string
}> {
  const workspace = testWorkspace(withIdentities)
  const server = createServerApp({
    workspace,
    version: '0.1.0',
    port: 4398,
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

function post(cookie: string, body: unknown, identity?: string): RequestInit {
  return {
    method: 'POST',
    headers: {
      origin: ORIGIN,
      cookie,
      'content-type': 'application/json',
      ...(identity === undefined ? {} : { 'x-atlas-identity': identity }),
    },
    body: JSON.stringify(body),
  }
}

function get(cookie: string, identity?: string): RequestInit {
  return {
    headers: {
      origin: ORIGIN,
      cookie,
      ...(identity === undefined ? {} : { 'x-atlas-identity': identity }),
    },
  }
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('the server identity binding (real builder, real handler)', () => {
  it('reports the session owner, switches identities, and refuses a validation identity in production', async () => {
    const { server, cookie } = await boot(true)
    const identity = await server.app.request(`${ORIGIN}/api/session/identity`, get(cookie))
    expect(identity.status).toBe(200)
    expect(await identity.json()).toMatchObject({
      session: {
        authenticated: true,
        identity: { id: 'owner', kind: 'owner', canRatify: true, validationOnly: false },
        workspaceClassification: 'production',
      },
    })
    const switched = await server.app.request(
      `${ORIGIN}/api/session/identity`,
      post(cookie, { identityId: 'delegate-dana' }),
    )
    expect(switched.status).toBe(200)
    expect(await switched.json()).toMatchObject({
      session: { identity: { id: 'delegate-dana', kind: 'delegated-operator' } },
    })
    const validation = await server.app.request(
      `${ORIGIN}/api/session/identity`,
      post(cookie, { identityId: 'validator' }),
    )
    expect(validation.status).toBe(403)
    expect(((await validation.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_VALIDATION_WORKSPACE_REQUIRED',
    )
    const unknown = await server.app.request(
      `${ORIGIN}/api/items/F-001/skip`,
      post(cookie, { by: 'owner', decisionRef: 'd1' }, 'nobody'),
    )
    expect(unknown.status).toBe(403)
    expect(((await unknown.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_UNKNOWN',
    )
  })

  it('refuses owner spoofing from a delegated identity and allows granted preparation only', async () => {
    const { workspace, server, cookie } = await boot(true)
    seedItem(workspace)
    const entry = {
      id: 'criterion-1',
      tier: 'tier2',
      currentBehaviour: 'old',
      expectedBehaviour: 'new',
      evidence: ['agent-desk:File/ask.py'],
    }
    const spoofDraft = await server.app.request(`${ORIGIN}/api/items/F-001/criteria`, {
      method: 'PUT',
      headers: {
        origin: ORIGIN,
        cookie: cookie,
        'content-type': 'application/json',
        'x-atlas-identity': 'agent-a',
      },
      body: JSON.stringify({ expectedRevision: 0, entries: [entry] }),
    })
    expect(spoofDraft.status).toBe(403)
    expect(((await spoofDraft.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_DENIED',
    )

    const draft = await server.app.request(`${ORIGIN}/api/items/F-001/criteria`, {
      method: 'PUT',
      headers: {
        origin: ORIGIN,
        cookie,
        'content-type': 'application/json',
        'x-atlas-identity': 'delegate-dana',
      },
      body: JSON.stringify({
        expectedRevision: 0,
        entries: [entry],
        advisorNotes: [{ id: 'note-1', text: 'watch pan' }],
      }),
    })
    expect(draft.status).toBe(200)
    const waived = await server.app.request(
      `${ORIGIN}/api/items/F-001/criteria/notes/note-1/waive`,
      post(cookie, { expectedRevision: 1, by: 'owner', reason: 'covered' }, 'delegate-dana'),
    )
    expect(waived.status).toBe(403)
    expect(((await waived.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_SPOOF_REFUSED',
    )
    const ownWaive = await server.app.request(
      `${ORIGIN}/api/items/F-001/criteria/notes/note-1/waive`,
      post(
        cookie,
        { expectedRevision: 1, by: 'delegate-dana', reason: 'covered' },
        'delegate-dana',
      ),
    )
    expect(ownWaive.status).toBe(200)
    const delegatedApprove = await server.app.request(
      `${ORIGIN}/api/items/F-001/criteria/approve`,
      post(cookie, { expectedRevision: 2, by: 'delegate-dana' }, 'delegate-dana'),
    )
    expect(delegatedApprove.status).toBe(403)
    expect(((await delegatedApprove.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_OWNER_REQUIRED',
    )
    const ownerApprove = await server.app.request(
      `${ORIGIN}/api/items/F-001/criteria/approve`,
      post(cookie, { expectedRevision: 2, by: 'owner' }, 'owner'),
    )
    expect(ownerApprove.status).toBe(200)
    const body = (await ownerApprove.json()) as {
      criteria: { approval: { gateRecord: Record<string, unknown> } }
    }
    expect(body.criteria.approval.gateRecord).toMatchObject({
      identityId: 'owner',
      identityKind: 'owner',
      decision: 'criteria approved',
      criteriaRevision: 2,
    })
  })

  it('refuses delegated and agent final gate actions, and lets the owner ratify with recorded attribution', async () => {
    const { workspace, server, cookie } = await boot(true)
    const digest = seedReturned(workspace)
    const base = { targetDifference: 'new wording', expectedProofDigest: digest }

    for (const [identity, expectedCode] of [
      ['delegate-dana', 'ATLAS_IDENTITY_OWNER_REQUIRED'],
      ['agent-a', 'ATLAS_IDENTITY_DENIED'],
    ] as const) {
      const refused = await server.app.request(
        `${ORIGIN}/api/board/F-001/approve-exception`,
        post(cookie, { by: identity, ...base }, identity),
      )
      expect(refused.status).toBe(403)
      expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(expectedCode)
    }
    const agentSpoof = await server.app.request(
      `${ORIGIN}/api/board/F-001/approve-leanness`,
      post(cookie, { by: 'owner', expectedProofDigest: digest }, 'agent-a'),
    )
    expect(agentSpoof.status).toBe(403)
    expect(((await agentSpoof.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_SPOOF_REFUSED',
    )

    const approved = await server.app.request(
      `${ORIGIN}/api/board/F-001/approve-exception`,
      post(cookie, { by: 'owner', ...base }, 'owner'),
    )
    expect(approved.status).toBe(200)
    const leanness = await server.app.request(
      `${ORIGIN}/api/board/F-001/approve-leanness`,
      post(cookie, { by: 'owner', expectedProofDigest: digest }, 'owner'),
    )
    expect(leanness.status).toBe(200)
    const confirmed = await server.app.request(
      `${ORIGIN}/api/board/F-001/confirm-done`,
      post(cookie, { by: 'owner', expectedProofDigest: digest }, 'owner'),
    )
    expect(confirmed.status).toBe(200)

    const item = await server.app.request(`${ORIGIN}/api/items/F-001`, get(cookie))
    const itemBody = (await item.json()) as {
      proof: {
        exceptions: Array<{ gateRecord: Record<string, unknown> }>
        leanness: { gateRecord: Record<string, unknown> }
        ownerConfirmation: { gateRecord: Record<string, unknown> }
      }
      proofDigest: string
    }
    expect(itemBody.proofDigest).toBe(digest)
    expect(itemBody.proof.exceptions[0]?.gateRecord).toMatchObject({
      identityId: 'owner',
      identityKind: 'owner',
      decision: 'exception approved',
    })
    expect(itemBody.proof.leanness.gateRecord).toMatchObject({
      decision: 'leanness breach approved',
    })
    expect(itemBody.proof.ownerConfirmation.gateRecord).toMatchObject({
      decision: 'done confirmed',
    })
    const events = new (await import('../core/events/log.ts')).EventLog(
      join(workspace.registryDir, 'events.jsonl'),
    ).read()
    expect(events.find((event) => event.kind === 'board.doneConfirmed')).toMatchObject({
      identityId: 'owner',
      identityKind: 'owner',
      decision: 'done confirmed',
    })
  })

  it('supports the full simulated workflow for a validation identity only in a validation workspace', async () => {
    const { workspace, server, cookie } = await boot(true)
    seedItem(workspace)
    setWorkspaceClassification(workspace.registryDir, 'validation')
    const criterion = {
      id: 'criterion-1',
      tier: 'tier2',
      currentBehaviour: 'old',
      expectedBehaviour: 'new',
      evidence: ['agent-desk:File/ask.py'],
    }
    const draft = await server.app.request(`${ORIGIN}/api/items/F-001/criteria`, {
      method: 'PUT',
      headers: {
        origin: ORIGIN,
        cookie,
        'content-type': 'application/json',
        'x-atlas-identity': 'validator',
      },
      body: JSON.stringify({ expectedRevision: 0, entries: [criterion] }),
    })
    expect(draft.status).toBe(200)
    const approved = await server.app.request(
      `${ORIGIN}/api/items/F-001/criteria/approve`,
      post(cookie, { expectedRevision: 1, by: 'validator' }, 'validator'),
    )
    expect(approved.status).toBe(200)
    const approvedBody = (await approved.json()) as {
      criteria: { approval: { gateRecord: Record<string, unknown> } }
    }
    expect(approvedBody.criteria.approval.gateRecord).toMatchObject({
      identityId: 'validator',
      identityKind: 'validation',
      validationOnly: true,
    })
    const enqueued = await server.app.request(`${ORIGIN}/api/queue/F-001/enqueue`, post(cookie, {}))
    expect(enqueued.status).toBe(200)
    const assigned = await server.app.request(
      `${ORIGIN}/api/queue/F-001/assign`,
      post(cookie, { agentId: 'validator' }),
    )
    expect(assigned.status).toBe(200)
    const returned = await server.app.request(
      `${ORIGIN}/api/board/F-001/return`,
      post(cookie, { by: 'validator', proof: proof(), expectedCriteriaRevision: 1 }, 'validator'),
    )
    expect(returned.status).toBe(200)
    const itemRead = await server.app.request(`${ORIGIN}/api/items/F-001`, get(cookie))
    const digest = ((await itemRead.json()) as { proofDigest: string }).proofDigest
    for (const [route, body] of [
      [
        'approve-exception',
        { by: 'validator', targetDifference: 'new wording', expectedProofDigest: digest },
      ],
      ['approve-leanness', { by: 'validator', expectedProofDigest: digest }],
      ['confirm-done', { by: 'validator', expectedProofDigest: digest }],
    ] as const) {
      const response = await server.app.request(
        `${ORIGIN}/api/board/F-001/${route}`,
        post(cookie, body, 'validator'),
      )
      expect(response.status, route).toBe(200)
    }
    const done = await server.app.request(`${ORIGIN}/api/items/F-001`, get(cookie))
    const doneBody = (await done.json()) as {
      proof: { ownerConfirmation: { gateRecord: { validationOnly: boolean } } }
      board: { column: string }
    }
    expect(doneBody.board.column).toBe('done')
    expect(doneBody.proof.ownerConfirmation.gateRecord.validationOnly).toBe(true)
    const events = await server.app.request(`${ORIGIN}/api/events?limit=50`, get(cookie))
    const eventsBody = (await events.json()) as {
      events: Array<{ kind: string; validationOnly?: boolean; identityId?: string }>
    }
    expect(
      eventsBody.events.filter((event) => event.kind.startsWith('board.')).length,
    ).toBeGreaterThan(0)
    for (const event of eventsBody.events.filter((entry) => entry.kind.startsWith('board.'))) {
      expect(event).toMatchObject({
        identityId: 'validator',
        validationOnly: true,
      })
    }
  })

  it('annotates historical proxy events and approvals without rewriting the event log', async () => {
    const { workspace, server, cookie } = await boot()
    const historical = {
      kind: 'criteria.approved',
      subjectId: 'F-001',
      actor: 'owner',
      time: '2026-12-01T00:00:00.000Z',
      after: { revision: 1, by: 'mig2-operator-proxy', at: '2026-12-01T00:00:00.000Z' },
    }
    const live = {
      kind: 'board.returned',
      subjectId: 'F-001',
      actor: 'opencode-live166',
      time: '2026-12-02T00:00:00.000Z',
    }
    const logPath = join(workspace.registryDir, 'events.jsonl')
    writeFileSync(logPath, `${JSON.stringify(historical)}\n${JSON.stringify(live)}\n`)
    const before = readFileSync(logPath, 'utf8')
    const response = await server.app.request(`${ORIGIN}/api/events?limit=10`, get(cookie))
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      events: Array<{ kind: string; annotations: Array<{ kind: string; message: string }> }>
    }
    const historicalEvent = body.events.find((event) => event.kind === 'criteria.approved')
    expect(historicalEvent?.annotations[0]).toMatchObject({ kind: 'proxy-action' })
    expect(historicalEvent?.annotations[0]?.message).toContain('not human owner ratification')
    expect(
      body.events.find((event) => event.kind === 'board.returned')?.annotations[0],
    ).toMatchObject({ kind: 'proxy-action' })
    expect(readFileSync(logPath, 'utf8')).toBe(before)

    seedItem(workspace)
    const itemPath = join(workspace.registryDir, 'items', 'F-001.json')
    const stored = JSON.parse(readFileSync(itemPath, 'utf8')) as Record<string, unknown>
    const withProxyApproval = {
      ...stored,
      proof: {
        behaviourChecks: [],
        tiers: [],
        exceptions: [
          {
            tier: 'tier2',
            sourceBehaviour: 'old',
            targetDifference: 'new',
            reason: 'r',
            approver: 'mig2-operator-proxy',
          },
        ],
      },
    }
    writeFileSync(itemPath, JSON.stringify(withProxyApproval))
    const item = await server.app.request(`${ORIGIN}/api/items/F-001`, get(cookie))
    const itemBody = (await item.json()) as {
      approvalAnnotations: Array<{ kind: string; message: string }>
    }
    expect(itemBody.approvalAnnotations[0]?.message).toContain('mig2-operator-proxy')
  })
})
