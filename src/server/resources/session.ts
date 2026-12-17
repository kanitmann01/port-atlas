import type { Hono } from 'hono'
import { z } from 'zod'
import {
  authenticateIdentity,
  loadIdentityStore,
  verifyIdentityCredential,
} from '../../core/identity/store.ts'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { failIdentity, sessionView } from '../identity.ts'
import { failWithCode } from '../security.ts'

const switchBodySchema = z.object({
  identityId: z.string().min(1),
  credential: z.string().min(1).optional(),
  token: z.string().min(1).optional(),
})

/**
 * POST /api/session
 * Body: { "token": "<the token atlas serve printed>" }
 * Sets the session cookie and answers { "session": { "identity": ... } }.
 * The token is single use: a second exchange, or a wrong token, is 401.
 * The session starts bound to the workspace owner identity (local-first
 * single-owner default).
 *
 * GET  /api/session/identity
 *     The session's active identity, workspace classification and configured
 *     identities (for the surface to display who is acting).
 * POST /api/session/identity
 *     { "identityId": "<configured id>", "credential": "<target credential>" }
 *     binds this session to that identity only when the target identity's
 *     credential is presented and matches its stored hash. It can never
 *     switch to owner without the owner credential. A validation identity is
 *     refused in a production workspace.
 * GET  /api/identities
 *     The tracked identity store: identities, delegation grants, owner id and
 *     workspace classification.
 */
export function sessionResource(app: Hono, context: ResourceContext): void {
  app.post('/api/session', async (c) => {
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      body = null
    }
    const token =
      typeof body === 'object' && body !== null && 'token' in body
        ? (body as { token: unknown }).token
        : undefined
    if (typeof token !== 'string' || !context.session.exchange(token)) {
      return failWithCode(c, {
        code: SERVER_CODES.tokenInvalid,
        message: 'The handshake token is not valid',
        why:
          context.session.token === null
            ? 'The token was already exchanged, and each launch prints a new one'
            : 'The token does not match the one this launch printed',
        fix: 'Restart atlas serve and open the URL it prints',
      })
    }
    try {
      const store = loadIdentityStore(context.workspace.registryDir)
      context.session.setIdentityId(store.ownerIdentityId)
    } catch (error) {
      return failIdentity(c, error)
    }
    c.header('Set-Cookie', context.session.cookieHeader())
    return c.json(sessionView(context))
  })

  app.get('/api/session/identity', (c) => {
    try {
      return c.json(sessionView(context))
    } catch (error) {
      return failIdentity(c, error)
    }
  })

  app.post('/api/session/identity', async (c) => {
    let raw: unknown
    try {
      raw = await c.req.json()
    } catch {
      raw = null
    }
    const parsed = switchBodySchema.safeParse(raw)
    if (!parsed.success) {
      return failWithCode(c, {
        code: SERVER_CODES.badRequest,
        message: 'The identity switch body is not valid',
        why: parsed.error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('; '),
        fix: 'Send { "identityId": "<configured identity id>" }',
      })
    }
    try {
      const store = loadIdentityStore(context.workspace.registryDir)
      verifyIdentityCredential({
        registryDir: context.workspace.registryDir,
        identityId: parsed.data.identityId,
        credential: parsed.data.credential ?? parsed.data.token,
        store,
      })
      const identity = authenticateIdentity({
        registryDir: context.workspace.registryDir,
        identityId: parsed.data.identityId,
        credential: parsed.data.credential ?? parsed.data.token,
        store,
      })
      if (identity.kind === 'validation' && store.workspaceClassification !== 'validation') {
        return failWithCode(c, {
          code: 'ATLAS_IDENTITY_VALIDATION_WORKSPACE_REQUIRED',
          message: `Validation identity ${identity.id} cannot be used in a production workspace`,
          why: `this workspace is classified ${store.workspaceClassification}; validation identities run only in a validation-classified workspace`,
          fix: 'Classify the workspace validation with atlas identity classify --workspace validation, or select another identity',
          preserved: 'the session identity is unchanged',
        })
      }
      context.session.setIdentityId(identity.id)
      return c.json(sessionView(context))
    } catch (error) {
      return failIdentity(c, error)
    }
  })

  app.get('/api/identities', (c) => {
    try {
      const store = loadIdentityStore(context.workspace.registryDir)
      return c.json({
        workspaceClassification: store.workspaceClassification,
        ...(store.classificationUpdatedAt === undefined
          ? {}
          : { classificationAt: store.classificationUpdatedAt }),
        ...(store.classificationEvidence === undefined
          ? {}
          : { classificationEvidence: store.classificationEvidence }),
        ownerIdentityId: store.ownerIdentityId,
        identities: store.identities.map((entry) => ({
          ...entry,
          credentialConfigured: entry.credentialHash !== undefined,
          credentialHash: undefined,
        })),
        delegations: store.delegations,
      })
    } catch (error) {
      return failIdentity(c, error)
    }
  })
}
