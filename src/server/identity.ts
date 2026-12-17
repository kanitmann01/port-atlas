import type { Context } from 'hono'
import { ATLAS_CODES, AtlasError } from '../core/errors.ts'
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
        validationOnly:
          identity.kind === 'validation' && store.workspaceClassification === 'validation',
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

/** Refuse a validation identity where the route has no validation-only overlay. */
export function refuseValidationIdentity(
  c: Context,
  context: ResourceContext,
  identity: ResolvedIdentity,
  subject: string,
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
  return failWithCode(c, {
    code: ATLAS_CODES.validationWriteUnsupported,
    message: `Validation identity ${identity.id} cannot ${subject}`,
    why: 'this route writes tracked production state without a validation-only overlay, so the simulation is refused instead of leaking after reclassification',
    fix: 'Act with the owner identity for this route, or simulate through a route that stores validation-only provenance',
    preserved: 'nothing was changed',
  })
}

/** Resolve the caller and refuse validation identities on routes without an overlay. */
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
 * Refuse a validation identity from reading production job state. Job records
 * have no validation-only overlay, so a validation session or identity is
 * refused instead of letting production runs leak into a simulation.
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
  return failWithCode(c, {
    code: ATLAS_CODES.validationReadUnsupported,
    message: `Validation identity ${identity.id} cannot read production job state`,
    why: 'job records are production state with no validation-only overlay, so a validation session is refused instead of reading production runs',
    fix: 'Act with the owner identity to read jobs, or keep simulations in a separate validation workspace',
    preserved: 'nothing was changed: the request was refused before any read',
  })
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
