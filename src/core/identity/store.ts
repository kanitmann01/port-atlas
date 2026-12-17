import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import {
  type GateRecord,
  gateRecordSchema,
  type IdentityKind,
  identityKindSchema,
} from '../../shared/contracts.ts'
import { ATLAS_CODES, AtlasError } from '../errors.ts'

/**
 * Identity and delegation store (decision D38, issue #198).
 *
 * `registry/identities.json` is tracked registry state. It names the five
 * identity kinds (owner, delegated-operator, agent, validation, verifier), the
 * workspace classification (production or validation), and explicit
 * delegation grants from the owner to a delegated operator with a scope,
 * validity window and evidence revision. A workspace with no store keeps the
 * local-first single-owner default: one implicit owner identity `owner`.
 *
 * Every gate write is authorized against this store by the actual identity
 * bound to the server session or CLI invocation, never by the free `by`
 * string. A free `by` that claims the owner's name from a non-owner identity
 * is refused as spoofing.
 */

export const IDENTITIES_FILE = 'identities.json'
export const ANNOTATIONS_FILE = 'event-annotations.json'
export const WORKSPACE_CLASSIFICATIONS = ['production', 'validation'] as const
export const workspaceClassificationSchema = z.enum(WORKSPACE_CLASSIFICATIONS)
export type WorkspaceClassification = z.infer<typeof workspaceClassificationSchema>

export const AUTHORITY_SCOPES = [
  'criteria.prepare',
  'criteria.disposition',
  'item.edit',
  'board.return',
  'proposal.review',
  'acceptance.author',
  'verification.run',
  'specification.approve',
  'criteria.approve',
  'exception.approve',
  'inapplicability.approve',
  'leanness.approve',
  'scope.reduce',
  'done.confirm',
  'scope.prepare',
  'scope.approve',
  'qualification.migrate',
  'absorption.record',
  'absorption.dispose',
] as const
export const authorityScopeSchema = z.enum(AUTHORITY_SCOPES)
export type AuthorityScope = z.infer<typeof authorityScopeSchema>

/** Scopes only the human owner (or an isolated validation simulation) may exercise. */
export const OWNER_ONLY_SCOPES: ReadonlySet<AuthorityScope> = new Set<AuthorityScope>([
  'specification.approve',
  'criteria.approve',
  'exception.approve',
  'inapplicability.approve',
  'leanness.approve',
  'scope.reduce',
  'done.confirm',
  'scope.approve',
  'qualification.migrate',
  'absorption.record',
  'absorption.dispose',
])

/** Scopes reserved for the verifier identity kind; an implementation agent never holds them. */
export const VERIFIER_ONLY_SCOPES: ReadonlySet<AuthorityScope> = new Set<AuthorityScope>([
  'acceptance.author',
  'verification.run',
])

/** Scopes a delegated operator may receive in a grant. */
export const DELEGABLE_SCOPES: readonly AuthorityScope[] = AUTHORITY_SCOPES.filter(
  (scope) => !OWNER_ONLY_SCOPES.has(scope) && !VERIFIER_ONLY_SCOPES.has(scope),
)

export const identityIdSchema = z
  .string()
  .min(1)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
    'Identity ids contain letters, digits, dots, hyphens and underscores',
  )

const credentialHashSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'A credential hash is a 64 character lowercase SHA-256 hex digest')

export const identityEntrySchema = z.strictObject({
  id: identityIdSchema,
  kind: identityKindSchema,
  displayName: z.string().min(1).optional(),
  /** SHA-256 of the identity credential; the plaintext is shown once and never stored. */
  credentialHash: credentialHashSchema.optional(),
  createdAt: z.iso.datetime({ offset: true }).optional(),
})
export type IdentityEntry = z.infer<typeof identityEntrySchema>

export const delegationGrantSchema = z
  .strictObject({
    id: identityIdSchema,
    from: identityIdSchema,
    to: identityIdSchema,
    scopes: z.array(authorityScopeSchema).min(1),
    validFrom: z.iso.datetime({ offset: true }),
    validUntil: z.iso.datetime({ offset: true }).optional(),
    /** The evidence revision the authority rests on, named in every record it covers. */
    evidenceRevision: z.string().min(1),
    reason: z.string().min(1).optional(),
    createdAt: z.iso.datetime({ offset: true }).optional(),
    revokedAt: z.iso.datetime({ offset: true }).optional(),
  })
  .superRefine((grant, ctx) => {
    for (const scope of grant.scopes) {
      if (OWNER_ONLY_SCOPES.has(scope)) {
        ctx.addIssue({
          code: 'custom',
          message: `Owner-only scope ${scope} cannot be granted to a delegated operator`,
          path: ['scopes'],
        })
      }
      if (VERIFIER_ONLY_SCOPES.has(scope)) {
        ctx.addIssue({
          code: 'custom',
          message: `Verifier-only scope ${scope} cannot be granted to a delegated operator`,
          path: ['scopes'],
        })
      }
    }
    if (grant.to === grant.from) {
      ctx.addIssue({
        code: 'custom',
        message: 'A delegation grant cannot delegate to its delegator',
        path: ['to'],
      })
    }
    if (
      grant.validUntil !== undefined &&
      Date.parse(grant.validUntil) < Date.parse(grant.validFrom)
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'validUntil must not precede validFrom',
        path: ['validUntil'],
      })
    }
  })
export type DelegationGrant = z.infer<typeof delegationGrantSchema>

