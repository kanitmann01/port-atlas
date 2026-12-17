import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { REGISTRY_DIR } from '../core/workspace/config.ts'
import { createSeam, parseJson, runInProcess, type Seam } from './seam.test-utils.ts'

const seams: Seam[] = []

function seam(): Seam {
  const created = createSeam()
  seams.push(created)
  return created
}

afterEach(() => {
  while (seams.length > 0) seams.pop()?.cleanup()
})

async function init(s: Seam): Promise<void> {
  const result = await runInProcess(s, [
    'init',
    '--source',
    s.source,
    '--target',
    s.target,
    '--owner',
    'acme',
    '--json',
  ])
  expect(result.code, result.stderr).toBe(0)
}

function writeItem(s: Seam): void {
  const dir = join(s.workspace, REGISTRY_DIR, 'items')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'F-301.json'),
    JSON.stringify({
      schemaVersion: 1,
      id: 'F-301',
      title: 'Ask panel',
      area: 'Ask',
      parity: 'none',
      sourceNodeIds: ['agent-desk:File/ask.py'],
      links: [],
      tickets: [],
    }),
  )
}

function events(s: Seam): string {
  try {
    return readFileSync(join(s.workspace, REGISTRY_DIR, 'events.jsonl'), 'utf8')
  } catch {
    return ''
  }
}

interface StoreJson {
  workspaceClassification: string
  ownerIdentityId: string
  identities: Array<{ id: string; kind: string }>
  delegations: Array<{ id: string; to: string; scopes: string[]; evidenceRevision: string }>
}

describe('atlas identity CLI onboarding and delegation', { timeout: 60_000 }, () => {
  it('lists the single-owner default, adds identities, grants and revokes in the tracked store', async () => {
    const s = seam()
    await init(s)
    const initial = await runInProcess(s, ['identity', 'list', '--json'])
    expect(initial.code, initial.stderr).toBe(0)
    const store = parseJson<StoreJson>(initial)
    expect(store.ownerIdentityId).toBe('owner')
    expect(store.workspaceClassification).toBe('production')
    expect(store.identities).toEqual([{ id: 'owner', kind: 'owner', displayName: 'Owner' }])

    expect(
      (
        await runInProcess(s, [
          'identity',
          'add',
          '--id',
          'delegate-dana',
          '--kind',
          'delegated-operator',
          '--name',
          'Dana',
        ])
      ).code,
    ).toBe(0)
    expect(
      (await runInProcess(s, ['identity', 'add', '--id', 'validator', '--kind', 'validation']))
        .code,
    ).toBe(0)
    const granted = await runInProcess(s, [
      'identity',
      'grant',
      '--to',
      'delegate-dana',
      '--scope',
      'criteria.prepare,item.edit',
      '--evidence-revision',
      'criteria:1',
      '--valid-from',
      '2026-12-01T00:00:00.000Z',
      '--valid-until',
      '2026-12-31T00:00:00.000Z',
      '--reason',
      'ticket 198',
      '--json',
    ])
    expect(granted.code, granted.stderr).toBe(0)
    expect(parseJson<{ id: string; scopes: string[] }>(granted)).toMatchObject({
      id: 'DG-001',
      to: 'delegate-dana',
      scopes: ['criteria.prepare', 'item.edit'],
      evidenceRevision: 'criteria:1',
    })
    const listed = parseJson<StoreJson>(await runInProcess(s, ['identity', 'list', '--json']))
    expect(listed.identities.map((entry) => `${entry.id}:${entry.kind}`)).toContain(
      'delegate-dana:delegated-operator',
    )
    expect(listed.delegations).toHaveLength(1)

    const revoked = await runInProcess(s, ['identity', 'revoke', '--grant', 'DG-001', '--json'])
    expect(revoked.code, revoked.stderr).toBe(0)
    expect(parseJson<{ revokedAt?: string }>(revoked).revokedAt).toBeTruthy()

    const classified = await runInProcess(s, [
      'identity',
      'classify',
      '--workspace',
      'validation',
      '--json',
    ])
    expect(classified.code, classified.stderr).toBe(0)
    expect(parseJson<StoreJson>(classified).workspaceClassification).toBe('validation')

    const badScope = await runInProcess(s, [
      'identity',
      'grant',
      '--to',
      'delegate-dana',
      '--scope',
      'not.a.scope',
      '--evidence-revision',
      'rev-2',
    ])
    expect(badScope.code).toBe(2)
    expect(badScope.stderr).toContain('ATLAS_USAGE')
  })

  it('binds --identity on item writes, refuses delegated final skips and owner spoofing', async () => {
    const s = seam()
    await init(s)
    writeItem(s)
    await runInProcess(s, [
      'identity',
      'add',
      '--id',
      'delegate-dana',
      '--kind',
      'delegated-operator',
    ])
    await runInProcess(s, ['identity', 'add', '--id', 'validator', '--kind', 'validation'])
    await runInProcess(s, [
      'identity',
      'grant',
      '--to',
      'delegate-dana',
      '--scope',
      'item.edit',
      '--evidence-revision',
      'criteria:1',
    ])

    const denied = await runInProcess(s, [
      'item',
      'skip',
      'F-301',
      '--decision',
      'adr-1',
      '--by',
      'delegate-dana',
      '--identity',
      'delegate-dana',
    ])
    expect(denied.code).toBe(1)
    expect(denied.stderr).toContain('ATLAS_IDENTITY_OWNER_REQUIRED')
    expect(events(s)).not.toContain('item.skipped')

    const spoof = await runInProcess(s, [
      'item',
      'skip',
      'F-301',
      '--decision',
      'adr-1',
      '--by',
      'owner',
      '--identity',
      'delegate-dana',
    ])
    expect(spoof.code).toBe(1)
    expect(spoof.stderr).toContain('ATLAS_IDENTITY_SPOOF_REFUSED')

    const edited = await runInProcess(s, [
      'item',
      'who',
      'F-301',
      '--who',
      'agent',
      '--by',
      'delegate-dana',
      '--identity',
      'delegate-dana',
      '--json',
    ])
    expect(edited.code, edited.stderr).toBe(0)
    expect(events(s)).toContain('"identityId":"delegate-dana"')
    expect(events(s)).toContain('"delegatedAuthority":"DG-001"')
    expect(events(s)).toContain('"evidenceRevision":"criteria:1"')

    const validationProduction = await runInProcess(s, [
      'item',
      'who',
      'F-301',
      '--who',
      'owner',
      '--by',
      'validator',
      '--identity',
      'validator',
    ])
    expect(validationProduction.code).toBe(1)
    expect(validationProduction.stderr).toContain('ATLAS_IDENTITY_VALIDATION_WORKSPACE_REQUIRED')

    await runInProcess(s, ['identity', 'classify', '--workspace', 'validation'])
    const simulated = await runInProcess(s, [
      'item',
      'skip',
      'F-301',
      '--decision',
      'adr-1',
      '--by',
      'validator',
      '--identity',
      'validator',
      '--json',
    ])
    expect(simulated.code, simulated.stderr).toBe(0)
    expect(events(s)).toContain('"identityKind":"validation"')
    expect(events(s)).toContain('"validationOnly":true')

    const ownerSkip = await runInProcess(s, [
      'item',
      'skip',
      'F-301',
      '--decision',
      'adr-2',
      '--by',
      'owner',
    ])
    expect(ownerSkip.code, ownerSkip.stderr).toBe(0)
  })
})
