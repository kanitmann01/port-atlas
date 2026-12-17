import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ATLAS_CODES, AtlasError } from '../errors.ts'
import {
  addIdentity,
  assertNotVerifierIdentity,
  authorizeAction,
  ensureIdentityStore,
  grantDelegation,
  setWorkspaceClassification,
} from '../identity/store.ts'

const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
  }
})

function setup(): { registryDir: string; ownerCredential: string } {
  const root = mkdtempSync(join(tmpdir(), 'atlas-acceptance-identity-'))
  dirs.push(root)
  const registryDir = join(root, 'registry')
  mkdirSync(registryDir, { recursive: true })
  const ensured = ensureIdentityStore(registryDir)
  const ownerCredential = ensured.ownerCredential
  if (ownerCredential === undefined) throw new Error('owner credential expected')
  addIdentity({ registryDir, credential: ownerCredential, id: 'verifier-1', kind: 'verifier' })
  addIdentity({ registryDir, credential: ownerCredential, id: 'agent-1', kind: 'agent' })
  addIdentity({
    registryDir,
    credential: ownerCredential,
    id: 'owner-delegate',
    kind: 'delegated-operator',
  })
  return { registryDir, ownerCredential }
}

function refusal(fn: () => unknown): AtlasError {
  try {
    fn()
  } catch (error) {
    if (error instanceof AtlasError) return error
    throw error
  }
  throw new Error('expected an AtlasError refusal')
}

describe('verifier identity role rules (D38, D46)', () => {
  it('allows only a verifier identity to author acceptance or verify, and never implementation or gate actions', () => {
    const { registryDir } = setup()
    const verification = authorizeAction({
      registryDir,
      identity: 'verifier-1',
      action: 'verification.run',
    })
    expect(verification).toMatchObject({
      identityId: 'verifier-1',
      identityKind: 'verifier',
      validationOnly: false,
    })
    expect(
      authorizeAction({ registryDir, identity: 'verifier-1', action: 'acceptance.author' })
        .identityKind,
    ).toBe('verifier')
    for (const identity of ['agent-1', 'owner', 'owner-delegate']) {
      expect(
        refusal(() => authorizeAction({ registryDir, identity, action: 'verification.run' })).code,
      ).toBe(ATLAS_CODES.verifierRequired)
      expect(
        refusal(() => authorizeAction({ registryDir, identity, action: 'acceptance.author' })).code,
      ).toBe(ATLAS_CODES.verifierRequired)
    }
    for (const action of [
      'board.return',
      'item.edit',
      'done.confirm',
      'criteria.approve',
    ] as const) {
      expect(
        refusal(() => authorizeAction({ registryDir, identity: 'verifier-1', action })).code,
      ).toBe(ATLAS_CODES.identityDenied)
    }
    expect(
      refusal(() =>
        assertNotVerifierIdentity({
          registryDir,
          identityId: 'verifier-1',
          subject: 'hold a porting assignment',
        }),
      ).code,
    ).toBe(ATLAS_CODES.verifierCannotImplement)
    expect(() =>
      assertNotVerifierIdentity({
        registryDir,
        identityId: 'agent-1',
        subject: 'hold a porting assignment',
      }),
    ).not.toThrow()
  })

  it('refuses verifier-only scopes in delegation grants and marks verifier actions validation-only in validation workspaces', () => {
    const { registryDir, ownerCredential } = setup()
    for (const scope of ['acceptance.author', 'verification.run'] as const) {
      expect(
        refusal(() =>
          grantDelegation({
            registryDir,
            credential: ownerCredential,
            to: 'owner-delegate',
            scopes: [scope],
            evidenceRevision: 'ev-1',
          }),
        ).code,
      ).toBe(ATLAS_CODES.identityInvalid)
    }
    setWorkspaceClassification(registryDir, 'validation', ownerCredential)
    const simulated = authorizeAction({
      registryDir,
      identity: 'verifier-1',
      action: 'verification.run',
    })
    expect(simulated).toMatchObject({
      identityId: 'verifier-1',
      identityKind: 'verifier',
      validationOnly: true,
      workspaceClassification: 'validation',
    })
    expect(
      authorizeAction({ registryDir, identity: 'verifier-1', action: 'acceptance.author' }),
    ).toMatchObject({ validationOnly: true, workspaceClassification: 'validation' })
  })
})