export const identityStoreSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    workspaceClassification: workspaceClassificationSchema.default('production'),
    classificationUpdatedAt: z.iso.datetime({ offset: true }).optional(),
    classificationEvidence: z.string().min(1).optional(),
    ownerIdentityId: identityIdSchema.default('owner'),
    identities: z.array(identityEntrySchema).min(1),
    delegations: z.array(delegationGrantSchema),
  })
  .superRefine((store, ctx) => {
    const ids = new Set<string>()
    store.identities.forEach((identity, index) => {
      if (ids.has(identity.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate identity id ${identity.id}`,
          path: ['identities', index, 'id'],
        })
      }
      ids.add(identity.id)
    })
    const owners = store.identities.filter((identity) => identity.kind === 'owner')
    if (owners.length !== 1) {
      ctx.addIssue({
        code: 'custom',
        message: `Exactly one owner identity is required, found ${owners.length}`,
        path: ['identities'],
      })
    }
    const owner = store.identities.find((identity) => identity.id === store.ownerIdentityId)
    if (owner === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: `ownerIdentityId ${store.ownerIdentityId} is not in identities`,
        path: ['ownerIdentityId'],
      })
    } else if (owner.kind !== 'owner') {
      ctx.addIssue({
        code: 'custom',
        message: `ownerIdentityId ${store.ownerIdentityId} must have kind owner`,
        path: ['ownerIdentityId'],
      })
    }
    const grantIds = new Set<string>()
    store.delegations.forEach((grant, index) => {
      if (grantIds.has(grant.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate delegation grant id ${grant.id}`,
          path: ['delegations', index, 'id'],
        })
      }
      grantIds.add(grant.id)
      const from = store.identities.find((identity) => identity.id === grant.from)
      if (from === undefined) {
        ctx.addIssue({
          code: 'custom',
          message: `Delegation grant ${grant.id} names unknown delegator ${grant.from}`,
          path: ['delegations', index, 'from'],
        })
      } else if (from.kind !== 'owner') {
        ctx.addIssue({
          code: 'custom',
          message: `Delegation grant ${grant.id} must come from the owner identity`,
          path: ['delegations', index, 'from'],
        })
      }
      const to = store.identities.find((identity) => identity.id === grant.to)
      if (to === undefined) {
        ctx.addIssue({
          code: 'custom',
          message: `Delegation grant ${grant.id} names unknown delegate ${grant.to}`,
          path: ['delegations', index, 'to'],
        })
      } else if (to.kind !== 'delegated-operator') {
        ctx.addIssue({
          code: 'custom',
          message: `Delegation grant ${grant.id} must be given to a delegated-operator identity`,
          path: ['delegations', index, 'to'],
        })
      }
    })
  })
export type IdentityStore = z.infer<typeof identityStoreSchema>

/** The local-first single-owner default when no identities file exists. */
export function defaultIdentityStore(): IdentityStore {
  return {
    schemaVersion: 1,
    workspaceClassification: 'production',
    ownerIdentityId: 'owner',
    identities: [{ id: 'owner', kind: 'owner', displayName: 'Owner' }],
    delegations: [],
  }
}

export function identityStorePath(registryDir: string): string {
  return join(registryDir, IDENTITIES_FILE)
}

function storeInvalid(path: string, why: string): AtlasError {
  return new AtlasError({
    code: ATLAS_CODES.identityStoreInvalid,
    message: 'The identity store is not valid',
    why: `${path}: ${why}`,
    fix: 'Fix registry/identities.json, or run atlas identity to configure it again',
    preserved: 'nothing was changed: the identity store and registry were only read',
  })
}

/** Read and validate the identity store; an absent file is the owner default. */
export function loadIdentityStore(registryDir: string): IdentityStore {
  const path = identityStorePath(registryDir)
  if (!existsSync(path)) return defaultIdentityStore()
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw storeInvalid(path, error instanceof Error ? error.message : String(error))
  }
  const parsed = identityStoreSchema.safeParse(raw)
  if (!parsed.success) {
    throw storeInvalid(
      path,
      parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
    )
  }
  return parsed.data
}

