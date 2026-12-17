import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createSeam, type Seam } from '../cli/seam.test-utils.ts'
import { addIdentity, grantDelegation, setWorkspaceClassification } from '../core/identity/store.ts'
import { loadPortItems } from '../core/registry/items.ts'
import { initWorkspace, loadWorkspace, type Workspace } from '../core/workspace/config.ts'
import { buildGraph } from '../extract/build.ts'
import { statusReport } from '../extract/status.ts'
import type { DiscoveryRecord } from '../shared/discovery.ts'
import type { ScopePlanPreview, ScopePlanRevision, ScopePlanStore } from '../shared/scope-plan.ts'
import { createServerApp, type ServerApp } from './app.ts'

const ORIGIN = 'http://127.0.0.1:4327'
const seams: Seam[] = []
const servers: ServerApp[] = []

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  for (const seam of seams.splice(0)) seam.cleanup()
})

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

interface Booted {
  seam: Seam
  workspace: Workspace
  server: ServerApp
  cookie: string
  ownerCredential?: string
}

async function boot(
  options: { validation?: boolean; withDiscovery?: boolean } = {},
): Promise<Booted> {
  const seam = createSeam({ sourceFiles: ADJUST_SOURCE })
  seams.push(seam)
  const initialized = await initWorkspace({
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
    port: 4327,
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
  const booted: Booted = {
    seam,
    workspace,
    server,
    cookie,
    ...(initialized.ownerCredential === undefined
      ? {}
      : { ownerCredential: initialized.ownerCredential }),
  }
  if (options.withDiscovery !== false) {
    const run = await call(booted, '/api/discovery/run', 'POST', {})
    expect(run.status, JSON.stringify(run.json)).toBe(200)
  }
  if (options.validation === true) {
    if (initialized.ownerCredential === undefined) throw new Error('no owner credential')
    const validator = addIdentity({
      registryDir: workspace.registryDir,
      credential: initialized.ownerCredential,
      id: 'validator',
      kind: 'validation',
    })
    setWorkspaceClassification(workspace.registryDir, 'validation', initialized.ownerCredential)
    const switched = await server.app.request(`${ORIGIN}/api/session/identity`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ identityId: 'validator', credential: validator.credential }),
    })
    expect(switched.status).toBe(200)
  }
  return booted
}

