import type { Context } from 'hono'
import { AtlasError } from '../core/errors.ts'
import {
  type AuthorityScope,
  type Authorization,
  authorizeAction,
  loadIdentityStore,
  type ResolvedIdentity,
  resolveIdentity,
} from '../core/identity/store.ts'
import type { IdentityKind } from '../shared/contracts.ts'
import type { ResourceContext } from './context.ts'
import { failWithCode } from './security.ts'

/**
 * Server-side identity binding (decision D38, issue #198). The handshake
 * session carries an active identity (default: the workspace's owner
 * identity, so local-first single-owner use is unchanged). A request may
 * also name a configured identity with the `x-atlas-identity` header, which
 * must exist in the tracked identity store; it never elevates a claim to
 * owner because the bound identity is the one authorization checks.
 */
export function requestIdentity(c: Context, context: ResourceContext): ResolvedIdentity {
  const store = loadIdentityStore(context.workspace.registryDir)
  const header = c.req.header('x-atlas-identity')
  const requested =
    header !== undefined && header.trim() !== ''
      ? header.trim()
      : (context.session.identityId ?? undefined)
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
    identities: Array<{ id: string; kind: IdentityKind; displayName?: string }>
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
      identities: store.identities.map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        ...(entry.displayName === undefined ? {} : { displayName: entry.displayName }),
      })),
    },
  }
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
