import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  migrateLegacyProofQualification,
  proofQualificationFilePath,
} from '../core/board/qualification.ts'
import {
  addIdentity,
  ensureIdentityStore,
  grantDelegation,
  setWorkspaceClassification,
} from '../core/identity/store.ts'
import { proofDigest } from '../core/proof/digest.ts'
import { assignQueuedItem, enqueueItem } from '../core/queue/store.ts'
import { findPortItem, savePortItem } from '../core/registry/items.ts'
import { CACHE_DIR, type Workspace, workspaceFrom } from '../core/workspace/config.ts'
import { legacyProofQualification } from '../testing/acceptance-fixture.ts'
import { createServerApp, type ServerApp } from './app.ts'

const roots: string[] = []
const servers: ServerApp[] = []
const ORIGIN = 'http://127.0.0.1:4398'
const ISO = '2026-12-13T00:00:00.000Z'

interface Credentials {
  owner: string
  delegate: string
  agent: string
  validator: string
}

function seedIdentities(workspace: Workspace): Credentials {
  const ensured = ensureIdentityStore(workspace.registryDir)
  const owner = ensured.ownerCredential
  if (owner === undefined) throw new Error('test setup expected an owner credential')
  const delegate = addIdentity({
    registryDir: workspace.registryDir,
    credential: owner,
    id: 'delegate-dana',
    kind: 'delegated-operator',
  }).credential
  const agent = addIdentity({
    registryDir: workspace.registryDir,
    credential: owner,
    id: 'agent-a',
    kind: 'agent',
  }).credential
  const validator = addIdentity({
    registryDir: workspace.registryDir,
    credential: owner,
    id: 'validator',
    kind: 'validation',
  }).credential
  grantDelegation({
    registryDir: workspace.registryDir,
    credential: owner,
    to: 'delegate-dana',
    scopes: ['criteria.prepare', 'criteria.disposition', 'proposal.review'],
    evidenceRevision: 'criteria:1',
    validFrom: '2026-12-01T00:00:00.000Z',
    validUntil: '2026-12-31T00:00:00.000Z',
  })
  return { owner, delegate, agent, validator }
}

function testWorkspace(withIdentities = false): {
  workspace: Workspace
  credentials?: Credentials
} {
  const root = mkdtempSync(join(tmpdir(), 'port-atlas-identity-'))
  roots.push(root)
  mkdirSync(join(root, CACHE_DIR), { recursive: true })
  mkdirSync(join(root, 'registry', 'items'), { recursive: true })
  mkdirSync(join(root, 'agent-desk'), { recursive: true })
  mkdirSync(join(root, 'nexuus-bot'), { recursive: true })
  writeFileSync(join(root, 'agent-desk', 'ask.py'), 'ask 1\nask 2\nask 3\n', 'utf8')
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
  const credentials = withIdentities ? seedIdentities(workspace) : undefined
  return { workspace, ...(credentials === undefined ? {} : { credentials }) }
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
    qualification: legacyProofQualification(),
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
  const migrated = migrateLegacyProofQualification({
    registryDir: workspace.registryDir,
    itemId: 'F-001',
    identity: 'owner',
    by: 'owner',
  })
  return proofDigest(migrated.proof as never)
}

async function boot(withIdentities = false): Promise<{
  workspace: Workspace
  server: ServerApp
  cookie: string
  credentials: Credentials
}> {
  const { workspace, credentials } = testWorkspace(withIdentities)
  if (credentials === undefined) throw new Error('test expected seeded identities')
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
  return { workspace, server, cookie, credentials }
}

function post(cookie: string, body: unknown, identity?: string, credential?: string): RequestInit {
  return {
    method: 'POST',
    headers: {
      origin: ORIGIN,
      cookie,
      'content-type': 'application/json',
      ...(identity === undefined ? {} : { 'x-atlas-identity': identity }),
      ...(credential === undefined ? {} : { 'x-atlas-identity-credential': credential }),
    },
    body: JSON.stringify(body),
  }
}

function get(cookie: string, identity?: string, credential?: string): RequestInit {
  return {
    headers: {
      origin: ORIGIN,
      cookie,
      ...(identity === undefined ? {} : { 'x-atlas-identity': identity }),
      ...(credential === undefined ? {} : { 'x-atlas-identity-credential': credential }),
    },
  }
}