async function call(
  booted: Booted,
  path: string,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: never }> {
  const response = await booted.server.app.request(`${ORIGIN}${path}`, {
    method,
    headers: {
      origin: ORIGIN,
      cookie: booted.cookie,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, json: (await response.json()) as never }
}

function capabilityId(booted: Booted, anchor = 'expenses'): string {
  const raw = JSON.parse(
    readFileSync(join(booted.workspace.registryDir, 'discovery.json'), 'utf8'),
  ) as { records: DiscoveryRecord[] }
  const record = raw.records[raw.records.length - 1] as DiscoveryRecord
  const capability = record.capabilities.find((entry) => entry.structuralKeys.includes(anchor))
  if (capability === undefined) throw new Error(`${anchor} capability missing`)
  return capability.id
}

describe('scope plan routes (ticket #213)', { timeout: 60_000 }, () => {
  it('previews, amends, approves and creates over HTTP with revision history', async () => {
    const booted = await boot()
    const planId = 'plan:agent-desk:expenses'
    const preview = await call(booted, '/api/scope-plans/preview', 'POST', {
      capabilityId: capabilityId(booted),
    })
    expect(preview.status, JSON.stringify(preview.json)).toBe(200)
    const previewBody = preview.json as unknown as {
      preview: ScopePlanPreview
      blockers: string[]
    }
    expect(previewBody.preview.planId).toBe(planId)
    expect(previewBody.preview.includedUnitIds).toContain(
      'unit:agent-desk:file:src/expenses/reports.ts',
    )
    expect(existsSync(join(booted.workspace.registryDir, 'scope-plans.json'))).toBe(false)

    const bad = await call(booted, '/api/scope-plans/preview', 'POST', { unexpected: true })
    expect(bad.status).toBe(400)
    const invalidAmendment = await call(booted, '/api/scope-plans/amend', 'POST', {
      capabilityId: capabilityId(booted),
      estimatePoints: 5,
    })
    expect(invalidAmendment.status).toBe(400)
    expect((invalidAmendment.json as unknown as { error: { code: string } }).error.code).toBe(
      'ATLAS_SCOPE_PLAN_REQUEST_INVALID',
    )

    const amend = await call(booted, '/api/scope-plans/amend', 'POST', {
      capabilityId: capabilityId(booted),
    })
    expect(amend.status, JSON.stringify(amend.json)).toBe(200)
    const revision = (amend.json as unknown as { revision: ScopePlanRevision }).revision
    expect(revision.revision).toBe(1)
    expect(revision.provenance.author.identityId).toBe('owner')

    const detailBefore = await call(booted, `/api/scope-plans/${encodeURIComponent(planId)}`)
    expect(detailBefore.status).toBe(200)
    expect(detailBefore.json).toMatchObject({
      plan: {
        planId,
        status: { approvalState: 'none', created: false },
      },
    })
    expect(
      (detailBefore.json as unknown as { plan: { status: { blockers: string[] } } }).plan.status
        .blockers,
    ).toContain('Approval is required before scope creation: no owner approval covers revision 1.')

    const approve = await call(
      booted,
      `/api/scope-plans/${encodeURIComponent(planId)}/approve`,
      'POST',
      { revision: 1 },
    )
    expect(approve.status, JSON.stringify(approve.json)).toBe(200)
    expect(approve.json).toMatchObject({
      approval: { identityId: 'owner', identityKind: 'owner', revision: 1 },
      plan: { status: { approvalState: 'valid', approvedRevision: 1 } },
    })

    const create = await call(
      booted,
      `/api/scope-plans/${encodeURIComponent(planId)}/create`,
      'POST',
      { revision: 1 },
    )
    expect(create.status, JSON.stringify(create.json)).toBe(200)
    const creation = (
      create.json as unknown as {
        creation: { createdItemIds: string[]; itemIdsByUnit: Record<string, string> }
      }
    ).creation
    expect(creation.createdItemIds).toHaveLength(4)
    expect(loadPortItems(booted.workspace.registryDir)).toHaveLength(4)
    expect(create.json).toMatchObject({
      plan: {
        status: {
          approvalState: 'valid',
          created: true,
          createdItemIds: creation.createdItemIds,
        },
      },
    })

    const again = await call(
      booted,
      `/api/scope-plans/${encodeURIComponent(planId)}/create`,
      'POST',
      { revision: 1 },
    )
    expect(again.status).toBe(409)
    expect((again.json as unknown as { error: { code: string } }).error.code).toBe(
      'ATLAS_SCOPE_PLAN_ALREADY_CREATED',
    )

    const list = await call(booted, '/api/scope-plans')
    expect(list.status).toBe(200)
    expect((list.json as unknown as { plans: Array<{ planId: string }> }).plans[0]?.planId).toBe(
      planId,
    )
  })

  it('enforces owner-only approval, delegated draft authority, validation isolation and material invalidation', async () => {
    const booted = await boot()
    const registry = booted.workspace.registryDir
    const credential = booted.ownerCredential
    if (credential === undefined) throw new Error('no owner credential')
    const delegate = addIdentity({
      registryDir: registry,
      credential,
      id: 'delegate-dana',
      kind: 'delegated-operator',
    })
    const ungranted = addIdentity({
      registryDir: registry,
      credential,
      id: 'delegate-free',
      kind: 'delegated-operator',
    })
    const agent = addIdentity({ registryDir: registry, credential, id: 'agent-a', kind: 'agent' })
    grantDelegation({
      registryDir: registry,
      credential,
      to: 'delegate-dana',
      scopes: ['scope.prepare'],
      evidenceRevision: 'scope:1',
      validFrom: '2020-01-01T00:00:00.000Z',
    })
    const cap = capabilityId(booted)
    const planId = 'plan:agent-desk:expenses'

    const refusedDraft = await call(
      booted,
      '/api/scope-plans/amend',
      'POST',
      { capabilityId: cap },
      {
        'x-atlas-identity': ungranted.id,
        'x-atlas-identity-credential': ungranted.credential,
      },
    )
    expect(refusedDraft.status).toBe(403)
    expect((refusedDraft.json as unknown as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_DELEGATION_REQUIRED',
    )

    const delegated = await call(
      booted,
      '/api/scope-plans/amend',
      'POST',
      { capabilityId: cap },
      {
        'x-atlas-identity': delegate.id,
        'x-atlas-identity-credential': delegate.credential,
      },
    )
    expect(delegated.status, JSON.stringify(delegated.json)).toBe(200)
    expect(delegated.json).toMatchObject({
      revision: { provenance: { author: { identityKind: 'delegated-operator' } } },
    })

    const delegateApprove = await call(
      booted,
      `/api/scope-plans/${encodeURIComponent(planId)}/approve`,
      'POST',
      { revision: 1 },
      {
        'x-atlas-identity': delegate.id,
        'x-atlas-identity-credential': delegate.credential,
      },
    )
    expect(delegateApprove.status).toBe(403)
    expect((delegateApprove.json as unknown as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_OWNER_REQUIRED',
    )
    const agentApprove = await call(
      booted,
      `/api/scope-plans/${encodeURIComponent(planId)}/approve`,
      'POST',
      { revision: 1 },
      { 'x-atlas-identity': agent.id, 'x-atlas-identity-credential': agent.credential },
    )
    expect(agentApprove.status).toBe(403)
    expect((agentApprove.json as unknown as { error: { code: string } }).error.code).toBe(
      'ATLAS_IDENTITY_DENIED',
    )

    const approve = await call(
      booted,
      `/api/scope-plans/${encodeURIComponent(planId)}/approve`,
      'POST',
      { revision: 1 },
    )
    expect(approve.status, JSON.stringify(approve.json)).toBe(200)

    const material = await call(booted, '/api/scope-plans/amend', 'POST', {
      planId,
      exclusions: [
        { unitId: 'unit:agent-desk:file:src/expenses/reports.ts', reason: 'deferred by owner' },
      ],
    })
    expect(material.status, JSON.stringify(material.json)).toBe(200)
    expect(material.json).toMatchObject({
      revision: { revision: 2, amendment: { classification: 'material' } },
      plan: {
        status: {
          approvalState: 'stale',
          blockers: [
            'Material change after approval invalidated the previous approval for revision 2; owner renewal is required.',
          ],
        },
      },
    })
    const staleCreate = await call(
      booted,
      `/api/scope-plans/${encodeURIComponent(planId)}/create`,
      'POST',
      { revision: 2 },
    )
    expect(staleCreate.status).toBe(409)
    expect((staleCreate.json as unknown as { error: { code: string } }).error.code).toBe(
      'ATLAS_SCOPE_PLAN_APPROVAL_STALE',
    )
    expect(loadPortItems(registry)).toHaveLength(0)

    const unknownPlan = await call(booted, '/api/scope-plans/plan%3Aagent-desk%3Anope')
    expect(unknownPlan.status).toBe(404)
    expect((unknownPlan.json as unknown as { error: { code: string } }).error.code).toBe(
      'ATLAS_SCOPE_PLAN_UNKNOWN',
    )

    // Validation-classified workspace writes go to the validation-only overlay
    // and leave the production tracked scope plan store absent.
    const validation = await boot({ validation: true })
    const validationAmend = await call(validation, '/api/scope-plans/amend', 'POST', {
      capabilityId: capabilityId(validation),
    })
    expect(validationAmend.status, JSON.stringify(validationAmend.json)).toBe(200)
    const validationRevision = (validationAmend.json as unknown as { revision: ScopePlanRevision })
      .revision
    expect(validationRevision.provenance.author).toMatchObject({
      identityId: 'validator',
      identityKind: 'validation',
      validationOnly: true,
      workspaceClassification: 'validation',
    })
    expect(existsSync(join(validation.workspace.registryDir, 'scope-plans.validation.json'))).toBe(
      true,
    )
    expect(existsSync(join(validation.workspace.registryDir, 'scope-plans.json'))).toBe(false)
    const validationApprove = await call(
      validation,
      `/api/scope-plans/${encodeURIComponent(validationRevision.planId)}/approve`,
      'POST',
      { revision: 1 },
    )
    expect(validationApprove.status, JSON.stringify(validationApprove.json)).toBe(200)
    expect(
      (validationApprove.json as unknown as { approval: { validationOnly?: boolean } }).approval
        .validationOnly,
    ).toBe(true)
    const validationCreate = await call(
      validation,
      `/api/scope-plans/${encodeURIComponent(validationRevision.planId)}/create`,
      'POST',
      { revision: 1 },
    )
    expect(validationCreate.status, JSON.stringify(validationCreate.json)).toBe(200)
    const createdIds = (
      validationCreate.json as unknown as { creation: { createdItemIds: string[] } }
    ).creation.createdItemIds
    expect(createdIds.length).toBeGreaterThan(0)
    for (const id of createdIds) {
      const item = loadPortItems(validation.workspace.registryDir).find((entry) => entry.id === id)
      expect(item?.validationOnly).toBe(true)
    }
    expect(existsSync(join(validation.workspace.registryDir, 'scope-plans.json'))).toBe(false)
  })

  it('quarantines a tampered plan without poisoning other plans over HTTP', async () => {
    const booted = await boot()
    const cap = capabilityId(booted)
    const amendA = await call(booted, '/api/scope-plans/amend', 'POST', { capabilityId: cap })
    expect(amendA.status, JSON.stringify(amendA.json)).toBe(200)
    const revA = (amendA.json as unknown as { revision: ScopePlanRevision }).revision
    const approveA = await call(
      booted,
      `/api/scope-plans/${encodeURIComponent(revA.planId)}/approve`,
      'POST',
      { revision: 1 },
    )
    expect(approveA.status, JSON.stringify(approveA.json)).toBe(200)

    const reportsUnit = 'unit:agent-desk:file:src/expenses/reports.ts'
    const amendB = await call(booted, '/api/scope-plans/amend', 'POST', {
      unitIds: [reportsUnit],
    })
    expect(amendB.status, JSON.stringify(amendB.json)).toBe(200)
    const revB = (amendB.json as unknown as { revision: ScopePlanRevision }).revision
    expect(revB.planId).not.toBe(revA.planId)
    const approveB = await call(
      booted,
      `/api/scope-plans/${encodeURIComponent(revB.planId)}/approve`,
      'POST',
      { revision: 1 },
    )
    expect(approveB.status, JSON.stringify(approveB.json)).toBe(200)

    const storePath = join(booted.workspace.registryDir, 'scope-plans.json')
    const raw = JSON.parse(readFileSync(storePath, 'utf8')) as ScopePlanStore
    const tamperedA = raw.revisions.find((revision) => revision.planId === revA.planId)
    if (tamperedA === undefined) throw new Error('plan A missing')
    tamperedA.executionOrder.reverse()
    writeFileSync(
      storePath,
      `${JSON.stringify(raw, null, 2)}
`,
    )

    const list = await call(booted, '/api/scope-plans')
    expect(list.status, JSON.stringify(list.json)).toBe(200)
    const plans = (
      list.json as unknown as {
        plans: Array<{ planId: string; tampered: boolean; error?: { code: string } }>
      }
    ).plans
    const listedA = plans.find((entry) => entry.planId === revA.planId)
    const listedB = plans.find((entry) => entry.planId === revB.planId)
    expect(listedA).toMatchObject({
      tampered: true,
      error: { code: 'ATLAS_SCOPE_PLAN_TAMPERED' },
    })
    expect(listedB).toMatchObject({ tampered: false })

    const showB = await call(booted, `/api/scope-plans/${encodeURIComponent(revB.planId)}`)
    expect(showB.status, JSON.stringify(showB.json)).toBe(200)
    const createB = await call(
      booted,
      `/api/scope-plans/${encodeURIComponent(revB.planId)}/create`,
      'POST',
      { revision: 1 },
    )
    expect(createB.status, JSON.stringify(createB.json)).toBe(200)
    const previewExplicit = await call(booted, '/api/scope-plans/preview', 'POST', {
      unitIds: ['unit:agent-desk:file:src/expenses/service.ts'],
    })
    expect(previewExplicit.status, JSON.stringify(previewExplicit.json)).toBe(200)
    const showA = await call(booted, `/api/scope-plans/${encodeURIComponent(revA.planId)}`)
    expect(showA.status).toBe(409)
    expect((showA.json as unknown as { error: { code: string } }).error.code).toBe(
      'ATLAS_SCOPE_PLAN_TAMPERED',
    )
  })
})
