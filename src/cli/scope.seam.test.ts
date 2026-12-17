import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { addIdentity, grantDelegation, setWorkspaceClassification } from '../core/identity/store.ts'
import { orderQueuedItems } from '../core/queue/ordering.ts'
import { loadPortItems, savePortItem } from '../core/registry/items.ts'
import { loadScopePlanStore } from '../core/scope-plan/store.ts'
import type { DiscoveryRecord } from '../shared/discovery.ts'
import type {
  ScopePlanCreation,
  ScopePlanPreview,
  ScopePlanRevision,
  ScopePlanStore,
} from '../shared/scope-plan.ts'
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

function seam(options: SeamOptions = {}): Seam {
  const created = createSeam(options)
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

const WEB_SOURCE: Record<string, string> = {
  'src/expenses/routes.ts':
    "import { saveExpense } from './service'\nimport { addMoney } from '../shared/money'\nrouter.get('/expenses', listExpenses)\nexport function listExpenses() { return addMoney(1, 2) }\nexport function save() { return saveExpense() }\n",
  'src/expenses/service.ts':
    "import { addMoney } from '../shared/money'\nexport function saveExpense() { return addMoney(1, 2) }\n",
  'src/expenses/service.test.ts':
    "import { saveExpense } from './service'\nexport const testValue = saveExpense\n",
  'src/receipts/routes.ts':
    "import { saveReceipt } from './service'\nrouter.get('/receipts', listReceipts)\nexport function listReceipts() { return saveReceipt() }\n",
  'src/receipts/service.ts': `import { addMoney } from '../shared/money'
import { missing } from './missing'
export function saveReceipt() { return addMoney(missing, 1) }
`,
  'src/shared/money.ts': 'export function addMoney(a: number, b: number) { return a + b }\n',
}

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

const CYCLE_SOURCE: Record<string, string> = {
  'src/expenses/routes.ts':
    "import { helper } from './helper'\nrouter.get('/expenses', listExpenses)\nexport function listExpenses() { return helper() }\n",
  'src/expenses/helper.ts':
    "import { listExpenses } from './routes'\nexport function helper() { return listExpenses() }\n",
}

const TARGET_FILES: Record<string, string> = {
  'src/shared/money.ts': 'export function addMoney(a: number, b: number) { return a + b }\n',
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
  const ownerCredential = parseJson<{ ownerCredential?: string }>(init).ownerCredential
  if (ownerCredential === undefined) throw new Error('init did not print an owner credential')
  s.env.ATLAS_IDENTITY_CREDENTIAL = ownerCredential
  const build = await runInProcess(s, ['build', '--json'])
  expect(build.code, build.stderr).toBe(0)
}

function registryDir(s: Seam): string {
  return join(s.workspace, 'registry')
}

function parsePreview(result: CommandResult): ScopePlanPreview {
  return parseJson<{ preview: ScopePlanPreview }>(result).preview
}

function amendRevision(result: CommandResult): ScopePlanRevision {
  return parseJson<{ revision: ScopePlanRevision }>(result).revision
}

function capabilityIdFor(s: Seam, anchor: string): string {
  const path = join(registryDir(s), 'discovery.json')
  const store = JSON.parse(readFileSync(path, 'utf8')) as { records: DiscoveryRecord[] }
  const record = store.records[store.records.length - 1] as DiscoveryRecord
  const capability = record.capabilities.find((entry) => entry.structuralKeys.includes(anchor))
  if (capability === undefined) throw new Error(`${anchor} capability missing`)
  return capability.id
}

async function discover(s: Seam): Promise<void> {
  const result = await runInProcess(s, ['discover', '--no-ai', '--json'])
  expect(result.code, result.stderr).toBe(0)
}

function ownerCredential(s: Seam): string {
  const credential = s.env.ATLAS_IDENTITY_CREDENTIAL
  if (credential === undefined) throw new Error('no owner credential')
  return credential
}

describe('scope planning seam (ticket #213)', { timeout: 120_000 }, () => {
  it('previews a capability scope without manual file selection, approves and creates items in dependency order', async () => {
    const s = seam({ sourceFiles: WEB_SOURCE, targetFiles: TARGET_FILES })
    await initAndBuild(s)
    await discover(s)
    const capabilityId = capabilityIdFor(s, 'expenses')

    const previewRun = await runInProcess(s, [
      'scope',
      'preview',
      '--capability',
      capabilityId,
      '--json',
    ])
    expect(previewRun.code, previewRun.stderr).toBe(0)
    const preview = parsePreview(previewRun)
    expect(preview.planId).toBe('plan:agent-desk:expenses')
    expect(preview.preview).toBe(true)
    expect(preview.includedUnitIds).toContain('unit:agent-desk:file:src/expenses/routes.ts')
    expect(preview.includedUnitIds).toContain('unit:agent-desk:file:src/expenses/service.ts')
    expect(preview.dependencyUnitIds).toContain('unit:agent-desk:file:src/shared/money.ts')
    expect(preview.transitiveDependencies).toContain('unit:agent-desk:file:src/shared/money.ts')
    expect(preview.sharedDependencyUnitIds).toContain('unit:agent-desk:file:src/shared/money.ts')
    expect(preview.exclusions.some((entry) => entry.ref === 'src/expenses/service.test.ts')).toBe(
      true,
    )
    expect(preview.exclusions.some((entry) => entry.ref === 'src/receipts/routes.ts')).toBe(true)
    const order = preview.executionOrder
    expect(order.indexOf('unit:agent-desk:file:src/expenses/routes.ts')).toBeGreaterThan(
      order.indexOf('unit:agent-desk:file:src/expenses/service.ts'),
    )
    expect(order.indexOf('unit:agent-desk:file:src/expenses/service.ts')).toBeGreaterThan(
      order.indexOf('unit:agent-desk:file:src/shared/money.ts'),
    )
    expect(
      preview.existingTargetFunctionality.some(
        (entry) => entry.kind === 'target-file' && entry.ref === 'src/shared/money.ts',
      ),
    ).toBe(true)
    expect(preview.conflicts).toEqual([])
    expect(preview.effort).toMatchObject({
      basis: 'measured-structural-counts',
      points: null,
      pointsNote: null,
    })
    expect(preview.effort.units).toBe(3)
    expect(preview.effort.files).toBe(3)
    expect(preview.effort.dependencyEdges).toBeGreaterThanOrEqual(2)
    expect(preview.effort.executionWaves).toBe(3)
    // Preview writes nothing.
    expect(existsSync(join(registryDir(s), 'scope-plans.json'))).toBe(false)

    const amend = await runInProcess(s, ['scope', 'amend', '--capability', capabilityId, '--json'])
    expect(amend.code, amend.stderr).toBe(0)
    const revision = amendRevision(amend)
    expect(revision.revision).toBe(1)
    expect(revision.amendment.classification).toBe('initial')
    expect(revision.provenance.author.identityKind).toBe('owner')
    expect(revision.provenance.sourceRepo).toBe('agent-desk')
    expect(revision.derivedFrom.discoveryRunId).toBeTruthy()
    expect(revision.derivedFrom.sourceEvidence.length).toBeGreaterThan(0)

    const unapproved = await runInProcess(s, [
      'scope',
      'create',
      '--plan',
      preview.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(unapproved.code).toBe(1)
    expect(unapproved.stderr).toContain('ATLAS_SCOPE_PLAN_APPROVAL_REQUIRED')
    expect(loadPortItems(registryDir(s))).toHaveLength(0)

    const approve = await runInProcess(s, [
      'scope',
      'approve',
      '--plan',
      preview.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(approve.code, approve.stderr).toBe(0)
    const approval = parseJson<{
      approval: { identityId: string; identityKind: string; revision: number }
    }>(approve).approval
    expect(approval).toMatchObject({
      identityId: 'owner',
      identityKind: 'owner',
      revision: 1,
    })

    const create = await runInProcess(s, [
      'scope',
      'create',
      '--plan',
      preview.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(create.code, create.stderr).toBe(0)
    const creation = parseJson<{ creation: ScopePlanCreation }>(create).creation
    expect(creation.createdItemIds).toHaveLength(3)
    const items = loadPortItems(registryDir(s))
    expect(items).toHaveLength(3)
    const byUnit = new Map(items.map((item) => [item.unitKey, item]))
    const money = byUnit.get('file:agent-desk:src/shared/money.ts')
    const service = byUnit.get('file:agent-desk:src/expenses/service.ts')
    const routes = byUnit.get('file:agent-desk:src/expenses/routes.ts')
    expect(money).toBeDefined()
    expect(service).toBeDefined()
    expect(routes).toBeDefined()
    expect(service?.dependsOn).toEqual([money?.id])
    expect(routes?.dependsOn).toEqual([money?.id, service?.id].sort())
    expect(routes?.scopePlan).toMatchObject({
      planId: preview.planId,
      revision: 1,
      unitId: 'unit:agent-desk:file:src/expenses/routes.ts',
    })
    // The queue consumes the created dependsOn edges in dependency order.
    const expectedOrder = creation.executionOrder.map(
      (unitId) => creation.itemIdsByUnit[unitId] as string,
    )
    expect(orderQueuedItems(items)).toEqual(expectedOrder.map((id) => id))
    const store = loadScopePlanStore(registryDir(s))
    expect(store.revisions).toHaveLength(1)
    expect(store.approvals).toHaveLength(1)
    expect(store.creations).toHaveLength(1)
    expect(
      store.creations[0]?.exclusions.some((entry) => entry.ref === 'src/receipts/routes.ts'),
    ).toBe(true)
    const again = await runInProcess(s, [
      'scope',
      'create',
      '--plan',
      preview.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(again.code).toBe(1)
    expect(again.stderr).toContain('ATLAS_SCOPE_PLAN_ALREADY_CREATED')
    expect(loadPortItems(registryDir(s))).toHaveLength(3)

    const show = await runInProcess(s, ['scope', 'show', '--plan', preview.planId, '--json'])
    expect(show.code, show.stderr).toBe(0)
    const shown = parseJson<{
      plan: { revisions: ScopePlanRevision[]; status: { created: boolean } }
      drift: { blocker: string | null }
    }>(show)
    expect(shown.plan.revisions).toHaveLength(1)
    expect(shown.plan.status.created).toBe(true)
    expect(shown.drift.blocker).toBeNull()
  })

  it('derives an explicit requested scope and adjusts inclusions and order', async () => {
    const s = seam({ sourceFiles: ADJUST_SOURCE })
    await initAndBuild(s)
    await discover(s)
    const serviceUnit = 'unit:agent-desk:file:src/expenses/service.ts'
    const reportsUnit = 'unit:agent-desk:file:src/expenses/reports.ts'
    const moneyUnit = 'unit:agent-desk:file:src/shared/money.ts'

    const previewRun = await runInProcess(s, ['scope', 'preview', '--unit', serviceUnit, '--json'])
    expect(previewRun.code, previewRun.stderr).toBe(0)
    const preview = parsePreview(previewRun)
    expect(preview.planId).toMatch(/^plan:agent-desk:scope-/)
    expect(preview.includedUnitIds).toEqual([serviceUnit])
    expect(preview.dependencyUnitIds).toEqual([moneyUnit])
    expect(preview.executionOrder).toEqual([moneyUnit, serviceUnit])

    const include = await runInProcess(s, [
      'scope',
      'amend',
      '--unit',
      serviceUnit,
      '--include-unit',
      reportsUnit,
      '--estimate-points',
      '8',
      '--estimate-note',
      'owner rough estimate from the dependency counts',
      '--order',
      `${moneyUnit},${serviceUnit},${reportsUnit}`,
      '--json',
    ])
    expect(include.code, include.stderr).toBe(0)
    const revision = amendRevision(include)
    expect(revision.includedUnitIds).toEqual([reportsUnit, serviceUnit].sort())
    expect(revision.executionOrder).toEqual([moneyUnit, serviceUnit, reportsUnit])
    expect(revision.effort.points).toBe(8)
    expect(revision.effort.pointsNote).toBe('owner rough estimate from the dependency counts')
    expect(revision.effort.units).toBe(3)

    const badOrder = await runInProcess(s, [
      'scope',
      'preview',
      '--unit',
      serviceUnit,
      '--order',
      `${moneyUnit},${reportsUnit}`,
      '--json',
    ])
    expect(badOrder.code).toBe(1)
    expect(badOrder.stderr).toContain('ATLAS_SCOPE_PLAN_ORDER_INVALID')

    const unknown = await runInProcess(s, [
      'scope',
      'preview',
      '--unit',
      'unit:agent-desk:file:src/nope.ts',
      '--json',
    ])
    expect(unknown.code).toBe(1)
    expect(unknown.stderr).toContain('ATLAS_SCOPE_PLAN_UNKNOWN_UNIT')

    const empty = await runInProcess(s, ['scope', 'preview', '--json'])
    expect(empty.code).toBe(1)
    expect(empty.stderr).toContain('ATLAS_SCOPE_PLAN_EMPTY')

    const missingCapability = await runInProcess(s, [
      'scope',
      'preview',
      '--capability',
      'cap:agent-desk:nope',
      '--json',
    ])
    expect(missingCapability.code).toBe(1)
    expect(missingCapability.stderr).toContain('ATLAS_SCOPE_PLAN_UNKNOWN')
  })

  it('records owner approval, classifies non-material changes, requires exact revision approval and invalidates on material change', async () => {
    const s = seam({ sourceFiles: ADJUST_SOURCE })
    await initAndBuild(s)
    await discover(s)
    const capabilityId = capabilityIdFor(s, 'expenses')
    const reportsUnit = 'unit:agent-desk:file:src/expenses/reports.ts'

    const amend1 = await runInProcess(s, [
      'scope',
      'amend',
      '--capability',
      capabilityId,
      '--estimate-points',
      '5',
      '--estimate-note',
      'first owner estimate',
      '--json',
    ])
    expect(amend1.code, amend1.stderr).toBe(0)
    const rev1 = amendRevision(amend1)
    expect(rev1.effort.points).toBe(5)
    const planId = rev1.planId

    const approve1 = await runInProcess(s, [
      'scope',
      'approve',
      '--plan',
      planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(approve1.code, approve1.stderr).toBe(0)

    // Non-material metadata and estimate changes are explicitly classified but
    // approval is bound to the exact revision and digest, so revision 2 needs
    // its own owner approval before creation.
    const amend2 = await runInProcess(s, [
      'scope',
      'amend',
      '--plan',
      planId,
      '--title',
      'Expenses scope, owner reviewed',
      '--estimate-points',
      '6',
      '--estimate-note',
      'revised owner estimate',
      '--non-material',
      '--json',
    ])
    expect(amend2.code, amend2.stderr).toBe(0)
    const rev2 = amendRevision(amend2)
    expect(rev2.revision).toBe(2)
    expect(rev2.amendment.classification).toBe('non-material')
    expect(rev2.amendment.requestedClassification).toBe('non-material')
    expect(rev2.materialFingerprint).toBe(rev1.materialFingerprint)
    expect(rev2.metadata.title).toBe('Expenses scope, owner reviewed')
    expect(rev2.effort.points).toBe(6)

    const unapprovedNonMaterial = await runInProcess(s, [
      'scope',
      'create',
      '--plan',
      planId,
      '--revision',
      '2',
      '--json',
    ])
    expect(unapprovedNonMaterial.code).toBe(1)
    expect(unapprovedNonMaterial.stderr).toContain('ATLAS_SCOPE_PLAN_APPROVAL_REQUIRED')
    expect(loadPortItems(registryDir(s))).toHaveLength(0)

    const approve2 = await runInProcess(s, [
      'scope',
      'approve',
      '--plan',
      planId,
      '--revision',
      '2',
      '--json',
    ])
    expect(approve2.code, approve2.stderr).toBe(0)
    const createNonMaterial = await runInProcess(s, [
      'scope',
      'create',
      '--plan',
      planId,
      '--revision',
      '2',
      '--json',
    ])
    expect(createNonMaterial.code, createNonMaterial.stderr).toBe(0)
    const creation = parseJson<{ creation: ScopePlanCreation }>(createNonMaterial).creation
    expect(creation.approvedRevision).toBe(2)
    expect(creation.revision).toBe(2)
    expect(creation.createdItemIds).toHaveLength(4)

    // Material change invalidates approval and requires renewal; refusals write nothing.
    const s2 = seam({ sourceFiles: ADJUST_SOURCE })
    await initAndBuild(s2)
    await discover(s2)
    const cap2 = capabilityIdFor(s2, 'expenses')
    const base = await runInProcess(s2, ['scope', 'amend', '--capability', cap2, '--json'])
    expect(base.code, base.stderr).toBe(0)
    const baseRev = amendRevision(base)
    const approved = await runInProcess(s2, [
      'scope',
      'approve',
      '--plan',
      baseRev.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(approved.code, approved.stderr).toBe(0)

    const invalidClass = await runInProcess(s2, [
      'scope',
      'amend',
      '--plan',
      baseRev.planId,
      '--exclude-unit',
      reportsUnit,
      '--exclude-reason',
      'deferred by owner',
      '--non-material',
      '--json',
    ])
    expect(invalidClass.code).toBe(1)
    expect(invalidClass.stderr).toContain('ATLAS_SCOPE_PLAN_CLASSIFICATION_INVALID')
    expect(loadScopePlanStore(registryDir(s2)).revisions).toHaveLength(1)

    const material = await runInProcess(s2, [
      'scope',
      'amend',
      '--plan',
      baseRev.planId,
      '--exclude-unit',
      reportsUnit,
      '--exclude-reason',
      'deferred by owner',
      '--json',
    ])
    expect(material.code, material.stderr).toBe(0)
    const rev2Material = amendRevision(material)
    expect(rev2Material.amendment.classification).toBe('material')
    expect(rev2Material.materialFingerprint).not.toBe(baseRev.materialFingerprint)
    expect(rev2Material.exclusions.some((entry) => entry.ref === 'src/expenses/reports.ts')).toBe(
      true,
    )

    const staleCreate = await runInProcess(s2, [
      'scope',
      'create',
      '--plan',
      baseRev.planId,
      '--revision',
      '2',
      '--json',
    ])
    expect(staleCreate.code).toBe(1)
    expect(staleCreate.stderr).toContain('ATLAS_SCOPE_PLAN_APPROVAL_STALE')
    const oldCreate = await runInProcess(s2, [
      'scope',
      'create',
      '--plan',
      baseRev.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(oldCreate.code).toBe(1)
    expect(oldCreate.stderr).toContain('ATLAS_SCOPE_PLAN_APPROVAL_STALE')
    expect(loadPortItems(registryDir(s2))).toHaveLength(0)
    const storeBeforeRenewal = loadScopePlanStore(registryDir(s2))
    expect(storeBeforeRenewal.creations).toHaveLength(0)
    expect(storeBeforeRenewal.approvals).toHaveLength(1)
    expect(storeBeforeRenewal.revisions).toHaveLength(2)

    const renew = await runInProcess(s2, [
      'scope',
      'approve',
      '--plan',
      baseRev.planId,
      '--revision',
      '2',
      '--json',
    ])
    expect(renew.code, renew.stderr).toBe(0)
    const createRenewed = await runInProcess(s2, [
      'scope',
      'create',
      '--plan',
      baseRev.planId,
      '--revision',
      '2',
      '--json',
    ])
    expect(createRenewed.code, createRenewed.stderr).toBe(0)
    const renewedCreation = parseJson<{ creation: ScopePlanCreation }>(createRenewed).creation
    expect(renewedCreation.items.some((item) => item.unitId === reportsUnit)).toBe(false)
    expect(
      renewedCreation.exclusions.some((entry) => entry.ref === 'src/expenses/reports.ts'),
    ).toBe(true)

    const show = await runInProcess(s2, ['scope', 'show', '--plan', baseRev.planId, '--json'])
    const shown = parseJson<{ plan: { revisions: ScopePlanRevision[] } }>(show).plan
    expect(shown.revisions.map((entry) => entry.revision)).toEqual([1, 2])
    expect(shown.revisions[0]?.materialFingerprint).toBe(baseRev.materialFingerprint)
    expect(shown.revisions[0]?.exclusions).toEqual(baseRev.exclusions)
    expect(shown.revisions[0]?.executionOrder).toEqual(baseRev.executionOrder)
  })

  it('refuses delegated, agent and validation approvals and isolates validation writes', async () => {
    const s = seam({ sourceFiles: ADJUST_SOURCE })
    await initAndBuild(s)
    await discover(s)
    const capabilityId = capabilityIdFor(s, 'expenses')
    const registry = registryDir(s)
    const credential = ownerCredential(s)
    const delegate = addIdentity({
      registryDir: registry,
      credential,
      id: 'delegate-dana',
      kind: 'delegated-operator',
    })
    const ungranted = addIdentity({
      registryDir: registry,
      credential,
      id: 'delegate-unauthorised',
      kind: 'delegated-operator',
    })
    const agent = addIdentity({ registryDir: registry, credential, id: 'agent-a', kind: 'agent' })
    const validator = addIdentity({
      registryDir: registry,
      credential,
      id: 'validator',
      kind: 'validation',
    })
    grantDelegation({
      registryDir: registry,
      credential,
      to: 'delegate-dana',
      scopes: ['scope.prepare'],
      evidenceRevision: 'scope-plan:1',
      validFrom: '2020-01-01T00:00:00.000Z',
    })

    const unauthorizedDraft = await runInProcess(s, [
      'scope',
      'amend',
      '--capability',
      capabilityId,
      '--identity',
      ungranted.id,
      '--identity-credential',
      ungranted.credential,
      '--json',
    ])
    expect(unauthorizedDraft.code).toBe(1)
    expect(unauthorizedDraft.stderr).toContain('ATLAS_IDENTITY_DELEGATION_REQUIRED')

    const delegatedDraft = await runInProcess(s, [
      'scope',
      'amend',
      '--capability',
      capabilityId,
      '--identity',
      delegate.id,
      '--identity-credential',
      delegate.credential,
      '--json',
    ])
    expect(delegatedDraft.code, delegatedDraft.stderr).toBe(0)
    const draft = amendRevision(delegatedDraft)
    expect(draft.provenance.author.identityKind).toBe('delegated-operator')
    expect(draft.provenance.author.delegatedAuthority).toBeTruthy()

    const agentDraft = await runInProcess(s, [
      'scope',
      'amend',
      '--capability',
      capabilityId,
      '--identity',
      agent.id,
      '--identity-credential',
      agent.credential,
      '--json',
    ])
    expect(agentDraft.code).toBe(1)
    expect(agentDraft.stderr).toContain('ATLAS_IDENTITY_DENIED')
    expect(loadScopePlanStore(registry).revisions).toHaveLength(1)

    const delegateApprove = await runInProcess(s, [
      'scope',
      'approve',
      '--plan',
      draft.planId,
      '--revision',
      '1',
      '--identity',
      delegate.id,
      '--identity-credential',
      delegate.credential,
      '--json',
    ])
    expect(delegateApprove.code).toBe(1)
    expect(delegateApprove.stderr).toContain('ATLAS_IDENTITY_OWNER_REQUIRED')

    const agentApprove = await runInProcess(s, [
      'scope',
      'approve',
      '--plan',
      draft.planId,
      '--revision',
      '1',
      '--identity',
      agent.id,
      '--identity-credential',
      agent.credential,
      '--json',
    ])
    expect(agentApprove.code).toBe(1)
    expect(agentApprove.stderr).toContain('ATLAS_IDENTITY_DENIED')

    const validationProduction = await runInProcess(s, [
      'scope',
      'amend',
      '--capability',
      capabilityId,
      '--identity',
      validator.id,
      '--identity-credential',
      validator.credential,
      '--json',
    ])
    expect(validationProduction.code).toBe(1)
    expect(validationProduction.stderr).toContain('ATLAS_IDENTITY_VALIDATION_WORKSPACE_REQUIRED')
    expect(loadScopePlanStore(registry).revisions).toHaveLength(1)

    // A validation-classified workspace simulates into the validation-only
    // overlay; the production tracked scope plan store stays absent.
    const v = seam({ sourceFiles: ADJUST_SOURCE })
    await initAndBuild(v)
    await discover(v)
    setWorkspaceClassification(registryDir(v), 'validation', ownerCredential(v))
    const validation = addIdentity({
      registryDir: registryDir(v),
      credential: ownerCredential(v),
      id: 'validator',
      kind: 'validation',
    })
    const validationDraft = await runInProcess(v, [
      'scope',
      'amend',
      '--capability',
      capabilityIdFor(v, 'expenses'),
      '--identity',
      validation.id,
      '--identity-credential',
      validation.credential,
      '--json',
    ])
    expect(validationDraft.code, validationDraft.stderr).toBe(0)
    const validationRevision = amendRevision(validationDraft)
    expect(validationRevision.provenance.author).toMatchObject({
      identityId: 'validator',
      identityKind: 'validation',
      validationOnly: true,
      workspaceClassification: 'validation',
    })
    expect(existsSync(join(registryDir(v), 'scope-plans.validation.json'))).toBe(true)
    expect(existsSync(join(registryDir(v), 'scope-plans.json'))).toBe(false)
  })

  it('surfaces unresolved discovery dependencies as conflicts and blocks approval and creation', async () => {
    const s = seam({ sourceFiles: WEB_SOURCE })
    await initAndBuild(s)
    await discover(s)
    const receipts = capabilityIdFor(s, 'receipts')
    const previewRun = await runInProcess(s, [
      'scope',
      'preview',
      '--capability',
      receipts,
      '--json',
    ])
    expect(previewRun.code, previewRun.stderr).toBe(0)
    const preview = parsePreview(previewRun)
    expect(preview.conflicts.some((conflict) => conflict.kind === 'unresolved-dependency')).toBe(
      true,
    )
    expect(preview.blockers.length).toBeGreaterThan(0)

    const amend = await runInProcess(s, ['scope', 'amend', '--capability', receipts, '--json'])
    expect(amend.code, amend.stderr).toBe(0)
    const revision = amendRevision(amend)
    expect(revision.conflicts.length).toBeGreaterThan(0)

    const approve = await runInProcess(s, [
      'scope',
      'approve',
      '--plan',
      revision.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(approve.code).toBe(1)
    expect(approve.stderr).toContain('ATLAS_SCOPE_PLAN_CONFLICT')
    expect(loadScopePlanStore(registryDir(s)).approvals).toHaveLength(0)
    const create = await runInProcess(s, [
      'scope',
      'create',
      '--plan',
      revision.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(create.code).toBe(1)
    expect(create.stderr).toContain('ATLAS_SCOPE_PLAN_CONFLICT')
    expect(loadPortItems(registryDir(s))).toHaveLength(0)
  })

  it('refuses dependency cycles and stale discovery records without writing', async () => {
    const cycle = seam({ sourceFiles: CYCLE_SOURCE })
    await initAndBuild(cycle)
    await discover(cycle)
    const cyclePreview = await runInProcess(cycle, [
      'scope',
      'preview',
      '--capability',
      capabilityIdFor(cycle, 'expenses'),
      '--json',
    ])
    expect(cyclePreview.code).toBe(1)
    expect(cyclePreview.stderr).toContain('ATLAS_SCOPE_PLAN_CYCLE')
    expect(existsSync(join(registryDir(cycle), 'scope-plans.json'))).toBe(false)

    const stale = seam({ sourceFiles: ADJUST_SOURCE })
    await initAndBuild(stale)
    await discover(stale)
    const capabilityId = capabilityIdFor(stale, 'expenses')
    git(stale.source, 'commit', '--allow-empty', '-q', '-m', 'advance source')
    const rebuild = await runInProcess(stale, ['build', '--json'])
    expect(rebuild.code, rebuild.stderr).toBe(0)
    const stalePreview = await runInProcess(stale, [
      'scope',
      'preview',
      '--capability',
      capabilityId,
      '--json',
    ])
    expect(stalePreview.code).toBe(1)
    expect(stalePreview.stderr).toContain('ATLAS_SCOPE_PLAN_STALE')
    expect(existsSync(join(registryDir(stale), 'scope-plans.json'))).toBe(false)
  })

  it('blocks creation when the target baseline changes after approval until the owner renews', async () => {
    const s = seam({ sourceFiles: ADJUST_SOURCE })
    await initAndBuild(s)
    await discover(s)
    const capabilityId = capabilityIdFor(s, 'expenses')
    const amend = await runInProcess(s, ['scope', 'amend', '--capability', capabilityId, '--json'])
    const revision = amendRevision(amend)
    const approve = await runInProcess(s, [
      'scope',
      'approve',
      '--plan',
      revision.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(approve.code, approve.stderr).toBe(0)

    git(s.target, 'commit', '--allow-empty', '-q', '-m', 'advance target baseline')
    const rebuild = await runInProcess(s, ['build', '--json'])
    expect(rebuild.code, rebuild.stderr).toBe(0)

    const stale = await runInProcess(s, [
      'scope',
      'create',
      '--plan',
      revision.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(stale.code).toBe(1)
    expect(stale.stderr).toContain('ATLAS_SCOPE_PLAN_APPROVAL_STALE')
    expect(stale.stderr).toContain('target baseline')
    expect(loadPortItems(registryDir(s))).toHaveLength(0)
    expect(loadScopePlanStore(registryDir(s)).creations).toHaveLength(0)

    const show = await runInProcess(s, ['scope', 'show', '--plan', revision.planId, '--json'])
    const shown = parseJson<{
      plan: { status: { blockers: string[] } }
      drift: { code: string | null }
    }>(show)
    expect(shown.drift.code).toBe('ATLAS_SCOPE_PLAN_APPROVAL_STALE')
    expect(shown.plan.status.blockers.some((entry) => entry.includes('target baseline'))).toBe(true)
  })

  it('reuses exactly covered existing items untouched and records existing target functionality', async () => {
    const s = seam({ sourceFiles: ADJUST_SOURCE, targetFiles: TARGET_FILES })
    await initAndBuild(s)
    await discover(s)
    const capabilityId = capabilityIdFor(s, 'expenses')
    const existingId = 'F-005'
    savePortItem(registryDir(s), {
      schemaVersion: 1,
      id: existingId,
      unitKey: 'file:agent-desk:src/shared/money.ts',
      title: 'Existing money module',
      area: 'Shared',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/src/shared/money.ts'],
      links: [],
      tickets: [],
      criteria: {
        revision: 1,
        entries: [
          {
            id: 'money-adds',
            tier: 'tier2',
            currentBehaviour: 'adds two numbers',
            expectedBehaviour: 'adds two numbers',
            evidence: ['agent-desk:src/shared/money.ts:1'],
          },
        ],
        advisorNotes: [],
      },
    })
    const existingPath = join(registryDir(s), 'items', `${existingId}.json`)
    const existingBefore = readFileSync(existingPath, 'utf8')

    const previewRun = await runInProcess(s, [
      'scope',
      'preview',
      '--capability',
      capabilityId,
      '--json',
    ])
    expect(previewRun.code, previewRun.stderr).toBe(0)
    const preview = parsePreview(previewRun)
    const moneyUnit = 'unit:agent-desk:file:src/shared/money.ts'
    expect(
      preview.existingTargetFunctionality.some(
        (entry) =>
          entry.unitId === moneyUnit && entry.kind === 'port-item' && entry.ref === existingId,
      ),
    ).toBe(true)
    expect(preview.units.find((unit) => unit.id === moneyUnit)?.existingItemId).toBe(existingId)
    expect(preview.derivedFrom.criteriaRevisions).toContainEqual({
      itemId: existingId,
      revision: 1,
    })
    expect(preview.derivedFrom.sourceEvidence.length).toBeGreaterThan(0)

    const amend = await runInProcess(s, ['scope', 'amend', '--capability', capabilityId, '--json'])
    const revision = amendRevision(amend)
    const approve = await runInProcess(s, [
      'scope',
      'approve',
      '--plan',
      revision.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(approve.code, approve.stderr).toBe(0)
    const create = await runInProcess(s, [
      'scope',
      'create',
      '--plan',
      revision.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(create.code, create.stderr).toBe(0)
    const creation = parseJson<{ creation: ScopePlanCreation }>(create).creation
    expect(creation.reusedItemIds).toEqual([existingId])
    expect(creation.itemIdsByUnit[moneyUnit]).toBe(existingId)
    expect(readFileSync(existingPath, 'utf8')).toBe(existingBefore)
    const items = loadPortItems(registryDir(s))
    expect(items.filter((item) => item.id === existingId)).toHaveLength(1)
    const service = items.find((item) => item.unitKey === 'file:agent-desk:src/expenses/service.ts')
    expect(service?.dependsOn).toEqual([existingId])
    expect(orderQueuedItems(items)).toEqual(
      creation.executionOrder.map((unitId) => creation.itemIdsByUnit[unitId] as string),
    )
    const revision1 = loadScopePlanStore(registryDir(s)).revisions[0]
    expect(revision1?.provenance.criteriaRevisions).toContainEqual({
      itemId: existingId,
      revision: 1,
    })
  })

  it('refuses creation when a reused existing item lacks the approved dependency edges', async () => {
    const s = seam({ sourceFiles: ADJUST_SOURCE })
    await initAndBuild(s)
    await discover(s)
    const capabilityId = capabilityIdFor(s, 'expenses')
    const existingId = 'F-005'
    savePortItem(registryDir(s), {
      schemaVersion: 1,
      id: existingId,
      unitKey: 'file:agent-desk:src/expenses/routes.ts',
      title: 'Existing routes item',
      area: 'Expenses',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/src/expenses/routes.ts'],
      links: [],
      tickets: [],
    })
    const existingPath = join(registryDir(s), 'items', `${existingId}.json`)
    const existingBefore = readFileSync(existingPath, 'utf8')

    const previewRun = await runInProcess(s, [
      'scope',
      'preview',
      '--capability',
      capabilityId,
      '--json',
    ])
    expect(previewRun.code, previewRun.stderr).toBe(0)
    const preview = parsePreview(previewRun)
    expect(
      preview.units.find((unit) => unit.file === 'src/expenses/routes.ts')?.existingItemId,
    ).toBe(existingId)
    expect(preview.conflicts).toEqual([])

    const amend = await runInProcess(s, ['scope', 'amend', '--capability', capabilityId, '--json'])
    const revision = amendRevision(amend)
    const approve = await runInProcess(s, [
      'scope',
      'approve',
      '--plan',
      revision.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(approve.code, approve.stderr).toBe(0)
    const storePath = join(registryDir(s), 'scope-plans.json')
    const eventsPath = join(registryDir(s), 'events.jsonl')
    const storeBefore = readFileSync(storePath, 'utf8')
    const eventsBefore = readFileSync(eventsPath, 'utf8')

    const create = await runInProcess(s, [
      'scope',
      'create',
      '--plan',
      revision.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(create.code).toBe(1)
    expect(create.stderr).toContain('ATLAS_SCOPE_PLAN_CONFLICT')
    expect(create.stderr).toContain('dependency edges')
    expect(readFileSync(existingPath, 'utf8')).toBe(existingBefore)
    expect(loadPortItems(registryDir(s)).map((item) => item.id)).toEqual([existingId])
    expect(readFileSync(storePath, 'utf8')).toBe(storeBefore)
    expect(readFileSync(eventsPath, 'utf8')).toBe(eventsBefore)
    expect(loadScopePlanStore(registryDir(s)).creations).toHaveLength(0)
    expect(existsSync(join(registryDir(s), 'scope-plans.lock'))).toBe(false)
  })

  it('refuses a tampered stored revision at the creation seam without writing', async () => {
    const s = seam({ sourceFiles: ADJUST_SOURCE })
    await initAndBuild(s)
    await discover(s)
    const capabilityId = capabilityIdFor(s, 'expenses')
    const amend = await runInProcess(s, ['scope', 'amend', '--capability', capabilityId, '--json'])
    const revision = amendRevision(amend)
    const approve = await runInProcess(s, [
      'scope',
      'approve',
      '--plan',
      revision.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(approve.code, approve.stderr).toBe(0)
    const storePath = join(registryDir(s), 'scope-plans.json')
    const raw = JSON.parse(readFileSync(storePath, 'utf8')) as ScopePlanStore
    const first = raw.revisions[0]
    if (first === undefined) throw new Error('missing revision')
    first.executionOrder.reverse()
    writeFileSync(
      storePath,
      `${JSON.stringify(raw, null, 2)}
`,
    )
    const tampered = readFileSync(storePath, 'utf8')
    const create = await runInProcess(s, [
      'scope',
      'create',
      '--plan',
      revision.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(create.code).toBe(1)
    expect(create.stderr).toContain('ATLAS_SCOPE_PLAN_TAMPERED')
    expect(loadPortItems(registryDir(s))).toHaveLength(0)
    expect(readFileSync(storePath, 'utf8')).toBe(tampered)
  })

  it('quarantines a tampered plan without poisoning other valid plans across list, show, create and preview', async () => {
    const s = seam({ sourceFiles: ADJUST_SOURCE })
    await initAndBuild(s)
    await discover(s)
    const capabilityId = capabilityIdFor(s, 'expenses')
    const reportsUnit = 'unit:agent-desk:file:src/expenses/reports.ts'
    const serviceUnit = 'unit:agent-desk:file:src/expenses/service.ts'

    const amendA = await runInProcess(s, ['scope', 'amend', '--capability', capabilityId, '--json'])
    expect(amendA.code, amendA.stderr).toBe(0)
    const revA = amendRevision(amendA)
    const approveA = await runInProcess(s, [
      'scope',
      'approve',
      '--plan',
      revA.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(approveA.code, approveA.stderr).toBe(0)

    const amendB = await runInProcess(s, ['scope', 'amend', '--unit', reportsUnit, '--json'])
    expect(amendB.code, amendB.stderr).toBe(0)
    const revB = amendRevision(amendB)
    expect(revB.planId).not.toBe(revA.planId)
    const approveB = await runInProcess(s, [
      'scope',
      'approve',
      '--plan',
      revB.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(approveB.code, approveB.stderr).toBe(0)

    const storePath = join(registryDir(s), 'scope-plans.json')
    const raw = JSON.parse(readFileSync(storePath, 'utf8')) as ScopePlanStore
    const tamperedA = raw.revisions.find((revision) => revision.planId === revA.planId)
    if (tamperedA === undefined) throw new Error('plan A revision missing')
    tamperedA.executionOrder.reverse()
    writeFileSync(
      storePath,
      `${JSON.stringify(raw, null, 2)}
`,
    )

    const showB = await runInProcess(s, ['scope', 'show', '--plan', revB.planId, '--json'])
    expect(showB.code, showB.stderr).toBe(0)
    expect(showB.stdout).toContain('"approvalState": "valid"')

    const list = await runInProcess(s, ['scope', 'list', '--json'])
    expect(list.code, list.stderr).toBe(0)
    const listed = parseJson<{
      plans: Array<{
        planId: string
        tampered: boolean
        error?: { code: string }
        approvalState: string
      }>
    }>(list).plans
    const listedA = listed.find((entry) => entry.planId === revA.planId)
    const listedB = listed.find((entry) => entry.planId === revB.planId)
    expect(listedA).toMatchObject({
      tampered: true,
      error: { code: 'ATLAS_SCOPE_PLAN_TAMPERED' },
    })
    expect(listedB).toMatchObject({ tampered: false, approvalState: 'valid' })

    const createB = await runInProcess(s, [
      'scope',
      'create',
      '--plan',
      revB.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(createB.code, createB.stderr).toBe(0)
    expect(
      loadPortItems(registryDir(s)).some(
        (item) => item.unitKey === 'file:agent-desk:src/expenses/reports.ts',
      ),
    ).toBe(true)

    const previewExplicit = await runInProcess(s, [
      'scope',
      'preview',
      '--unit',
      serviceUnit,
      '--json',
    ])
    expect(previewExplicit.code, previewExplicit.stderr).toBe(0)

    const showA = await runInProcess(s, ['scope', 'show', '--plan', revA.planId, '--json'])
    expect(showA.code).toBe(1)
    expect(showA.stderr).toContain('ATLAS_SCOPE_PLAN_TAMPERED')
    const createA = await runInProcess(s, [
      'scope',
      'create',
      '--plan',
      revA.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(createA.code).toBe(1)
    expect(createA.stderr).toContain('ATLAS_SCOPE_PLAN_TAMPERED')
  })

  it('amends an explicit-request plan without repeating base unit or file flags', async () => {
    const s = seam({ sourceFiles: ADJUST_SOURCE })
    await initAndBuild(s)
    await discover(s)
    const reportsUnit = 'unit:agent-desk:file:src/expenses/reports.ts'
    const serviceUnit = 'unit:agent-desk:file:src/expenses/service.ts'
    const moneyUnit = 'unit:agent-desk:file:src/shared/money.ts'
    const first = await runInProcess(s, [
      'scope',
      'amend',
      '--unit',
      reportsUnit,
      '--unit',
      serviceUnit,
      '--json',
    ])
    expect(first.code, first.stderr).toBe(0)
    const rev1 = amendRevision(first)
    expect(rev1.includedUnitIds).toEqual([reportsUnit, serviceUnit].sort())
    expect(rev1.dependencyUnitIds).toEqual([moneyUnit])
    const planId = rev1.planId

    const title = await runInProcess(s, [
      'scope',
      'amend',
      '--plan',
      planId,
      '--title',
      'Renamed explicit plan',
      '--json',
    ])
    expect(title.code, title.stderr).toBe(0)
    const rev2 = amendRevision(title)
    expect(rev2.metadata.title).toBe('Renamed explicit plan')
    expect(rev2.includedUnitIds).toEqual(rev1.includedUnitIds)
    expect(rev2.dependencyUnitIds).toEqual(rev1.dependencyUnitIds)

    const estimate = await runInProcess(s, [
      'scope',
      'amend',
      '--plan',
      planId,
      '--estimate-points',
      '4',
      '--estimate-note',
      'owner estimate basis',
      '--json',
    ])
    expect(estimate.code, estimate.stderr).toBe(0)
    const rev3 = amendRevision(estimate)
    expect(rev3.effort.points).toBe(4)
    expect(rev3.effort.pointsNote).toBe('owner estimate basis')
    expect(rev3.includedUnitIds).toEqual(rev1.includedUnitIds)

    const notes = await runInProcess(s, [
      'scope',
      'amend',
      '--plan',
      planId,
      '--notes',
      'owner amendment note',
      '--json',
    ])
    expect(notes.code, notes.stderr).toBe(0)
    const rev4 = amendRevision(notes)
    expect(rev4.metadata.notes).toBe('owner amendment note')
    expect(rev4.includedUnitIds).toEqual(rev1.includedUnitIds)

    const excluded = await runInProcess(s, [
      'scope',
      'amend',
      '--plan',
      planId,
      '--exclude-unit',
      reportsUnit,
      '--exclude-reason',
      'deferred by owner',
      '--json',
    ])
    expect(excluded.code, excluded.stderr).toBe(0)
    const rev5 = amendRevision(excluded)
    expect(rev5.includedUnitIds).toEqual([serviceUnit])
    expect(rev5.dependencyUnitIds).toEqual([moneyUnit])
    expect(
      rev5.exclusions.some(
        (entry) => entry.ref === 'src/expenses/reports.ts' && entry.reason === 'deferred by owner',
      ),
    ).toBe(true)

    const ordered = await runInProcess(s, [
      'scope',
      'amend',
      '--plan',
      planId,
      '--order',
      `${moneyUnit},${serviceUnit}`,
      '--json',
    ])
    expect(ordered.code, ordered.stderr).toBe(0)
    const rev6 = amendRevision(ordered)
    expect(rev6.executionOrder).toEqual([moneyUnit, serviceUnit])
    expect(rev6.includedUnitIds).toEqual([serviceUnit])

    const differentBase = await runInProcess(s, [
      'scope',
      'amend',
      '--plan',
      planId,
      '--unit',
      reportsUnit,
      '--json',
    ])
    expect(differentBase.code).toBe(1)
    expect(differentBase.stderr).toContain('ATLAS_SCOPE_PLAN_REQUEST_INVALID')
    expect(differentBase.stderr).toContain('explicit requested units')
    const emptyBase = await runInProcess(s, [
      'scope',
      'amend',
      '--plan',
      planId,
      '--unit',
      '',
      '--json',
    ])
    expect(emptyBase.code).toBe(1)
    expect(emptyBase.stderr).toContain('ATLAS_SCOPE_PLAN_REQUEST_INVALID')
    expect(loadScopePlanStore(registryDir(s)).revisions).toHaveLength(6)
  })

  it('quarantines schema-invalid stored records per plan without poisoning valid plans', async () => {
    const s = seam({ sourceFiles: ADJUST_SOURCE })
    await initAndBuild(s)
    await discover(s)
    const capabilityId = capabilityIdFor(s, 'expenses')
    const reportsUnit = 'unit:agent-desk:file:src/expenses/reports.ts'
    const serviceUnit = 'unit:agent-desk:file:src/expenses/service.ts'

    const amendA = await runInProcess(s, ['scope', 'amend', '--capability', capabilityId, '--json'])
    expect(amendA.code, amendA.stderr).toBe(0)
    const revA = amendRevision(amendA)
    const approveA = await runInProcess(s, [
      'scope',
      'approve',
      '--plan',
      revA.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(approveA.code, approveA.stderr).toBe(0)
    const amendB = await runInProcess(s, ['scope', 'amend', '--unit', reportsUnit, '--json'])
    expect(amendB.code, amendB.stderr).toBe(0)
    const revB = amendRevision(amendB)
    const approveB = await runInProcess(s, [
      'scope',
      'approve',
      '--plan',
      revB.planId,
      '--revision',
      '1',
      '--json',
    ])
    expect(approveB.code, approveB.stderr).toBe(0)

    const storePath = join(registryDir(s), 'scope-plans.json')
    const baseline = JSON.parse(readFileSync(storePath, 'utf8')) as {
      schemaVersion: number
      revisions: Array<Record<string, unknown>>
      approvals: Array<Record<string, unknown>>
      creations: Array<Record<string, unknown>>
    }
    const variants: Array<{ name: string; mutate: (raw: typeof baseline) => void }> = [
      {
        name: 'bad revision type',
        mutate: (raw) => {
          const rev = raw.revisions.find((entry) => entry.planId === revA.planId)
          if (rev !== undefined) rev.revision = 'not-a-number'
        },
      },
      {
        name: 'missing field',
        mutate: (raw) => {
          const rev = raw.revisions.find((entry) => entry.planId === revA.planId)
          if (rev !== undefined) delete rev.executionOrder
        },
      },
      {
        name: 'malformed non-object record',
        mutate: (raw) => {
          const index = raw.revisions.findIndex((entry) => entry.planId === revA.planId)
          if (index >= 0) (raw.revisions as unknown[])[index] = 'not-an-object'
        },
      },
    ]

    for (const [variantIndex, variant] of variants.entries()) {
      const raw = structuredClone(baseline)
      variant.mutate(raw)
      writeFileSync(storePath, `${JSON.stringify(raw, null, 2)}\n`)

      const showB = await runInProcess(s, ['scope', 'show', '--plan', revB.planId, '--json'])
      expect(showB.code, `${variant.name}: ${showB.stderr}`).toBe(0)
      const list = await runInProcess(s, ['scope', 'list', '--json'])
      expect(list.code, `${variant.name}: ${list.stderr}`).toBe(0)
      const plans = parseJson<{
        plans: Array<{ planId: string; tampered: boolean; error?: { code: string } }>
      }>(list).plans
      expect(plans.some((entry) => entry.planId === revB.planId && entry.tampered === false)).toBe(
        true,
      )
      expect(
        plans.some(
          (entry) => entry.tampered === true && entry.error?.code === 'ATLAS_SCOPE_PLAN_TAMPERED',
        ),
      ).toBe(true)
      const preview = await runInProcess(s, ['scope', 'preview', '--unit', serviceUnit, '--json'])
      expect(preview.code, `${variant.name}: ${preview.stderr}`).toBe(0)
      const showA = await runInProcess(s, ['scope', 'show', '--plan', revA.planId, '--json'])
      expect(showA.code, variant.name).toBe(1)
      expect(showA.stderr, variant.name).toContain('ATLAS_SCOPE_PLAN_TAMPERED')

      if (variantIndex === 0) {
        // Valid B can still be amended, approved and created while A is quarantined.
        const amendB2 = await runInProcess(s, [
          'scope',
          'amend',
          '--plan',
          revB.planId,
          '--title',
          'Valid plan B renamed',
          '--json',
        ])
        expect(amendB2.code, amendB2.stderr).toBe(0)
        expect(amendRevision(amendB2).revision).toBe(2)
        const approveB2 = await runInProcess(s, [
          'scope',
          'approve',
          '--plan',
          revB.planId,
          '--revision',
          '2',
          '--json',
        ])
        expect(approveB2.code, approveB2.stderr).toBe(0)
        const createB = await runInProcess(s, [
          'scope',
          'create',
          '--plan',
          revB.planId,
          '--revision',
          '2',
          '--json',
        ])
        expect(createB.code, createB.stderr).toBe(0)
        // Saving B preserved A's quarantined record instead of dropping it.
        const afterCreate = await runInProcess(s, ['scope', 'list', '--json'])
        expect(afterCreate.code, afterCreate.stderr).toBe(0)
        const afterPlans = parseJson<{
          plans: Array<{ planId: string; tampered: boolean }>
        }>(afterCreate).plans
        expect(afterPlans.some((entry) => entry.tampered === true)).toBe(true)
        expect(afterPlans.some((entry) => entry.planId === revB.planId && !entry.tampered)).toBe(
          true,
        )
        // Reset baseline for remaining variants (remove created items/store changes).
        writeFileSync(storePath, `${JSON.stringify(baseline, null, 2)}\n`)
      }
    }

    // An old envelope version is refused explicitly rather than as schema failure.
    const legacy = structuredClone(baseline)
    legacy.schemaVersion = 1
    writeFileSync(storePath, `${JSON.stringify(legacy, null, 2)}\n`)
    const unsupported = await runInProcess(s, ['scope', 'show', '--plan', revB.planId, '--json'])
    expect(unsupported.code).toBe(1)
    expect(unsupported.stderr).toContain('ATLAS_SCOPE_PLAN_UNSUPPORTED_VERSION')
  })
})
