import type { Context, MiddlewareHandler } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { SERVER_CODES } from './codes.ts'
import { statusForCode } from './http-status.ts'

/** The JSON error anatomy: the same fields as the CLI's, under `error`. */
export interface ServerErrorBody {
  error: {
    code: string
    message: string
    why?: string
    fix?: string
    preserved?: string
  }
}

export function errorBody(details: {
  code: string
  message: string
  why?: string | undefined
  fix?: string | undefined
  preserved?: string | undefined
}): ServerErrorBody {
  return {
    error: {
      code: details.code,
      message: details.message,
      ...(details.why === undefined ? {} : { why: details.why }),
      ...(details.fix === undefined ? {} : { fix: details.fix }),
      ...(details.preserved === undefined ? {} : { preserved: details.preserved }),
    },
  }
}

export function fail(
  c: Context,
  status: ContentfulStatusCode,
  details: {
    code: string
    message: string
    why?: string | undefined
    fix?: string | undefined
    preserved?: string | undefined
  },
): Response {
  return c.json(errorBody(details), status)
}

/** Fail with the HTTP status the code-to-status table gives this code. */
export function failWithCode(
  c: Context,
  details: {
    code: string
    message: string
    why?: string | undefined
    fix?: string | undefined
    preserved?: string | undefined
  },
): Response {
  return fail(c, statusForCode(details.code), details)
}

/** The headers every response carries, rejections and crashes included. */
export function setSecurityHeaders(response: Response): void {
  response.headers.set('Content-Security-Policy', "default-src 'self'")
  response.headers.set('X-Content-Type-Options', 'nosniff')
  response.headers.set('Referrer-Policy', 'no-referrer')
}

/** Security headers on every response, rejections included. No CORS header, ever. */
export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next()
  setSecurityHeaders(c.res)
}

/**
 * Origin and Host are checked before any routing, on every request. The
 * console's own origin is the loopback URL it was served from; anything else
 * is a foreign page or a foreign host and is rejected with its own code.
 */
export function originGuard(options: {
  origin: () => string
  host: () => string
}): MiddlewareHandler {
  return async (c, next) => {
    // The Host header when the adapter exposes it, else the authority the
    // request URL was built from (which for a real server is that header).
    const requestHost = c.req.header('host') ?? new URL(c.req.url).host
    if (requestHost !== options.host()) {
      return failWithCode(c, {
        code: SERVER_CODES.hostRejected,
        message: 'The request came to a host this console does not answer on',
        why: `Host "${requestHost}" is not ${options.host()}`,
        fix: 'Open the console at the URL atlas serve printed',
      })
    }
    const origin = c.req.header('origin')
    if (origin !== undefined && origin !== options.origin()) {
      return failWithCode(c, {
        code: SERVER_CODES.originRejected,
        message: 'The request came from a foreign origin',
        why: `Origin "${origin}" is not ${options.origin()}`,
        fix: 'Open the console at the URL atlas serve printed',
      })
    }
    const method = c.req.method
    const changesState = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'
    if (changesState && origin === undefined) {
      return failWithCode(c, {
        code: SERVER_CODES.originRequired,
        message: `A ${method} request must name its origin`,
        why: 'No Origin header was sent, so the request cannot be told apart from a foreign page',
        fix: 'Send the request from the console page, which sets Origin',
      })
    }
    await next()
  }
}