/** Validate and write the identity store (tracked registry state). */
export function saveIdentityStore(registryDir: string, store: IdentityStore): IdentityStore {
  const parsed = identityStoreSchema.parse(store)
  mkdirSync(registryDir, { recursive: true })
  writeFileSync(identityStorePath(registryDir), `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
  return parsed
}

export function hashIdentityCredential(credential: string): string {
  return createHash('sha256').update(credential, 'utf8').digest('hex')
}

export function newIdentityCredential(): string {
  return randomBytes(24).toString('base64url')
}

export interface EnsureIdentityStoreResult {
  store: IdentityStore
  /** Plaintext owner credential, returned only when this call created it. */
  ownerCredential?: string
}

/**
 * Make sure the tracked identity store exists with a hashed credential for
 * the owner. An existing store with a hashed credential is returned as is,
 * so credentials are never rotated or revealed twice. Called by workspace
 * initialization and atlas serve to keep owner onboarding workable.
 */
export function ensureIdentityStore(
  registryDir: string,
  options: { now?: (() => Date) | undefined; evidence?: string | undefined } = {},
): EnsureIdentityStoreResult {
  const path = identityStorePath(registryDir)
  const now = (options.now ?? (() => new Date()))().toISOString()
  if (!existsSync(path)) {
    const credential = newIdentityCredential()
    const store = saveIdentityStore(registryDir, {
      ...defaultIdentityStore(),
      classificationUpdatedAt: now,
      classificationEvidence: options.evidence ?? 'initial production classification',
      identities: [
        {
          id: 'owner',
          kind: 'owner',
          displayName: 'Owner',
          credentialHash: hashIdentityCredential(credential),
          createdAt: now,
        },
      ],
    })
    return { store, ownerCredential: credential }
  }
  const store = loadIdentityStore(registryDir)
  const ownerIndex = store.identities.findIndex((entry) => entry.id === store.ownerIdentityId)
  const owner = store.identities[ownerIndex]
  let credential: string | undefined
  let identities = store.identities
  if (owner !== undefined && owner.credentialHash === undefined) {
    credential = newIdentityCredential()
    const hash = hashIdentityCredential(credential)
    identities = store.identities.map((entry, index) =>
      index === ownerIndex ? { ...entry, credentialHash: hash } : entry,
    )
  }
  const needsClassification =
    store.classificationUpdatedAt === undefined || store.classificationEvidence === undefined
  if (identities === store.identities && !needsClassification) return { store }
  const updated = saveIdentityStore(registryDir, {
    ...store,
    ...(needsClassification
      ? {
          classificationUpdatedAt: now,
          classificationEvidence:
            options.evidence ?? `existing ${store.workspaceClassification} classification adopted`,
        }
      : {}),
    identities,
  })
  return { store: updated, ...(credential === undefined ? {} : { ownerCredential: credential }) }
}

export function identityCredentialMatches(identity: IdentityEntry, credential: string): boolean {
  if (identity.credentialHash === undefined) return false
  const candidate = Buffer.from(hashIdentityCredential(credential), 'hex')
  const expected = Buffer.from(identity.credentialHash, 'hex')
  return candidate.length === expected.length && timingSafeEqual(candidate, expected)
}

/** Verify one identity's credential; a missing or wrong credential is refused coded. */
export function verifyIdentityCredential(input: {
  registryDir: string
  identityId?: string | undefined
  credential?: string | undefined
  store?: IdentityStore | undefined
}): IdentityEntry {
  const store = input.store ?? loadIdentityStore(input.registryDir)
  const identityId =
    input.identityId === undefined || input.identityId.trim() === ''
      ? store.ownerIdentityId
      : input.identityId.trim()
  const identity = store.identities.find((candidate) => candidate.id === identityId)
  if (identity === undefined) {
    throw refusal(
      ATLAS_CODES.identityUnknown,
      `Unknown identity ${identityId}`,
      `registry/${IDENTITIES_FILE} lists no identity ${identityId}`,
      'Use a configured identity id, or initialize the workspace with atlas init',
    )
  }
  if (input.credential === undefined || input.credential.trim() === '') {
    throw refusal(
      ATLAS_CODES.identityCredentialRequired,
      `Identity ${identityId} requires its credential`,
      `no credential was presented for ${identityId}; an identity id alone never binds an action`,
      'Present the identity credential with --identity-credential, ATLAS_IDENTITY_CREDENTIAL, or a stored credential file',
    )
  }
  if (identity.credentialHash === undefined) {
    throw refusal(
      ATLAS_CODES.identityCredentialInvalid,
      `Identity ${identityId} has no credential configured`,
      `registry/${IDENTITIES_FILE} has no credential hash for ${identityId}`,
      'Run atlas init or atlas serve to issue the owner credential for this workspace once',
    )
  }
  if (!identityCredentialMatches(identity, input.credential)) {
    throw refusal(
      ATLAS_CODES.identityCredentialInvalid,
      `The credential for identity ${identityId} is not valid`,
      'the presented credential does not match the stored credential hash',
      'Use the credential shown when the identity was created; an identity cannot claim another identity credential',
    )
  }
  return identity
}

/** Verify that a presented credential authenticates the workspace owner. */
export function verifyOwnerCredential(store: IdentityStore, credential?: string): IdentityEntry {
  const owner = store.identities.find((entry) => entry.id === store.ownerIdentityId)
  if (owner === undefined) {
    throw storeInvalid('identities', `the owner identity ${store.ownerIdentityId} is missing`)
  }
  if (credential === undefined || credential.trim() === '') {
    throw refusal(
      ATLAS_CODES.identityCredentialRequired,
      'The owner credential is required for this action',
      'identity administration and workspace classification are owner-only authenticated actions',
      'Present the owner credential with --identity-credential, ATLAS_IDENTITY_CREDENTIAL, or ATLAS_IDENTITY_CREDENTIAL_FILE',
    )
  }
  if (!identityCredentialMatches(owner, credential)) {
    const other = store.identities.find(
      (entry) => entry.id !== store.ownerIdentityId && identityCredentialMatches(entry, credential),
    )
    if (other !== undefined) {
      throw refusal(
        ATLAS_CODES.identityOwnerRequired,
        `Identity ${other.id} (${other.kind}) cannot administer identities or classify the workspace`,
        `the presented credential belongs to ${other.id}, not the owner identity ${store.ownerIdentityId}`,
        'Have the human owner authenticate with the owner credential',
      )
    }
    throw refusal(
      ATLAS_CODES.identityCredentialInvalid,
      'The owner credential is not valid',
      'the presented credential does not match the stored owner credential hash',
      'Use the owner credential shown when the workspace was initialized or when serve started',
    )
  }
  return owner
}

/** Authenticate an identity by credential and return the resolved identity. */
export function authenticateIdentity(input: {
  registryDir: string
  identityId?: string | undefined
  credential?: string | undefined
  store?: IdentityStore | undefined
}): ResolvedIdentity {
  const store = input.store ?? loadIdentityStore(input.registryDir)
  const entry = verifyIdentityCredential({ ...input, store })
  return {
    id: entry.id,
    kind: entry.kind,
    ...(entry.displayName === undefined ? {} : { displayName: entry.displayName }),
    workspaceClassification: store.workspaceClassification,
  }
}

export interface AddIdentityInput {
  registryDir: string
  /** Owner credential authenticating the identity administration action. */
  credential: string
  id: string
  kind: IdentityKind
  displayName?: string | undefined
  now?: (() => Date) | undefined
}

export interface AddedIdentity extends IdentityEntry {
  /** Plaintext credential shown once; only its hash is stored in the identity store. */
  credential: string
}

/** Add one identity to the store; an existing identical id is refused, not overwritten. */
export function addIdentity(input: AddIdentityInput): AddedIdentity {
  const store = loadIdentityStore(input.registryDir)
  verifyOwnerCredential(store, input.credential)
  const credential = newIdentityCredential()
  const entry = identityEntrySchema.parse({
    id: input.id,
    kind: input.kind,
    ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
    credentialHash: hashIdentityCredential(credential),
    createdAt: (input.now ?? (() => new Date()))().toISOString(),
  })
  if (store.identities.some((identity) => identity.id === entry.id)) {
    throw new AtlasError({
      code: ATLAS_CODES.identityInvalid,
      message: `Identity ${entry.id} already exists`,
      why: `registry/${IDENTITIES_FILE} already records identity ${entry.id}`,
      fix: 'Use a different identity id, or edit the existing identity deliberately',
      preserved: 'the identity store is unchanged',
    })
  }
  saveIdentityStore(input.registryDir, {
    ...store,
    identities: [...store.identities, entry],
  })
  return { ...entry, credential }
}

export interface GrantDelegationInput {
  registryDir: string
  /** Owner credential authenticating the delegation grant. */
  credential: string
  id?: string | undefined
  to: string
  scopes: readonly AuthorityScope[]
  validFrom?: string | undefined
  validUntil?: string | undefined
  evidenceRevision: string
  reason?: string | undefined
  now?: (() => Date) | undefined
}

/** Record an explicit owner delegation grant for a delegated-operator identity. */
export function grantDelegation(input: GrantDelegationInput): DelegationGrant {
  const store = loadIdentityStore(input.registryDir)
  verifyOwnerCredential(store, input.credential)
  const owner = store.identities.find((identity) => identity.id === store.ownerIdentityId)
  if (owner === undefined) {
    throw storeInvalid(identityStorePath(input.registryDir), 'the owner identity is missing')
  }
  const ownerOnly = input.scopes.filter((scope) => OWNER_ONLY_SCOPES.has(scope))
  if (ownerOnly.length > 0) {
    throw new AtlasError({
      code: ATLAS_CODES.identityInvalid,
      message: `Owner-only scope(s) cannot be delegated: ${ownerOnly.join(', ')}`,
      why: 'final owner gates (criteria approval, specification approval, business exceptions, leanness waiver, scope reduction and completion) cannot be granted to a delegated operator',
      fix: 'Grant only preparative scopes such as criteria.prepare, criteria.disposition, item.edit, board.return, proposal.review or scope.prepare',
      preserved: 'the identity store is unchanged',
    })
  }
  const verifierOnly = input.scopes.filter((scope) => VERIFIER_ONLY_SCOPES.has(scope))
  if (verifierOnly.length > 0) {
    throw new AtlasError({
      code: ATLAS_CODES.identityInvalid,
      message: `Verifier-only scope(s) cannot be delegated: ${verifierOnly.join(', ')}`,
      why: 'acceptance suite authoring and independent verification belong to a verifier identity, never to an implementation agent or delegated operator',
      fix: 'Add a verifier identity with atlas identity add --kind verifier and act with that verifier credential',
      preserved: 'the identity store is unchanged',
    })
  }
  const now = (input.now ?? (() => new Date()))().toISOString()
  const sequence = store.delegations.length + 1
  const id = input.id ?? `DG-${String(sequence).padStart(3, '0')}`
  const parsedGrant = delegationGrantSchema.safeParse({
    id,
    from: owner.id,
    to: input.to,
    scopes: [...new Set(input.scopes)],
    validFrom: input.validFrom ?? now,
    ...(input.validUntil === undefined ? {} : { validUntil: input.validUntil }),
    evidenceRevision: input.evidenceRevision,
    ...(input.reason === undefined ? {} : { reason: input.reason }),
    createdAt: now,
  })
  if (!parsedGrant.success) {
    throw new AtlasError({
      code: ATLAS_CODES.identityInvalid,
      message: `Delegation grant ${id} is not valid`,
      why: parsedGrant.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; '),
      fix: 'Check the grant scope, validity window and evidence revision, then retry',
      preserved: 'the identity store is unchanged',
    })
  }
  const grant = parsedGrant.data
  if (store.delegations.some((candidate) => candidate.id === grant.id)) {
    throw new AtlasError({
      code: ATLAS_CODES.identityInvalid,
      message: `Delegation grant ${grant.id} already exists`,
      why: `registry/${IDENTITIES_FILE} already records grant ${grant.id}`,
      fix: 'Pass a new grant id or revoke the existing grant first',
      preserved: 'the identity store is unchanged',
    })
  }
  const to = store.identities.find((identity) => identity.id === grant.to)
  if (to === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.identityUnknown,
      message: `Unknown identity ${grant.to}`,
      why: `registry/${IDENTITIES_FILE} lists no identity ${grant.to}`,
      fix: 'Add the delegated-operator identity first, then grant its authority',
      preserved: 'the identity store is unchanged',
    })
  }
  if (to.kind !== 'delegated-operator') {
    throw new AtlasError({
      code: ATLAS_CODES.identityInvalid,
      message: `Identity ${grant.to} is not a delegated operator`,
      why: `identity ${grant.to} has kind ${to.kind}; only delegated-operator identities can receive delegation grants`,
      fix: 'Add a delegated-operator identity for the delegate, then grant it explicitly',
      preserved: 'the identity store is unchanged',
    })
  }
  saveIdentityStore(input.registryDir, {
    ...store,
    delegations: [...store.delegations, grant],
  })
  return grant
}

/** Revoke one grant by id; the owner credential authorizes it. */
export function revokeDelegation(
  registryDir: string,
  id: string,
  credential: string,
  now?: Date,
): DelegationGrant {
  const store = loadIdentityStore(registryDir)
  verifyOwnerCredential(store, credential)
  const index = store.delegations.findIndex((grant) => grant.id === id)
  if (index < 0) {
    throw new AtlasError({
      code: ATLAS_CODES.identityUnknown,
      message: `Unknown delegation grant ${id}`,
      why: `registry/${IDENTITIES_FILE} records no grant ${id}`,
      fix: 'List the grants with atlas identity list, then revoke one of them',
      preserved: 'the identity store is unchanged',
    })
  }
  const existing = store.delegations[index] as DelegationGrant
  if (existing.revokedAt !== undefined) return existing
  const revoked = { ...existing, revokedAt: (now ?? new Date()).toISOString() }
  const delegations = store.delegations.map((grant, candidate) =>
    candidate === index ? revoked : grant,
  )
  saveIdentityStore(registryDir, { ...store, delegations })
  return revoked
}

/** Classify the workspace for validation simulation or production work (D42, owner-only). */
export function setWorkspaceClassification(
  registryDir: string,
  classification: WorkspaceClassification,
  credential?: string,
  options: { evidence?: string | undefined; now?: Date | undefined } = {},
): IdentityStore {
  const store = loadIdentityStore(registryDir)
  verifyOwnerCredential(store, credential)
  const at = (options.now ?? new Date()).toISOString()
  return saveIdentityStore(registryDir, {
    ...store,
    workspaceClassification: classification,
    classificationUpdatedAt: at,
    classificationEvidence:
      options.evidence ?? `owner classified workspace ${classification} at ${at}`,
  })
}

export interface ResolvedIdentity {
  id: string
  kind: IdentityKind
  displayName?: string | undefined
  workspaceClassification: WorkspaceClassification
}

/** Resolve an identity id (default: the owner) against the store. */
export function resolveIdentity(
  registryDir: string,
  requestedId?: string | undefined,
  store?: IdentityStore,
): ResolvedIdentity {
  const current = store ?? loadIdentityStore(registryDir)
  const id =
    requestedId === undefined || requestedId.trim() === '' ? current.ownerIdentityId : requestedId
  const identity = current.identities.find((candidate) => candidate.id === id)
  if (identity === undefined) {
    throw new AtlasError({
      code: ATLAS_CODES.identityUnknown,
      message: `Unknown identity ${id}`,
      why: `registry/${IDENTITIES_FILE} lists no identity ${id}`,
      fix: 'Use a configured identity id (atlas identity list shows them), or add it first',
      preserved: 'nothing was changed: the request was refused before any write',
    })
  }
  return {
    id: identity.id,
    kind: identity.kind,
    ...(identity.displayName === undefined ? {} : { displayName: identity.displayName }),
    workspaceClassification: current.workspaceClassification,
  }
}

export interface Authorization {
  identityId: string
  identityKind: IdentityKind
  delegatedAuthority: string | null
  evidenceRevision: string | null
  validationOnly: boolean
  workspaceClassification: WorkspaceClassification
  classificationAt?: string | undefined
  classificationEvidence?: string | undefined
}

function classificationFields(store: IdentityStore): {
  classificationAt?: string
  classificationEvidence?: string
} {
  return {
    ...(store.classificationUpdatedAt === undefined
      ? {}
      : { classificationAt: store.classificationUpdatedAt }),
    ...(store.classificationEvidence === undefined
      ? {}
      : { classificationEvidence: store.classificationEvidence }),
  }
}

function refusal(code: string, message: string, why: string, fix: string): AtlasError {
  return new AtlasError({
    code,
    message,
    why,
    fix,
    preserved: 'nothing was changed: the action was refused before any write',
  })
}

function ownerNames(store: IdentityStore): string[] {
  const owner = store.identities.find((identity) => identity.id === store.ownerIdentityId)
  return [
    'owner',
    store.ownerIdentityId.toLowerCase(),
    ...(owner?.displayName === undefined ? [] : [owner.displayName.toLowerCase()]),
  ]
}

/** True when a free `by` value claims to be the human owner. */
export function claimsOwner(store: IdentityStore, by: string | undefined): boolean {
  if (by === undefined) return false
  const claimed = by.trim().toLowerCase()
  if (claimed === '') return false
  if (ownerNames(store).includes(claimed)) return true
  const owner = store.identities.find((identity) => identity.id === store.ownerIdentityId)
  return owner !== undefined && claimed === owner.id.toLowerCase()
}

/**
 * Authorize one action for the actual initiating identity. Delegated
 * operators need an active explicit grant covering the scope and can never
 * exercise owner-only final ratification. Agents are denied every approval
 * and preparation scope; validation identities run only in a
 * validation-classified workspace and are always marked validation-only.
 */
export function authorizeAction(input: {
  registryDir: string
  identity: string | ResolvedIdentity
  action: AuthorityScope
  by?: string | undefined
  now?: Date | undefined
  store?: IdentityStore | undefined
}): Authorization {
  const store = input.store ?? loadIdentityStore(input.registryDir)
  const identityId = typeof input.identity === 'string' ? input.identity : input.identity.id
  const identity = resolveIdentity(input.registryDir, identityId, store)
  const now = input.now ?? new Date()
  const isValidationSimulation =
    identity.kind === 'validation' && store.workspaceClassification === 'validation'
  if (claimsOwner(store, input.by) && identity.kind !== 'owner' && !isValidationSimulation) {
    throw refusal(
      ATLAS_CODES.identitySpoofRefused,
      `Identity ${identity.id} (${identity.kind}) cannot act as the owner`,
      `the free by value "${input.by ?? ''}" claims the owner, but the bound identity is ${identity.id} (${identity.kind})`,
      'Bind the owner session or configured owner identity for owner actions; delegated and agent identities record their own id',
    )
  }
  if (VERIFIER_ONLY_SCOPES.has(input.action)) {
    if (identity.kind !== 'verifier') {
      throw refusal(
        ATLAS_CODES.verifierRequired,
        `Action ${input.action} requires a verifier identity, not ${identity.id} (${identity.kind})`,
        `the action ${input.action} belongs to the distinct verifier role; implementation agents, delegated operators and the owner cannot act as verifier or manufacture independent verification`,
        'Add a verifier identity (atlas identity add --kind verifier) and act with its credential',
      )
    }
    if (store.workspaceClassification === 'validation') {
      throw refusal(
        ATLAS_CODES.validationWorkspaceRequired,
        `Verifier identity ${identity.id} cannot run production acceptance verification in a validation-classified workspace`,
        `this workspace is classified ${store.workspaceClassification}; independent acceptance evidence is production evidence and validation simulation never qualifies`,
        'Classify the workspace production, or use validation identities for simulated workflow checks only',
      )
    }
    return {
      identityId: identity.id,
      identityKind: identity.kind,
      delegatedAuthority: null,
      evidenceRevision: null,
      validationOnly: false,
      workspaceClassification: store.workspaceClassification,
      ...classificationFields(store),
    }
  }
  if (identity.kind === 'verifier') {
    throw refusal(
      ATLAS_CODES.identityDenied,
      `Verifier identity ${identity.id} cannot ${input.action}`,
      'the verifier role owns acceptance authoring and independent verification only; it never edits implementation code, porting work, return proof or ratify gates',
      'Act with the implementation agent identity for porting and proving, or the owner identity for owner gates',
    )
  }
  if (identity.kind === 'validation') {
    if (store.workspaceClassification !== 'validation') {
      throw refusal(
        ATLAS_CODES.validationWorkspaceRequired,
        `Validation identity ${identity.id} cannot act in a production workspace`,
        `this workspace is classified ${store.workspaceClassification}; validation identities run only in a validation-classified workspace`,
        'Classify the workspace validation with atlas identity classify --workspace validation for simulated workflows, or act with an owner identity',
      )
    }
    return {
      identityId: identity.id,
      identityKind: identity.kind,
      delegatedAuthority: null,
      evidenceRevision: null,
      validationOnly: true,
      workspaceClassification: store.workspaceClassification,
      ...classificationFields(store),
    }
  }
  if (identity.kind === 'owner') {
    return {
      identityId: identity.id,
      identityKind: identity.kind,
      delegatedAuthority: null,
      evidenceRevision: null,
      validationOnly: false,
      workspaceClassification: store.workspaceClassification,
      ...classificationFields(store),
    }
  }
  if (identity.kind === 'agent') {
    if (input.action === 'board.return') {
      return {
        identityId: identity.id,
        identityKind: identity.kind,
        delegatedAuthority: null,
        evidenceRevision: null,
        validationOnly: false,
        workspaceClassification: store.workspaceClassification,
        ...classificationFields(store),
      }
    }
    throw refusal(
      ATLAS_CODES.identityDenied,
      `Agent identity ${identity.id} cannot ${input.action}`,
      `agents may return proof held under a job sheet; approvals, preparation scopes, criteria gates and review decisions belong to the owner or an explicitly delegated operator`,
      'Act with the owner identity for owner gates, or grant a delegated-operator identity the needed preparation scope',
    )
  }
  // delegated-operator
  if (OWNER_ONLY_SCOPES.has(input.action)) {
    throw refusal(
      ATLAS_CODES.identityOwnerRequired,
      `Delegated operator ${identity.id} cannot ${input.action}; owner ratification is required`,
      `the action ${input.action} is a final owner gate (business exceptions, leanness waiver, scope reduction or completion) and cannot be delegated`,
      'Have the human owner ratify this action with the owner identity or owner session',
    )
  }
  const matches = store.delegations.filter(
    (grant) => grant.to === identity.id && grant.from === store.ownerIdentityId,
  )
  const covering = matches.filter((grant) => grant.scopes.includes(input.action))
  const active = covering.find((grant) => {
    if (grant.revokedAt !== undefined) return false
    if (Date.parse(grant.validFrom) > now.getTime()) return false
    if (grant.validUntil !== undefined && Date.parse(grant.validUntil) < now.getTime()) return false
    return true
  })
  if (active === undefined) {
    const expired = covering.some(
      (grant) =>
        grant.revokedAt !== undefined || Date.parse(grant.validUntil ?? '') < now.getTime(),
    )
    throw refusal(
      ATLAS_CODES.identityDelegationRequired,
      `Delegated operator ${identity.id} has no active authority for ${input.action}`,
      expired
        ? `the grant covering ${input.action} is expired or revoked`
        : `no explicit owner grant gives ${identity.id} the scope ${input.action}`,
      `Grant the scope explicitly with atlas identity grant --to ${identity.id} --scope ${input.action} --evidence-revision <rev>, or have the owner act`,
    )
  }
  return {
    identityId: identity.id,
    identityKind: identity.kind,
    delegatedAuthority: active.id,
    evidenceRevision: active.evidenceRevision,
    validationOnly: false,
    workspaceClassification: store.workspaceClassification,
    ...classificationFields(store),
  }
}

/**
 * Refuse a configured verifier identity from acting as an implementation
 * actor (porting assignment holder, prove holder, promote holder). An actor
 * not present in the identity store keeps the legacy unnamed-agent path.
 */
export function assertNotVerifierIdentity(input: {
  registryDir: string
  identityId: string
  subject: string
}): void {
  const store = loadIdentityStore(input.registryDir)
  const entry = store.identities.find((identity) => identity.id === input.identityId)
  if (entry?.kind !== 'verifier') return
  throw refusal(
    ATLAS_CODES.verifierCannotImplement,
    `Verifier identity ${entry.id} cannot ${input.subject}`,
    'the verifier role is separate from implementation-agent porting and proving; it must not edit or hold production implementation work',
    'Assign and act with an implementation agent identity for porting and proving, and keep the verifier identity for acceptance suites and verification',
  )
}

/** Build the stored gate attribution record from an authorization. */
export function gateRecordFor(
  authorization: Authorization,
  input: {
    at: string
    decision: string
    action?: string | undefined
    criteriaRevision?: number | undefined
    evidenceRevision?: string | undefined
  },
): GateRecord {
  const evidenceRevision = input.evidenceRevision ?? authorization.evidenceRevision ?? undefined
  return gateRecordSchema.parse({
    identityId: authorization.identityId,
    identityKind: authorization.identityKind,
    ...(authorization.delegatedAuthority === null
      ? {}
      : { delegatedAuthority: authorization.delegatedAuthority }),
    ...(authorization.validationOnly ? { validationOnly: true } : {}),
    at: input.at,
    ...(evidenceRevision === undefined ? {} : { evidenceRevision }),
    ...(input.action === undefined ? {} : { action: input.action }),
    ...(input.criteriaRevision === undefined ? {} : { criteriaRevision: input.criteriaRevision }),
    decision: input.decision,
    workspaceClassification: authorization.workspaceClassification,
    ...(authorization.classificationAt === undefined
      ? {}
      : { classificationAt: authorization.classificationAt }),
    ...(authorization.classificationEvidence === undefined
      ? {}
      : { classificationEvidence: authorization.classificationEvidence }),
  })
}

export {
  gateRecordIsValidationOnly,
  gateRecordRefusalReason,
} from '../../shared/gate-authority.ts'

/** Event-log metadata fields that bind the actual identity to a write. */
export function eventIdentityFields(
  authorization: Authorization,
  input: {
    actor?: string | undefined
    decision?: string | undefined
    criteriaRevision?: number | undefined
  } = {},
): {
  actor: string
  identityId: string
  identityKind: IdentityKind
  delegatedAuthority?: string
  evidenceRevision?: string
  validationOnly?: boolean
  criteriaRevision?: number
  decision?: string
  workspaceClassification: WorkspaceClassification
  classificationAt?: string
  classificationEvidence?: string
} {
  const evidenceRevision = authorization.evidenceRevision
  return {
    actor: input.actor ?? authorization.identityId,
    identityId: authorization.identityId,
    identityKind: authorization.identityKind,
    ...(authorization.delegatedAuthority === null
      ? {}
      : { delegatedAuthority: authorization.delegatedAuthority }),
    ...(evidenceRevision === null ? {} : { evidenceRevision }),
    ...(authorization.validationOnly ? { validationOnly: true } : {}),
    ...(input.criteriaRevision === undefined ? {} : { criteriaRevision: input.criteriaRevision }),
    ...(input.decision === undefined ? {} : { decision: input.decision }),
    workspaceClassification: authorization.workspaceClassification,
    ...(authorization.classificationAt === undefined
      ? {}
      : { classificationAt: authorization.classificationAt }),
    ...(authorization.classificationEvidence === undefined
      ? {}
      : { classificationEvidence: authorization.classificationEvidence }),
  }
}

/** Known historical proxy actor names: recorded agents or operator proxies, never the owner. */
export const KNOWN_PROXY_ACTOR_PATTERN = /(^|[-_.])proxy$|^mig2-operator-proxy$|^opencode-/i

export function isKnownProxyActor(value: string): boolean {
  return KNOWN_PROXY_ACTOR_PATTERN.test(value.trim())
}

export interface EventAnnotation {
  kind: 'proxy-action' | 'recorded'
  message: string
  derived: boolean
  proxyActors?: string[]
  recordedActor?: string
}

export interface EventAnnotationRule {
  id?: string | undefined
  match: {
    kind?: string | undefined
    subjectId?: string | undefined
    actor?: string | undefined
    time?: string | undefined
    index?: number | undefined
  }
  kind?: EventAnnotation['kind'] | undefined
  message: string
  by?: string | undefined
  createdAt?: string | undefined
}

export const eventAnnotationRuleSchema = z.strictObject({
  id: z.string().min(1).optional(),
  match: z
    .strictObject({
      kind: z.string().min(1).optional(),
      subjectId: z.string().min(1).optional(),
      actor: z.string().min(1).optional(),
      time: z.iso.datetime({ offset: true }).optional(),
      index: z.number().int().nonnegative().optional(),
    })
    .strict(),
  kind: z.enum(['proxy-action', 'recorded']).optional(),
  message: z.string().min(1),
  by: z.string().min(1).optional(),
  createdAt: z.iso.datetime({ offset: true }).optional(),
})
export type EventAnnotationRuleParsed = z.infer<typeof eventAnnotationRuleSchema>

export const eventAnnotationsRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  annotations: z.array(eventAnnotationRuleSchema),
})
export type EventAnnotationsRecord = z.infer<typeof eventAnnotationsRecordSchema>

/** Optional separate annotation file; absent means derived annotations only. */
export function loadEventAnnotations(registryDir: string): EventAnnotationRuleParsed[] {
  const path = join(registryDir, ANNOTATIONS_FILE)
  if (!existsSync(path)) return []
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new AtlasError({
      code: ATLAS_CODES.identityAnnotationInvalid,
      message: 'The event annotation file is not valid',
      why: `${path}: ${error instanceof Error ? error.message : String(error)}`,
      fix: 'Fix registry/event-annotations.json; the event log itself is never edited',
      preserved: 'nothing was changed: the event log is untouched',
    })
  }
  const parsed = eventAnnotationsRecordSchema.safeParse(raw)
  if (!parsed.success) {
    throw new AtlasError({
      code: ATLAS_CODES.identityAnnotationInvalid,
      message: 'The event annotation file is not valid',
      why: `${path}: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')}`,
      fix: 'Fix registry/event-annotations.json; the event log itself is never edited',
      preserved: 'nothing was changed: the event log is untouched',
    })
  }
  return parsed.data.annotations
}

