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

interface InitCredential {
  ownerCredential?: string
  identity?: { id: string; credential?: string }
}

async function init(s: Seam): Promise<string> {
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
  const payload = parseJson<InitCredential>(result)
  const credential = payload.ownerCredential ?? payload.identity?.credential
  expect(credential, 'init shows the owner credential once').toBeTruthy()
  return credential ?? ''
}

function withCredential(s: Seam, credential: string): NodeJS.ProcessEnv {
  return { ...s.env, ATLAS_IDENTITY_CREDENTIAL: credential }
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
  classificationEvidence?: string
  identities: Array<{ id: string; kind: string; credentialConfigured?: boolean }>
  delegations: Array<{ id: string; to: string; scopes: string[]; evidenceRevision: string }>
}

interface AddedJson {
  id: string
  kind: string
  credential: string
}

describe('atlas identity CLI onboarding, credentials and delegation', { timeout: 60_000 }, () => {
  it('lists the single-owner default, requires owner authentication, adds identities, grants and revokes', async () => {
    const s = seam()
    const ownerCredential = await init(s)
    const initial = await runInProcess(s, ['identity', 'list', '--json'])
    expect(initial.code, initial.stderr).toBe(0)
    const store = parseJson<StoreJson>(initial)
    expect(store.ownerIdentityId).toBe('owner')
    expect(store.workspaceClassification).toBe('production')
    expect(store.identities).toHaveLength(1)
    expect(store.identities[0]).toMatchObject({
      id: 'owner',
      kind: 'owner',
      displayName: 'Owner',
      credentialConfigured: true,
    })
    expect(readFileSync(join(s.workspace, REGISTRY_DIR, 'identities.json'), 'utf8')).not.toContain(
      ownerCredential,
    )

    const unverifiedAdd = await runInProcess(s, [
      'identity',
      'add',
      '--id',
      'delegate-dana',
      '--kind',
      'delegated-operator',
    ])
    expect(unverifiedAdd.code).toBe(1)
    expect(unverifiedAdd.stderr).toContain('ATLAS_IDENTITY_CREDENTIAL_REQUIRED')
    const delegate = parseJson<AddedJson>(
      await runInProcess(
        s,
        [
          'identity',
          'add',
          '--id',
          'delegate-dana',
          '--kind',
          'delegated-operator',
          '--name',
          'Dana',
          '--json',
        ],
        withCredential(s, ownerCredential),
      ),
    )
    expect(delegate).toMatchObject({ id: 'delegate-dana', kind: 'delegated-operator' })
    expect(delegate.credential).toBeTruthy()
    expect(readFileSync(join(s.workspace, REGISTRY_DIR, 'identities.json'), 'utf8')).not.toContain(
      delegate.credential,
    )
    const validator = parseJson<AddedJson>(
      await runInProcess(
        s,
        ['identity', 'add', '--id', 'validator', '--kind', 'validation', '--json'],
        withCredential(s, ownerCredential),
      ),
    )
    expect(validator.credential).toBeTruthy()

    const delegateCannotAdd = await runInProcess(
      s,
      ['identity', 'add', '--id', 'sneaky', '--kind', 'agent'],
      withCredential(s, delegate.credential),
    )
    expect(delegateCannotAdd.code).toBe(1)
    expect(delegateCannotAdd.stderr).toContain('ATLAS_IDENTITY_OWNER_REQUIRED')

    const unverifiedGrant = await runInProcess(s, [
      'identity',
      'grant',
      '--to',
      'delegate-dana',
      '--scope',
      'criteria.prepare',
      '--evidence-revision',
      'criteria:1',
    ])
    expect(unverifiedGrant.code).toBe(1)
    expect(unverifiedGrant.stderr).toContain('ATLAS_IDENTITY_CREDENTIAL_REQUIRED')
    const delegateGrant = await runInProcess(
      s,
      [
        'identity',
        'grant',
        '--to',
        'delegate-dana',
        '--scope',
        'criteria.prepare',
        '--evidence-revision',
        'criteria:1',
      ],
      withCredential(s, delegate.credential),
    )
    expect(delegateGrant.code).toBe(1)
    expect(delegateGrant.stderr).toContain('ATLAS_IDENTITY_OWNER_REQUIRED')
    const ownerOnlyScope = await runInProcess(
      s,
      [
        'identity',
        'grant',
        '--to',
        'delegate-dana',
        '--scope',
        'done.confirm',
        '--evidence-revision',
        'criteria:1',
      ],
      withCredential(s, ownerCredential),
    )
    expect(ownerOnlyScope.code).toBe(2)
    expect(ownerOnlyScope.stderr).toContain('Owner-only scope cannot be delegated')

    const credentialFile = join(s.root, 'owner.credential')
    writeFileSync(credentialFile, `${ownerCredential}\n`)
    const granted = await runInProcess(
      s,
      [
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
        '--credential-file',
        credentialFile,
        '--json',
      ],
      s.env,
    )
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

    const unverifiedRevoke = await runInProcess(s, ['identity', 'revoke', '--grant', 'DG-001'])
    expect(unverifiedRevoke.code).toBe(1)
    expect(unverifiedRevoke.stderr).toContain('ATLAS_IDENTITY_CREDENTIAL_REQUIRED')
    const delegateRevoke = await runInProcess(
      s,
      ['identity', 'revoke', '--grant', 'DG-001'],
      withCredential(s, delegate.credential),
    )
    expect(delegateRevoke.code).toBe(1)
    expect(delegateRevoke.stderr).toContain('ATLAS_IDENTITY_OWNER_REQUIRED')
    const revoked = await runInProcess(
      s,
      ['identity', 'revoke', '--grant', 'DG-001', '--json'],
      withCredential(s, ownerCredential),
    )
    expect(revoked.code, revoked.stderr).toBe(0)
    expect(parseJson<{ revokedAt?: string }>(revoked).revokedAt).toBeTruthy()

    const unverifiedClassify = await runInProcess(s, [
      'identity',
      'classify',
      '--workspace',
      'validation',
    ])
    expect(unverifiedClassify.code).toBe(1)
    expect(unverifiedClassify.stderr).toContain('ATLAS_IDENTITY_CREDENTIAL_REQUIRED')
    const delegateClassify = await runInProcess(
      s,
      ['identity', 'classify', '--workspace', 'validation'],
      withCredential(s, delegate.credential),
    )
    expect(delegateClassify.code).toBe(1)
    expect(delegateClassify.stderr).toContain('ATLAS_IDENTITY_OWNER_REQUIRED')
    const classified = await runInProcess(
      s,
      ['identity', 'classify', '--workspace', 'validation', '--json'],
      withCredential(s, ownerCredential),
    )
    expect(classified.code, classified.stderr).toBe(0)
    const classifiedStore = parseJson<StoreJson>(classified)
    expect(classifiedStore.workspaceClassification).toBe('validation')
    expect(classifiedStore.classificationEvidence).toContain('validation')

    const badScope = await runInProcess(
      s,
      [
        'identity',
        'grant',
        '--to',
        'delegate-dana',
        '--scope',
        'not.a.scope',
        '--evidence-revision',
        'rev-2',
      ],
      withCredential(s, ownerCredential),
    )
    expect(badScope.code).toBe(2)
    expect(badScope.stderr).toContain('ATLAS_USAGE')
  })

  it('binds verified credentials on item writes, refuses unverified owner claims and delegated final skips', async () => {
    const s = seam()
    const ownerCredential = await init(s)
    writeItem(s)
    const delegate = parseJson<AddedJson>(
      await runInProcess(
        s,
        ['identity', 'add', '--id', 'delegate-dana', '--kind', 'delegated-operator', '--json'],
        withCredential(s, ownerCredential),
      ),
    )
    const validator = parseJson<AddedJson>(
      await runInProcess(
        s,
        ['identity', 'add', '--id', 'validator', '--kind', 'validation', '--json'],
        withCredential(s, ownerCredential),
      ),
    )
    await runInProcess(
      s,
      [
        'identity',
        'grant',
        '--to',
        'delegate-dana',
        '--scope',
        'item.edit',
        '--evidence-revision',
        'criteria:1',
      ],
      withCredential(s, ownerCredential),
    )

    const unverifiedOwner = await runInProcess(s, [
      'item',
      'skip',
      'F-301',
      '--decision',
      'adr-1',
      '--by',
      'owner',
      '--identity',
      'owner',
    ])
    expect(unverifiedOwner.code).toBe(1)
    expect(unverifiedOwner.stderr).toContain('ATLAS_IDENTITY_CREDENTIAL_REQUIRED')
    expect(events(s)).not.toContain('item.skipped')

    const denied = await runInProcess(
      s,
      [
        'item',
        'skip',
        'F-301',
        '--decision',
        'adr-1',
        '--by',
        'delegate-dana',
        '--identity',
        'delegate-dana',
      ],
      withCredential(s, delegate.credential),
    )
    expect(denied.code).toBe(1)
    expect(denied.stderr).toContain('ATLAS_IDENTITY_OWNER_REQUIRED')
    expect(events(s)).not.toContain('item.skipped')

    const spoof = await runInProcess(
      s,
      [
        'item',
        'skip',
        'F-301',
        '--decision',
        'adr-1',
        '--by',
        'owner',
        '--identity',
        'delegate-dana',
      ],
      withCredential(s, delegate.credential),
    )
    expect(spoof.code).toBe(1)
    expect(spoof.stderr).toContain('ATLAS_IDENTITY_SPOOF_REFUSED')

    const wrongCredential = await runInProcess(
      s,
      ['item', 'who', 'F-301', '--who', 'agent', '--by', 'owner', '--identity', 'owner'],
      withCredential(s, delegate.credential),
    )
    expect(wrongCredential.code).toBe(1)
    expect(wrongCredential.stderr).toContain('ATLAS_IDENTITY_CREDENTIAL_INVALID')

    const edited = await runInProcess(
      s,
      [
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
      ],
      withCredential(s, delegate.credential),
    )
    expect(edited.code, edited.stderr).toBe(0)
    expect(events(s)).toContain('"identityId":"delegate-dana"')
    expect(events(s)).toContain('"delegatedAuthority":"DG-001"')
    expect(events(s)).toContain('"evidenceRevision":"criteria:1"')

    const validationProduction = await runInProcess(
      s,
      ['item', 'who', 'F-301', '--who', 'owner', '--by', 'validator', '--identity', 'validator'],
      withCredential(s, validator.credential),
    )
    expect(validationProduction.code).toBe(1)
    expect(validationProduction.stderr).toContain('ATLAS_IDENTITY_VALIDATION_WORKSPACE_REQUIRED')

    await runInProcess(
      s,
      ['identity', 'classify', '--workspace', 'validation'],
      withCredential(s, ownerCredential),
    )
    const simulated = await runInProcess(
      s,
      [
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
      ],
      withCredential(s, validator.credential),
    )
    expect(simulated.code, simulated.stderr).toBe(0)
    expect(events(s)).toContain('"identityKind":"validation"')
    expect(events(s)).toContain('"validationOnly":true')

    const ownerSkip = await runInProcess(
      s,
      ['item', 'skip', 'F-301', '--decision', 'adr-2', '--by', 'owner', '--identity', 'owner'],
      withCredential(s, ownerCredential),
    )
    expect(ownerSkip.code, ownerSkip.stderr).toBe(0)
  })
})
