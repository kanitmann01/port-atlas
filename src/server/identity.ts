import type { Context } from 'hono'
import { AtlasError } from '../core/errors.ts'
import {
  type AuthorityScope,
  type Authorization,
  authenticateIdentity,
  authorizeAction,
  loadIdentityStore,
  type ResolvedIdentity,
  resolveIdentity,
} from '../core/identity/store.ts'
import type { IdentityKind } from '../shared/contracts.ts'
import type { ResourceContext } from './context.ts'
import { failWithCode } from './security.ts'

/**
 * Server-side identity binding (decision D38, issue #198). The one-time
 * serve handshake binds the session to the owner (owner console onboarding);
 * POST /api/session/identity switches the session only with the target
 * identity credential. A request may override the identity only when it
 * presents BOTH `x-atlas-identity` and the matching
 * `x-atlas-identity-credential` (or token) header; a bare identity header is
 * refused, so no client-supplied id can claim the owner.
 */
export function requestIdentity(c: Context, context: ResourceContext): ResolvedIdentity {
  const store = loadIdentityStore(context.workspace.registryDir)
  const header = c.req.header('x-atlas-identity')
  if (header !== undefined && header.trim() !== '') {
    const credential =
      c.req.header('x-atlas-identity-credential') ??
      c.req.header('x-atlas-identity-token') ??
      c.req.header('x-atlas-credential')
    return authenticateIdentity({
      registryDir: context.workspace.registryDir,
      identityId: header.trim(),
      credential,
      store,
    })
  }
  const requested = context.session.identityId ?? store.ownerIdentityId
  return resolveIdentity(context.workspace.registryDir, requested, store)
}

export function authorizeRequest(
  c: Context,
  context: ResourceContext,
  action: AuthorityScope,
  by?: string,
): { identity: ResolvedIdentity; authorization: Authorization } {
  const identity = requestIdentity(c, context)
  const authorization = authorizeAction({
    registryDir: context.workspace.registryDir,
    identity: identity.id,
    action,
    ...(by === undefined ? {} : { by }),
  })
  return { identity, authorization }
}

export function sessionView(
  context: ResourceContext,
  requestedId?: string | undefined,
): {
  session: {
    authenticated: true
    identity: {
      id: string
      kind: IdentityKind
      displayName?: string
      validationOnly: boolean
      canRatify: boolean
    }
    workspaceClassification: string
    classificationAt?: string
    classificationEvidence?: string
    identities: Array<{
      id: string
      kind: IdentityKind
      displayName?: string
      credentialConfigured: boolean
    }>
  }
} {
  const store = loadIdentityStore(context.workspace.registryDir)
  const identity = resolveIdentity(
    context.workspace.registryDir,
    requestedId ?? context.session.identityId ?? undefined,
    store,
  )
  return {
    session: {
      authenticated: true,
      identity: {
        id: identity.id,
        kind: identity.kind,
        ...(identity.displayName === undefined ? {} : { displayName: identity.displayName }),
        validationOnly: store.workspaceClassification === 'validation',
        canRatify: identity.kind === 'owner',
      },
      workspaceClassification: store.workspaceClassification,
      ...(store.classificationUpdatedAt === undefined
        ? {}
        : { classificationAt: store.classificationUpdatedAt }),
      ...(store.classificationEvidence === undefined
        ? {}
        : { classificationEvidence: store.classificationEvidence }),
      identities: store.identities.map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        ...(entry.displayName === undefined ? {} : { displayName: entry.displayName }),
        credentialConfigured: entry.credentialHash !== undefined,
      })),
    },
  }
}

/**
 * Refuse a validation identity outside a validation-classified workspace.
 * Inside a validation-classified workspace the route runs in isolated
 * simulation and writes validation-only records or overlays.
 */
export function refuseValidationIdentity(
  c: Context,
  context: ResourceContext,
  identity: ResolvedIdentity,
  _subject: string,
): Response | null {
  if (identity.kind !== 'validation') return null
  try {
    authorizeAction({
      registryDir: context.workspace.registryDir,
      identity: identity.id,
      action: 'item.edit',
    })
  } catch (error) {
    return failIdentity(c, error)
  }
  return null
}

/** Resolve the caller and refuse validation identities in production workspaces. */
export function refuseValidationWriter(
  c: Context,
  context: ResourceContext,
  subject: string,
): Response | null {
  let identity: ResolvedIdentity
  try {
    identity = requestIdentity(c, context)
  } catch (error) {
    return failIdentity(c, error)
  }
  return refuseValidationIdentity(c, context, identity, subject)
}

/**
 * Refuse a validation identity from reading job state in a production
 * workspace; inside a validation-classified workspace the JobRunner serves
 * only validation-simulation job records.
 */
export function refuseValidationReader(c: Context, context: ResourceContext): Response | null {
  let identity: ResolvedIdentity
  try {
    identity = requestIdentity(c, context)
  } catch (error) {
    return failIdentity(c, error)
  }
  if (identity.kind !== 'validation') return null
  try {
    authorizeAction({
      registryDir: context.workspace.registryDir,
      identity: identity.id,
      action: 'item.edit',
    })
  } catch (error) {
    return failIdentity(c, error)
  }
  return null
}

/** Convert an AtlasError into the server's coded refusal anatomy. */
export function failIdentity(c: Context, error: unknown): Response {
  if (error instanceof AtlasError) {
    return failWithCode(c, {
      code: error.code,
      message: error.message,
      why: error.why,
      fix: error.fix,
      preserved: error.preserved,
    })
  }
  throw error
}