function stringValues(value: unknown, key: string, found: string[]): void {
  if (Array.isArray(value)) {
    for (const entry of value) stringValues(entry, key, found)
    return
  }
  if (typeof value === 'object' && value !== null) {
    for (const [entryKey, entry] of Object.entries(value)) {
      if (
        (entryKey === key ||
          (key === 'by' &&
            (entryKey === 'by' ||
              entryKey === 'decidedBy' ||
              entryKey === 'approver' ||
              entryKey === 'breachApprover'))) &&
        typeof entry === 'string'
      ) {
        found.push(entry)
      } else {
        stringValues(entry, key, found)
      }
    }
  }
}

/** Evidence actor values an event record carries (actor and any by-like field). */
export function evidenceActorsOf(event: {
  actor?: string | undefined
  after?: unknown
  before?: unknown
}): string[] {
  const found: string[] = []
  if (typeof event.actor === 'string') found.push(event.actor)
  stringValues(event.after, 'by', found)
  stringValues(event.before, 'by', found)
  return [...new Set(found)]
}

function matchesRule(
  rule: EventAnnotationRuleParsed,
  event: { kind: string; subjectId: string; actor: string; time: string },
  index: number,
): boolean {
  if (rule.match.index !== undefined && rule.match.index !== index) return false
  if (rule.match.kind !== undefined && rule.match.kind !== event.kind) return false
  if (rule.match.subjectId !== undefined && rule.match.subjectId !== event.subjectId) return false
  if (rule.match.actor !== undefined && rule.match.actor !== event.actor) return false
  if (rule.match.time !== undefined && rule.match.time !== event.time) return false
  return true
}

