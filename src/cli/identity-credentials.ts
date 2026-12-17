import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
import {
  authenticateIdentity,
  type IdentityStore,
  loadIdentityStore,
  type ResolvedIdentity,
  verifyIdentityCredential,
  verifyOwnerCredential,
} from '../core/identity/store.ts'
import { type ParsedArgs, stringFlag } from './args.ts'
import type { CliIo } from './render.ts'

/**
 * CLI credential binding (decision D38, issue #198): the identity is never
 * trusted from `--identity` alone. The matching credential comes from
 * `--identity-credential` (alias `--credential`), the `ATLAS_IDENTITY_CREDENTIAL`
 * or `ATLAS_IDENTITY_TOKEN` environment variable, or a credential file named
 * by `--credential-file` / `ATLAS_IDENTITY_CREDENTIAL_FILE`.
 */
export function presentedCredential(parsed: ParsedArgs, io: CliIo): string | undefined {
  const direct = stringFlag(parsed, 'identity-credential') ?? stringFlag(parsed, 'credential')
  if (direct !== undefined) return direct
  const envValue =
    io.env.ATLAS_IDENTITY_CREDENTIAL ??
    io.env.ATLAS_IDENTITY_TOKEN ??
    io.env.ATLAS_OWNER_CREDENTIAL ??
    io.env.PORT_ATLAS_IDENTITY_CREDENTIAL
  if (envValue !== undefined && envValue.trim() !== '') return envValue.trim()
  const file =
    stringFlag(parsed, 'credential-file') ??
    io.env.ATLAS_IDENTITY_CREDENTIAL_FILE ??
    io.env.PORT_ATLAS_IDENTITY_CREDENTIAL_FILE
  if (file === undefined || file.trim() === '') return undefined
  const path = resolve(io.cwd, file.trim())
  try {
    const value = readFileSync(path, 'utf8').trim()
    return value === '' ? undefined : value
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.identityCredentialRequired,
      message: 'The identity credential file could not be read',
      why: `${path}: ${error instanceof Error ? error.message : String(error)}`,
      fix: 'Point --credential-file or ATLAS_IDENTITY_CREDENTIAL_FILE at the file holding the identity credential',
      preserved: 'nothing was changed: the command was refused before any write',
    })
  }
}

/** Authenticate the CLI identity with its presented credential. */
export function authenticateCliIdentity(input: {
  registryDir: string
  parsed: ParsedArgs
  io: CliIo
  store?: IdentityStore | undefined
}): ResolvedIdentity {
  const store = input.store ?? loadIdentityStore(input.registryDir)
  const requestedId = stringFlag(input.parsed, 'identity')
  return authenticateIdentity({
    registryDir: input.registryDir,
    ...(requestedId === undefined ? {} : { identityId: requestedId }),
    credential: presentedCredential(input.parsed, input.io),
    store,
  })
}

/** Verify an owner credential for identity administration or classification. */
export function requireOwnerCredential(input: {
  registryDir: string
  parsed: ParsedArgs
  io: CliIo
}): { store: IdentityStore; credential: string } {
  const store = loadIdentityStore(input.registryDir)
  const credential = presentedCredential(input.parsed, input.io)
  verifyOwnerCredential(store, credential)
  return { store, credential: credential ?? '' }
}

/** Verify a specific identity credential for a named holder (machine prove). */
export function verifyHolderCredential(input: {
  registryDir: string
  identityId: string
  parsed: ParsedArgs
  io: CliIo
  store?: IdentityStore | undefined
}): void {
  const store = input.store ?? loadIdentityStore(input.registryDir)
  verifyIdentityCredential({
    registryDir: input.registryDir,
    identityId: input.identityId,
    credential: presentedCredential(input.parsed, input.io),
    store,
  })
}
