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
 * `registry/identities.json` is tracked registry state. It names the four
 * identity kinds (owner, delegated-operator, agent, validation), the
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
  'criteria.approve',
  'exception.approve',
  'leanness.approve',
  'scope.reduce',
  'done.confirm',
] as const
export const authorityScopeSchema = z.enum(AUTHORITY_SCOPES)
export type AuthorityScope = z.infer<typeof authorityScopeSchema>

/** Scopes only the human owner (or an isolated validation simulation) may exercise. */
export const OWNER_ONLY_SCOPES: ReadonlySet<AuthorityScope> = new Set<AuthorityScope>([
  'criteria.approve',
  'exception.approve',
  'leanness.approve',
  'scope.reduce',
  'done.confirm',
])

/** Scopes a delegated operator may receive in a grant. */
export const DELEGABLE_SCOPES: readonly AuthorityScope[] = AUTHORITY_SCOPES.filter(
  (scope) => !OWNER_ONLY_SCOPES.has(scope),
)

export const identityIdSchema = z
  .string()
  .min(1)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
    'Identity ids contain letters, digits, dots, hyphens and underscores',
  )

export const identityEntrySchema = z.strictObject({
  id: identityIdSchema,
  kind: identityKindSchema,
  displayName: z.string().min(1).optional(),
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

export interface AddIdentityInput {
  registryDir: string
  id: string
  kind: IdentityKind
  displayName?: string | undefined
  now?: (() => Date) | undefined
}

/** Add one identity to the store; an existing identical id is refused, not overwritten. */
export function addIdentity(input: AddIdentityInput): IdentityEntry {
  const store = loadIdentityStore(input.registryDir)
  const entry = identityEntrySchema.parse({
    id: input.id,
    kind: input.kind,
    ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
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
  return entry
}

export interface GrantDelegationInput {
  registryDir: string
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
  const owner = store.identities.find((identity) => identity.id === store.ownerIdentityId)
  if (owner === undefined) {
    throw storeInvalid(identityStorePath(input.registryDir), 'the owner identity is missing')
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

/** Revoke one grant by id; the record stays in the store with revokedAt set. */
export function revokeDelegation(registryDir: string, id: string, now?: Date): DelegationGrant {
  const store = loadIdentityStore(registryDir)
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

/** Classify the workspace for validation simulation or production work (D42). */
export function setWorkspaceClassification(
  registryDir: string,
  classification: WorkspaceClassification,
): IdentityStore {
  const store = loadIdentityStore(registryDir)
  return saveIdentityStore(registryDir, { ...store, workspaceClassification: classification })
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
      }
    }
    throw refusal(
      ATLAS_CODES.identityDenied,
      `Agent identity ${identity.id} cannot ${input.action}`,
      `agents may return proof held under a job sheet; approvals, criteria gates and review decisions belong to the owner or an explicitly delegated operator`,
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
  }
}

/** Build the stored gate attribution record from an authorization. */
export function gateRecordFor(
  authorization: Authorization,
  input: {
    at: string
    decision: string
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
    ...(input.criteriaRevision === undefined ? {} : { criteriaRevision: input.criteriaRevision }),
    decision: input.decision,
  })
}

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

/**
 * Annotate one event non-destructively: derived proxy-action annotations from
 * disclosed proxy actors and evidence `by` values, plus any separately stored
 * annotation rules matching the event. Old log lines are never rewritten.
 */
export function annotateEvent(
  event: { kind: string; subjectId: string; actor: string; time: string; after?: unknown },
  index: number,
  rules: readonly EventAnnotationRuleParsed[],
  store?: IdentityStore,
): EventAnnotation[] {
  const annotations: EventAnnotation[] = []
  const actors = evidenceActorsOf(event)
  const proxyActors = actors.filter((actor) => isKnownProxyActor(actor))
  const ownerName = store?.ownerIdentityId ?? 'owner'
  if (proxyActors.length > 0) {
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
  if (isKnownProxyActor(event.actor) && proxyActors.length === 0) {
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