function containsGateRecord(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((entry) => containsGateRecord(entry))
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).some(
      ([key, entry]) => key === 'gateRecord' || containsGateRecord(entry),
    )
  }
  return false
}

/**
 * Annotate one event non-destructively: derived proxy-action annotations from
 * disclosed proxy actors and evidence `by` values (legacy events only, never
 * events that carry identityId or gateRecord attribution), plus any separately
 * stored annotation rules matching the event. Old log lines are never rewritten.
 */
export function annotateEvent(
  event: {
    kind: string
    subjectId: string
    actor: string
    time: string
    after?: unknown
    before?: unknown
    identityId?: string | undefined
  },
  index: number,
  rules: readonly EventAnnotationRuleParsed[],
  store?: IdentityStore,
): EventAnnotation[] {
  const annotations: EventAnnotation[] = []
  const legacy =
    event.identityId === undefined &&
    !containsGateRecord(event.after) &&
    !containsGateRecord(event.before)
  const actors = legacy ? evidenceActorsOf(event) : []
  const proxyActors = actors.filter((actor) => isKnownProxyActor(actor))
  const ownerName = store?.ownerIdentityId ?? 'owner'
  if (legacy && proxyActors.length > 0) {
    const actorIsOwnerClaim = event.actor === 'owner' || event.actor === ownerName
    annotations.push({
      kind: 'proxy-action',
      derived: true,
      proxyActors,
      recordedActor: event.actor,
      message: actorIsOwnerClaim
        ? `Historical proxy action: the event actor was recorded as ${event.actor}, but its evidence names proxy actor ${proxyActors.join(', ')}; it is not human owner ratification.`
        : `Historical proxy action by ${proxyActors.join(', ')}; it is not human owner ratification.`,
    })
  }
  if (legacy && isKnownProxyActor(event.actor) && proxyActors.length === 0) {
    annotations.push({
      kind: 'proxy-action',
      derived: true,
      proxyActors: [event.actor],
      recordedActor: event.actor,
      message: `Historical proxy action by ${event.actor}; it is not human owner ratification.`,
    })
  }
  for (const rule of rules) {
    if (!matchesRule(rule, event, index)) continue
    annotations.push({
      kind: rule.kind ?? 'recorded',
      derived: false,
      message: rule.message,
    })
  }
  return annotations
}
