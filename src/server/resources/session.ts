import type { Hono } from 'hono'
import { SERVER_CODES } from '../codes.ts'
import type { ResourceContext } from '../context.ts'
import { failWithCode } from '../security.ts'

/**
 * POST /api/session
 * Body: { "token": "<the token atlas serve printed>" }
 * Sets the session cookie and answers { "session": { "authenticated": true } }.
 * The token is single use: a second exchange, or a wrong token, is 401.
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
    c.header('Set-Cookie', context.session.cookieHeader())
    return c.json({ session: { authenticated: true } })
  })
}