function del(cookie: string, identity?: string, credential?: string): RequestInit {
  return {
    method: 'DELETE',
    headers: {
      origin: ORIGIN,
      cookie,
      ...(identity === undefined ? {} : { 'x-atlas-identity': identity }),
      ...(credential === undefined ? {} : { 'x-atlas-identity-credential': credential }),
    },
  }
}

function put(cookie: string, body: unknown, identity?: string, credential?: string): RequestInit {
  return {
    method: 'PUT',
    headers: {
      origin: ORIGIN,
      cookie,
      'content-type': 'application/json',
      ...(identity === undefined ? {} : { 'x-atlas-identity': identity }),
      ...(credential === undefined ? {} : { 'x-atlas-identity-credential': credential }),
    },
    body: JSON.stringify(body),
  }
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('the server identity binding (real builder, real handler)', () => {
  it('binds the handshake session to owner and requires the target credential to switch or override identity', async () => {
    const { server, cookie, credentials } = await boot(true)
    const identity = await server.app.request(`${ORIGIN}/api/session/identity`, get(cookie))
    expect(identity.status).toBe(200)
    expect(await identity.json()).toMatchObject({
      session: {
        authenticated: true,
        identity: { id: 'owner', kind: 'owner', canRatify: true, validationOnly: false },
        workspaceClassification: 'production',
      },
    })

    const noCredential = await server.app.request(
      `${ORIGIN}/api/session/identity`,
      post(cookie, { identityId: 'delegate-dana' }),
    )
    expect(noCredential.status).toBe(403)
    expect(((await noCredential.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_CREDENTIAL_REQUIRED',
    )

    const withDelegateCredential = await server.app.request(
      `${ORIGIN}/api/session/identity`,
      post(cookie, { identityId: 'delegate-dana', credential: credentials.delegate }),
    )
    expect(withDelegateCredential.status).toBe(200)
    expect(await withDelegateCredential.json()).toMatchObject({
      session: { identity: { id: 'delegate-dana', kind: 'delegated-operator' } },
    })

    const escalateNoCredential = await server.app.request(
      `${ORIGIN}/api/session/identity`,
      post(cookie, { identityId: 'owner' }),
    )
    expect(escalateNoCredential.status).toBe(403)
    expect(((await escalateNoCredential.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_CREDENTIAL_REQUIRED',
    )
    const escalateWrongCredential = await server.app.request(
      `${ORIGIN}/api/session/identity`,
      post(cookie, { identityId: 'owner', credential: credentials.delegate }),
    )
    expect(escalateWrongCredential.status).toBe(403)
    expect(((await escalateWrongCredential.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_CREDENTIAL_INVALID',
    )

    const bareHeader = await server.app.request(
      `${ORIGIN}/api/board/F-001/approve-leanness`,
      post(cookie, { by: 'owner', expectedProofDigest: '0'.repeat(64) }, 'owner'),
    )
    expect(bareHeader.status).toBe(403)
    expect(((await bareHeader.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_CREDENTIAL_REQUIRED',
    )
    const wrongHeaderCredential = await server.app.request(
      `${ORIGIN}/api/board/F-001/approve-leanness`,
      post(
        cookie,
        { by: 'owner', expectedProofDigest: '0'.repeat(64) },
        'owner',
        credentials.delegate,
      ),
    )
    expect(wrongHeaderCredential.status).toBe(403)
    expect(((await wrongHeaderCredential.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_CREDENTIAL_INVALID',
    )

    const unknown = await server.app.request(
      `${ORIGIN}/api/items/F-001/skip`,
      post(cookie, { by: 'owner', decisionRef: 'd1' }, 'nobody', 'whatever'),
    )
    expect(unknown.status).toBe(403)
    expect(((await unknown.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_UNKNOWN',
    )
    const validation = await server.app.request(
      `${ORIGIN}/api/session/identity`,
      post(cookie, { identityId: 'validator', credential: credentials.validator }),
    )
    expect(validation.status).toBe(403)
    expect(((await validation.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_VALIDATION_WORKSPACE_REQUIRED',
    )
  })

  it('refuses owner spoofing from a delegated identity and allows granted preparation only', async () => {
    const { workspace, server, cookie, credentials } = await boot(true)
    seedItem(workspace)
    const entry = {
      id: 'criterion-1',
      tier: 'tier2',
      currentBehaviour: 'old',
      expectedBehaviour: 'new',
      evidence: ['agent-desk:File/ask.py'],
    }
    const agentDraft = await server.app.request(
      `${ORIGIN}/api/items/F-001/criteria`,
      put(cookie, { expectedRevision: 0, entries: [entry] }, 'agent-a', credentials.agent),
    )
    expect(agentDraft.status).toBe(403)
    expect(((await agentDraft.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_DENIED',
    )

    const draft = await server.app.request(
      `${ORIGIN}/api/items/F-001/criteria`,
      put(
        cookie,
        {
          expectedRevision: 0,
          entries: [entry],
          advisorNotes: [{ id: 'note-1', text: 'watch pan' }],
        },
        'delegate-dana',
        credentials.delegate,
      ),
    )
    expect(draft.status).toBe(200)
    const waivedSpoof = await server.app.request(
      `${ORIGIN}/api/items/F-001/criteria/notes/note-1/waive`,
      post(
        cookie,
        { expectedRevision: 1, by: 'owner', reason: 'covered' },
        'delegate-dana',
        credentials.delegate,
      ),
    )
    expect(waivedSpoof.status).toBe(403)
    expect(((await waivedSpoof.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_SPOOF_REFUSED',
    )
    const ownWaive = await server.app.request(
      `${ORIGIN}/api/items/F-001/criteria/notes/note-1/waive`,
      post(
        cookie,
        { expectedRevision: 1, by: 'delegate-dana', reason: 'covered' },
        'delegate-dana',
        credentials.delegate,
      ),
    )
    expect(ownWaive.status).toBe(200)
    const delegatedApprove = await server.app.request(
      `${ORIGIN}/api/items/F-001/criteria/approve`,
      post(
        cookie,
        { expectedRevision: 2, by: 'delegate-dana' },
        'delegate-dana',
        credentials.delegate,
      ),
    )
    expect(delegatedApprove.status).toBe(403)
    expect(((await delegatedApprove.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_OWNER_REQUIRED',
    )
    const ownerApprove = await server.app.request(
      `${ORIGIN}/api/items/F-001/criteria/approve`,
      post(cookie, { expectedRevision: 2, by: 'owner' }),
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
    const { workspace, server, cookie, credentials } = await boot(true)
    const digest = seedReturned(workspace)
    const base = { targetDifference: 'new wording', expectedProofDigest: digest }

    for (const [identity, credential, expectedCode] of [
      ['delegate-dana', credentials.delegate, 'ATLAS_IDENTITY_OWNER_REQUIRED'],
      ['agent-a', credentials.agent, 'ATLAS_IDENTITY_DENIED'],
    ] as const) {
      const refused = await server.app.request(
        `${ORIGIN}/api/board/F-001/approve-exception`,
        post(cookie, { by: identity, ...base }, identity, credential),
      )
      expect(refused.status).toBe(403)
      expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(expectedCode)
    }
    const agentSpoof = await server.app.request(
      `${ORIGIN}/api/board/F-001/approve-leanness`,
      post(cookie, { by: 'owner', expectedProofDigest: digest }, 'agent-a', credentials.agent),
    )
    expect(agentSpoof.status).toBe(403)
    expect(((await agentSpoof.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_SPOOF_REFUSED',
    )

    const approved = await server.app.request(
      `${ORIGIN}/api/board/F-001/approve-exception`,
      post(cookie, { by: 'owner', ...base }, 'owner', credentials.owner),
    )
    expect(approved.status).toBe(200)
    const leanness = await server.app.request(
      `${ORIGIN}/api/board/F-001/approve-leanness`,
      post(cookie, { by: 'owner', expectedProofDigest: digest }),
    )
    expect(leanness.status).toBe(200)
    const confirmed = await server.app.request(
      `${ORIGIN}/api/board/F-001/confirm-done`,
      post(cookie, { by: 'owner', expectedProofDigest: digest }),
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
      workspaceClassification: 'production',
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

  it('enforces owner-only authority on the inapplicability gate route and records its gate record', async () => {
    const { workspace, server, cookie, credentials } = await boot(true)
    savePortItem(workspace.registryDir, {
      schemaVersion: 1,
      id: 'F-001',
      title: 'Item F-001',
      area: 'Ask',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/ask.py'],
      links: [],
      tickets: [],
      proof: {
        behaviourChecks: [
          {
            kind: 'unit' as const,
            name: 'zoom works',
            result: 'passed' as const,
            evidence: 'pr-1',
          },
        ],
        tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) =>
          tier === 'tier0'
            ? {
                tier,
                outcome: 'genuinely-not-applicable' as const,
                sourcePointer: 'agent-desk:File/ask.py',
                inapplicability: {
                  basis: 'no-capability-layer' as const,
                  evidence: ['agent-desk:File/ask.py'],
                },
              }
            : {
                tier,
                outcome: 'matched' as const,
                sourcePointer: `agent-desk:${tier}`,
                targetPointer: `nexuus-bot:${tier}`,
              },
        ),
        exceptions: [],
      },
    })
    const read = await server.app.request(`${ORIGIN}/api/items/F-001`, get(cookie))
    const digest = ((await read.json()) as { proofDigest: string }).proofDigest
    for (const [identity, credential, expectedCode] of [
      ['delegate-dana', credentials.delegate, 'ATLAS_IDENTITY_OWNER_REQUIRED'],
      ['agent-a', credentials.agent, 'ATLAS_IDENTITY_DENIED'],
    ] as const) {
      const refused = await server.app.request(
        `${ORIGIN}/api/board/F-001/approve-inapplicability`,
        post(
          cookie,
          { by: identity, tier: 'tier0', expectedProofDigest: digest },
          identity,
          credential,
        ),
      )
      expect(refused.status).toBe(403)
      expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(expectedCode)
    }
    const approved = await server.app.request(
      `${ORIGIN}/api/board/F-001/approve-inapplicability`,
      post(cookie, { by: 'owner', tier: 'tier0', expectedProofDigest: digest }),
    )
    expect(approved.status).toBe(200)
    const after = await server.app.request(`${ORIGIN}/api/items/F-001`, get(cookie))
    const body = (await after.json()) as {
      proof: { tiers: Array<{ gateRecord?: Record<string, unknown> }> }
    }
    expect(body.proof.tiers[0]?.gateRecord).toMatchObject({
      identityId: 'owner',
      identityKind: 'owner',
      action: 'inapplicability.approve',
      decision: 'inapplicability approved',
      workspaceClassification: 'production',
    })
  })

  it('marks validation simulation validation-only and never qualifies Done before or after reclassification', async () => {
    const { workspace, server, cookie, credentials } = await boot(true)
    seedItem(workspace)
    setWorkspaceClassification(workspace.registryDir, 'validation', credentials.owner, {
      evidence: 'owner validation replay',
      now: new Date('2026-12-12T00:00:00.000Z'),
    })
    const criterion = {
      id: 'criterion-1',
      tier: 'tier2',
      currentBehaviour: 'old',
      expectedBehaviour: 'new',
      evidence: ['agent-desk:File/ask.py'],
    }
    const draft = await server.app.request(
      `${ORIGIN}/api/items/F-001/criteria`,
      put(
        cookie,
        { expectedRevision: 0, entries: [criterion] },
        'validator',
        credentials.validator,
      ),
    )
    expect(draft.status).toBe(200)
    const drafted = (await draft.json()) as { criteria: { revision: number } }
    writeFileSync(
      join(workspace.registryDir, 'queue.json'),
      JSON.stringify({
        schemaVersion: 1,
        entries: [
          {
            itemId: 'F-001',
            queuedAt: ISO,
            state: 'assigned',
            jobSheet: {
              itemId: 'F-001',
              title: 'Item F-001',
              area: 'Ask',
              revision: 1,
              generatedAt: ISO,
              criteriaRevision: drafted.criteria.revision,
              sourcePointers: [],
              behaviourToPreserve: [],
              targetConventions: [],
              doneMeaning: [],
              approvedExceptions: [],
              advisorDispositions: [],
            },
            assignment: {
              agentId: 'validator',
              assignedAt: ISO,
              targetPath: join(workspace.root, 'target'),
              sourcePath: join(workspace.root, 'source'),
            },
          },
        ],
      }),
    )
    const approved = await server.app.request(
      `${ORIGIN}/api/items/F-001/criteria/approve`,
      post(
        cookie,
        { expectedRevision: drafted.criteria.revision, by: 'validator' },
        'validator',
        credentials.validator,
      ),
    )
    expect(approved.status).toBe(200)
    const approvedBody = (await approved.json()) as {
      criteria: { approval: { gateRecord: Record<string, unknown> } }
      gate: { passes: boolean; blockers: string[] }
    }
    expect(approvedBody.criteria.approval.gateRecord).toMatchObject({
      identityId: 'validator',
      identityKind: 'validation',
      validationOnly: true,
      workspaceClassification: 'validation',
      classificationEvidence: 'owner validation replay',
    })
    expect(approvedBody.gate.passes).toBe(true)
    expect(approvedBody.gate.blockers).toEqual([])

    const returned = await server.app.request(
      `${ORIGIN}/api/board/F-001/return`,
      post(
        cookie,
        { by: 'validator', proof: proof(), expectedCriteriaRevision: drafted.criteria.revision },
        'validator',
        credentials.validator,
      ),
    )
    expect(returned.status).toBe(200)
    const validationReturn = findPortItem(workspace.registryDir, 'F-001')?.proof
    expect(validationReturn?.validationOnly).toBe(true)
    expect(validationReturn?.qualification).toBeUndefined()
    expect(existsSync(proofQualificationFilePath(workspace.registryDir))).toBe(false)
    const itemRead = await server.app.request(`${ORIGIN}/api/items/F-001`, get(cookie))
    const digest = ((await itemRead.json()) as { proofDigest: string }).proofDigest
    for (const [route, body] of [
      [
        'approve-exception',
        { by: 'validator', targetDifference: 'new wording', expectedProofDigest: digest },
      ],
      ['approve-leanness', { by: 'validator', expectedProofDigest: digest }],
    ] as const) {
      const response = await server.app.request(
        `${ORIGIN}/api/board/F-001/${route}`,
        post(cookie, body, 'validator', credentials.validator),
      )
      expect(response.status, route).toBe(200)
    }
    const confirmed = await server.app.request(
      `${ORIGIN}/api/board/F-001/confirm-done`,
      post(
        cookie,
        { by: 'validator', expectedProofDigest: digest },
        'validator',
        credentials.validator,
      ),
    )
    expect(confirmed.status).toBe(409)
    const confirmationBlockers = (
      (await confirmed.json()) as {
        error: { why: string }
      }
    ).error.why
    expect(confirmationBlockers).toContain('implementation validation binding is missing')
    expect(confirmationBlockers).toContain('independent acceptance evidence is missing')
    const validationView = await server.app.request(`${ORIGIN}/api/items/F-001`, get(cookie))
    const validationBody = (await validationView.json()) as {
      proof: {
        validationOnly?: boolean
        qualification?: unknown
        exceptions: Array<{ gateRecord: { validationOnly?: boolean } }>
        leanness: { gateRecord: { validationOnly?: boolean } }
        ownerConfirmation?: unknown
      }
      board: { column: string; blockers: string[] }
      gate: { passes: boolean; blockers: string[] }
      lifecycle: { status: string }
    }
    expect(validationBody.proof.qualification).toBeUndefined()
    expect(validationBody.proof.exceptions[0]?.gateRecord.validationOnly).toBe(true)
    expect(validationBody.proof.leanness.gateRecord.validationOnly).toBe(true)
    expect(validationBody.proof.ownerConfirmation).toBeUndefined()
    expect(validationBody.board.column).not.toBe('done')
    expect(validationBody.board.blockers.join(' ')).toContain(
      'independent acceptance evidence is missing',
    )
    expect(validationBody.gate.passes).toBe(true)
    expect(validationBody.lifecycle.status).not.toBe('verified')

    setWorkspaceClassification(workspace.registryDir, 'production', credentials.owner, {
      evidence: 'owner returned to production',
    })
    const productionView = await server.app.request(`${ORIGIN}/api/items/F-001`, get(cookie))
    const productionBody = (await productionView.json()) as {
      item: { proof?: unknown; criteria?: unknown; validationOnly?: boolean }
      board: { column: string; blockers: string[]; proofBlockers: string[] }
      gate: { passes: boolean; blockers: string[] }
      lifecycle: { status: string }
    }
    // Every validation write stayed in the overlay: the base item is still unproven.
    expect(productionBody.item.proof).toBeUndefined()
    expect(productionBody.item.criteria).toBeUndefined()
    expect(productionBody.item.validationOnly).toBeUndefined()
    expect(productionBody.board.column).not.toBe('done')
    expect(productionBody.gate.passes).toBe(false)
    expect(productionBody.lifecycle.status).not.toBe('verified')

    const events = await server.app.request(`${ORIGIN}/api/events?limit=50`, get(cookie))
    const eventsBody = (await events.json()) as {
      events: Array<{ kind: string; validationOnly?: boolean; identityId?: string }>
    }
    for (const event of eventsBody.events.filter((entry) => entry.kind.startsWith('board.'))) {
      expect(event).toMatchObject({ identityId: 'validator', validationOnly: true })
    }
  })

  it('keeps validation queue simulation marked and out of production after reclassification', async () => {
    const { workspace, server, cookie, credentials } = await boot(true)
    for (const [id, node] of [
      ['F-001', 'agent-desk:File/ask.py'],
      ['F-002', 'agent-desk:File/other.py'],
    ] as const) {
      savePortItem(workspace.registryDir, {
        schemaVersion: 1,
        id,
        title: `Item ${id}`,
        area: 'Ask',
        parity: 'none',
        sourceNodeIds: [node],
        links: [],
        tickets: [],
        criteria: approvedCriteria(),
      })
    }
    const enqueueProduction = await server.app.request(
      `${ORIGIN}/api/queue/F-001/enqueue`,
      post(cookie, {}),
    )
    expect(enqueueProduction.status).toBe(200)
    const queueFile = join(workspace.registryDir, 'queue.json')
    const productionBefore = readFileSync(queueFile, 'utf8')
    setWorkspaceClassification(workspace.registryDir, 'validation', credentials.owner)

    const validationEnqueue = await server.app.request(
      `${ORIGIN}/api/queue/F-002/enqueue`,
      post(cookie, {}, 'validator', credentials.validator),
    )
    expect(validationEnqueue.status).toBe(200)
    expect(await validationEnqueue.json()).toMatchObject({ itemId: 'F-002', validationOnly: true })
    const validationQueue = await server.app.request(
      `${ORIGIN}/api/queue`,
      get(cookie, 'validator', credentials.validator),
    )
    const validationBody = (await validationQueue.json()) as {
      entries: Array<{ itemId: string; validationOnly?: boolean; state: string }>
    }
    expect(validationBody.entries.find((entry) => entry.itemId === 'F-002')).toMatchObject({
      state: 'waiting',
      validationOnly: true,
    })
    expect(
      validationBody.entries.find((entry) => entry.itemId === 'F-001')?.validationOnly,
    ).toBeUndefined()

    const assigned = await server.app.request(
      `${ORIGIN}/api/queue/F-002/assign`,
      post(cookie, { agentId: 'agent-c' }, 'validator', credentials.validator),
    )
    expect(assigned.status).toBe(200)
    expect(await assigned.json()).toMatchObject({
      entry: {
        itemId: 'F-002',
        state: 'assigned',
        validationOnly: true,
        assignment: { agentId: 'agent-c', validationOnly: true },
      },
      handOff: { itemId: 'F-002', validationOnly: true },
    })
    const released = await server.app.request(
      `${ORIGIN}/api/queue/F-002/release`,
      post(cookie, { by: 'validator' }, 'validator', credentials.validator),
    )
    expect(released.status).toBe(200)
    expect(await released.json()).toMatchObject({
      entry: { itemId: 'F-002', state: 'waiting', validationOnly: true },
    })
    const removedValidation = await server.app.request(
      `${ORIGIN}/api/queue/F-002`,
      del(cookie, 'validator', credentials.validator),
    )
    expect(removedValidation.status).toBe(200)
    const removedProduction = await server.app.request(
      `${ORIGIN}/api/queue/F-001`,
      del(cookie, 'validator', credentials.validator),
    )
    expect(removedProduction.status).toBe(200)
    const validationEmpty = await server.app.request(
      `${ORIGIN}/api/queue`,
      get(cookie, 'validator', credentials.validator),
    )
    expect(((await validationEmpty.json()) as { entries: unknown[] }).entries).toEqual([])
    expect(readFileSync(queueFile, 'utf8')).toBe(productionBefore)

    setWorkspaceClassification(workspace.registryDir, 'production', credentials.owner)
    const productionView = await server.app.request(`${ORIGIN}/api/queue`, get(cookie))
    const productionBody = (await productionView.json()) as {
      entries: Array<{ itemId: string; state: string; validationOnly?: boolean }>
    }
    expect(productionBody.entries).toEqual([
      expect.objectContaining({ itemId: 'F-001', state: 'waiting' }),
    ])
    expect(productionBody.entries[0]?.validationOnly).toBeUndefined()
    const validationInProduction = await server.app.request(
      `${ORIGIN}/api/queue/F-002/enqueue`,
      post(cookie, {}, 'validator', credentials.validator),
    )
    expect(validationInProduction.status).toBe(403)
    expect(((await validationInProduction.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_VALIDATION_WORKSPACE_REQUIRED',
    )
    expect(readFileSync(queueFile, 'utf8')).toBe(productionBefore)
    const ownerAssign = await server.app.request(
      `${ORIGIN}/api/queue/F-001/assign`,
      post(cookie, { agentId: 'agent-a' }),
    )
    expect(ownerAssign.status).toBe(200)
    expect(await ownerAssign.json()).toMatchObject({
      entry: { itemId: 'F-001', state: 'assigned', assignment: { agentId: 'agent-a' } },
    })
  })

  it('runs validation-classified write routes in isolated simulation without touching production files', async () => {
    const { workspace, server, cookie, credentials } = await boot(true)
    seedItem(workspace)
    setWorkspaceClassification(workspace.registryDir, 'validation', credentials.owner)
    const checklist = await server.app.request(
      `${ORIGIN}/api/checklist`,
      post(cookie, { title: 'Validation checklist item' }, 'validator', credentials.validator),
    )
    expect(checklist.status).toBe(200)
    expect(existsSync(join(workspace.registryDir, 'checklist.validation.json'))).toBe(true)
    expect(existsSync(join(workspace.registryDir, 'checklist.json'))).toBe(false)
    const ownerChecklist = await server.app.request(`${ORIGIN}/api/checklist`, get(cookie))
    expect(((await ownerChecklist.json()) as { entries: unknown[] }).entries).toHaveLength(1)
    const seed = await server.app.request(
      `${ORIGIN}/api/items/seed-tier0`,
      post(cookie, {}, 'validator', credentials.validator),
    )
    expect(seed.status).toBe(409)
    expect(((await seed.json()) as { error: { code: string } }).error.code).toBe('ATLAS_NO_BUILD')
    const select = await server.app.request(
      `${ORIGIN}/api/items/select`,
      post(cookie, { nodeIds: ['agent-desk:File/ask.py'] }, 'validator', credentials.validator),
    )
    expect(select.status).toBe(409)
    expect(((await select.json()) as { error: { code: string } }).error.code).toBe('ATLAS_NO_BUILD')
    const build = await server.app.request(
      `${ORIGIN}/api/jobs/build`,
      post(cookie, {}, 'validator', credentials.validator),
    )
    expect(build.status).toBe(200)
    expect(((await build.json()) as { job: { validationOnly?: boolean } }).job.validationOnly).toBe(
      true,
    )
    setWorkspaceClassification(workspace.registryDir, 'production', credentials.owner)
    const productionChecklist = await server.app.request(`${ORIGIN}/api/checklist`, get(cookie))
    expect(((await productionChecklist.json()) as { entries: unknown[] }).entries).toEqual([])
    const productionJobs = await server.app.request(`${ORIGIN}/api/jobs`, get(cookie))
    expect(((await productionJobs.json()) as { jobs: unknown[] }).jobs).toEqual([])
  })

  it('does not let a validation return overwrite a tiers-only production proof', async () => {
    const { workspace, server, cookie, credentials } = await boot(true)
    const tiersOnly = {
      behaviourChecks: [],
      tiers: (['tier0', 'tier1', 'tier2', 'tier3'] as const).map((tier) => ({
        tier,
        outcome: 'matched' as const,
        sourcePointer: `agent-desk:${tier}`,
        targetPointer: `nexuus-bot:${tier}`,
      })),
      exceptions: [],
    }
    savePortItem(workspace.registryDir, {
      schemaVersion: 1,
      id: 'F-002',
      title: 'Item F-002',
      area: 'Ask',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/other.py'],
      links: [],
      tickets: [],
      criteria: approvedCriteria(),
      proof: tiersOnly,
    })
    enqueueItem({ registryDir: workspace.registryDir, itemId: 'F-002', now: () => new Date(ISO) })
    assignQueuedItem({
      registryDir: workspace.registryDir,
      itemId: 'F-002',
      agentId: 'validator',
      sourcePath: join(workspace.root, 'source'),
      targetPath: join(workspace.root, 'target'),
      now: () => new Date(ISO),
    })
    setWorkspaceClassification(workspace.registryDir, 'validation', credentials.owner)
    const returned = await server.app.request(
      `${ORIGIN}/api/board/F-002/return`,
      post(
        cookie,
        { by: 'validator', proof: proof(), expectedCriteriaRevision: 1 },
        'validator',
        credentials.validator,
      ),
    )
    expect(returned.status).toBe(200)
    expect(findPortItem(workspace.registryDir, 'F-002')?.proof).toEqual(tiersOnly)
    setWorkspaceClassification(workspace.registryDir, 'production', credentials.owner)
    expect(findPortItem(workspace.registryDir, 'F-002')?.proof).toEqual(tiersOnly)
  })

  it('returns validation-only proof from a validation overlay assignment without touching production queue', async () => {
    const { workspace, server, cookie, credentials } = await boot(true)
    for (const [id, node] of [
      ['F-102', 'agent-desk:File/one-oh-two.py'],
      ['F-103', 'agent-desk:File/one-oh-three.py'],
    ] as const) {
      savePortItem(workspace.registryDir, {
        schemaVersion: 1,
        id,
        title: `Item ${id}`,
        area: 'Ask',
        parity: 'none',
        sourceNodeIds: [node],
        links: [],
        tickets: [],
        criteria: approvedCriteria(),
      })
    }
    const queueFile = join(workspace.registryDir, 'queue.json')
    setWorkspaceClassification(workspace.registryDir, 'validation', credentials.owner)
    expect(existsSync(queueFile)).toBe(false)
    const enqueue = await server.app.request(
      `${ORIGIN}/api/queue/F-102/enqueue`,
      post(cookie, {}, 'validator', credentials.validator),
    )
    expect(enqueue.status).toBe(200)
    const assigned = await server.app.request(
      `${ORIGIN}/api/queue/F-102/assign`,
      post(
        cookie,
        { agentId: 'validator', concurrencyLimit: 2 },
        'validator',
        credentials.validator,
      ),
    )
    expect(assigned.status).toBe(200)
    const returned = await server.app.request(
      `${ORIGIN}/api/board/F-102/return`,
      post(
        cookie,
        { by: 'validator', proof: proof(), expectedCriteriaRevision: 1 },
        'validator',
        credentials.validator,
      ),
    )
    expect(returned.status).toBe(200)
    expect(findPortItem(workspace.registryDir, 'F-102')?.proof?.validationOnly).toBe(true)
    expect(existsSync(queueFile)).toBe(false)

    const enqueueTwo = await server.app.request(
      `${ORIGIN}/api/queue/F-103/enqueue`,
      post(cookie, {}, 'validator', credentials.validator),
    )
    expect(enqueueTwo.status).toBe(200)
    const assignedTwo = await server.app.request(
      `${ORIGIN}/api/queue/F-103/assign`,
      post(
        cookie,
        { agentId: 'validator', concurrencyLimit: 2 },
        'validator',
        credentials.validator,
      ),
    )
    expect(assignedTwo.status).toBe(200)
    const productionAttempt = await server.app.request(
      `${ORIGIN}/api/board/F-103/return`,
      post(
        cookie,
        { by: 'agent-a', proof: proof(), expectedCriteriaRevision: 1 },
        'agent-a',
        credentials.agent,
      ),
    )
    expect(productionAttempt.status).toBe(409)
    expect(((await productionAttempt.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_BOARD_GATE_BLOCKED',
    )
    expect(findPortItem(workspace.registryDir, 'F-103')?.proof).toBeUndefined()
    expect(existsSync(queueFile)).toBe(false)

    setWorkspaceClassification(workspace.registryDir, 'production', credentials.owner)
    const productionView = await server.app.request(`${ORIGIN}/api/queue`, get(cookie))
    expect(((await productionView.json()) as { entries: unknown[] }).entries).toEqual([])
    const afterReclassify = await server.app.request(
      `${ORIGIN}/api/board/F-103/return`,
      post(
        cookie,
        { by: 'agent-a', proof: proof(), expectedCriteriaRevision: 1 },
        'agent-a',
        credentials.agent,
      ),
    )
    expect(afterReclassify.status).toBe(409)
    expect(((await afterReclassify.json()) as { error: { code: string } }).error.code).toBe(
      'ATLAS_QUEUE_NOT_ASSIGNED',
    )
    expect(findPortItem(workspace.registryDir, 'F-102')?.proof).toBeUndefined()
    expect(existsSync(join(workspace.registryDir, 'items.validation', 'F-102.json'))).toBe(true)
    expect(existsSync(queueFile)).toBe(false)
  })

  it('annotates historical proxy events and approvals without rewriting the event log', async () => {
    const { workspace, server, cookie } = await boot(true)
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
